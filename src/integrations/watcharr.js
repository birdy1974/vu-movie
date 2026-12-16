/**
 * vu-movie ↔ Watcharr — two-way sync of what was watched.
 *
 * Watcharr (github.com/sbondCo/Watcharr) is a self-hosted watched list keyed
 * on TMDB ids. Its API, as used here (stable since v1, verified on v4.5.1):
 *
 *   POST /api/auth/           {username,password}  → {token}   (JWT)
 *   GET  /api/watched         → [{id,status,createdAt,updatedAt,content:{tmdbId,
 *                                title,type:'movie'|'tv',release_date,
 *                                poster_path,imdb_id}}]   (no ?page = whole list)
 *   POST /api/watched         {contentType:'movie'|'tv', tmdbId, status, watchedDate}
 *   PUT  /api/watched/:id     {status}
 *   every call: header  Authorization: <token>   (no "Bearer")
 *
 * Statuses: FINISHED, WATCHING, PLANNED, HOLD, DROPPED.
 *
 * What flows where (each switchable in Settings → Watcharr):
 *
 *   vu-movie → Watcharr
 *     pushFinished  a title whose play head reached playlist.watchedPercent
 *                   (see playlist/history.js) is posted as FINISHED with the
 *                   real watched date, or its existing entry is set to FINISHED.
 *     pushPlanned   a title added to the playlist is posted as PLANNED when
 *                   Watcharr does not know it yet — the playlist doubles as the
 *                   watchlist.
 *
 *   Watcharr → vu-movie
 *     pullHide      FINISHED / DROPPED titles are "known": hidden from the
 *                   search results and the Discover rails, and tagged
 *                   "seen in Watcharr" on the Playlist and History tabs.
 *     onFinished    what to do with a playlist item that is FINISHED in
 *                   Watcharr: nothing, disable it, or remove it (into the
 *                   removal history, reason "watched").
 *     PLANNED       titles are offered as the "Watchlist" rail in Discover.
 *
 * Rules: Watcharr owns the status a human set — a DROPPED/HOLD entry that was
 * edited after the last local play is never flipped to FINISHED; rating,
 * thoughts and tags are never touched. Everything is matched by TMDB id:
 * streams usually carry one (metadata/plots.js stores it); otherwise the
 * title+year is resolved through TMDB once and cached, and titles that cannot
 * be resolved are listed as "unmatched" instead of guessed.
 *
 * Persistent state (config `watcharr.state`, stripped from publicConfig):
 *   pushed   { "<type>:<tmdbId>": { status, at } }  what we told Watcharr, so
 *            a title the user later deleted there is not pushed again
 *   applied  [ "<type>:<tmdbId>" ]  onFinished already carried out
 */

import { getConfig, saveConfig } from '../core/config.js';
import { log, errorText } from '../core/log.js';
import { repo } from '../core/db.js';
import * as tmdb from '../metadata/tmdb.js';
import * as history from '../playlist/history.js';

const REQUEST_TIMEOUT_MS = 15000;
const EVENT_DEBOUNCE_MS = 5000;
const TMDB_HIT_TTL = 90 * 24 * 3600;
const TMDB_MISS_TTL = 24 * 3600;

export const STATUSES = ['FINISHED', 'WATCHING', 'PLANNED', 'HOLD', 'DROPPED'];
/** Watcharr statuses that mean "do not offer this title again". */
export const SEEN_STATUSES = ['FINISHED', 'DROPPED'];

/* ------------------------------------------------------------------ config */

export function settings() {
  const cfg = getConfig().watcharr || {};
  const url = String(cfg.url || '').trim().replace(/\/+$/, '').replace(/\/api$/, '');
  return {
    enabled: cfg.enabled === true,
    url,
    username: String(cfg.username || '').trim(),
    password: String(cfg.password || ''),
    syncIntervalMinutes: Math.max(0, Number(cfg.syncIntervalMinutes) || 0),
    /** false = manual only: no startup, interval or event-driven sync — just "sync now". */
    autoSync: cfg.autoSync !== false,
    pushFinished: cfg.pushFinished !== false,
    pushPlanned: cfg.pushPlanned !== false,
    pullHide: cfg.pullHide !== false,
    onFinished: ['none', 'disable', 'remove'].includes(cfg.onFinished) ? cfg.onFinished : 'none',
    configured: Boolean(url && String(cfg.username || '').trim() && cfg.password),
  };
}

function persistedState() {
  const state = getConfig().watcharr?.state;
  return {
    pushed: state && typeof state.pushed === 'object' && state.pushed ? { ...state.pushed } : {},
    applied: Array.isArray(state?.applied) ? [...state.applied] : [],
  };
}

function saveState(state) {
  try {
    saveConfig({ watcharr: { state } });
  } catch (err) {
    log.warn('watcharr', 'could not save the sync state to the config file', { error: errorText(err) });
  }
}

/* ------------------------------------------------------------------ client */

export class WatcharrClient {
  constructor({ url, username, password, fetchImpl = globalThis.fetch } = {}) {
    this.url = String(url || '').replace(/\/+$/, '').replace(/\/api$/, '');
    this.username = username;
    this.password = password;
    this.fetch = fetchImpl;
    this.token = null;
  }

  async login() {
    const res = await this.fetch(`${this.url}/api/auth/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: this.username, password: this.password }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) throw Object.assign(new Error('Watcharr rejected the username/password'), { status: res.status });
    if (!res.ok) throw new Error(`Watcharr login failed: HTTP ${res.status}`);
    const data = await res.json().catch(() => ({}));
    if (!data?.token) throw new Error('Watcharr login answered without a token');
    this.token = data.token;
    return this.token;
  }

  async request(method, path, body, { retry = true } = {}) {
    if (!this.token) await this.login();
    const res = await this.fetch(`${this.url}/api${path}`, {
      method,
      headers: { Authorization: this.token, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 401 && retry) {
      // The JWT expired (or Watcharr forced a re-login): once more with a fresh token.
      this.token = null;
      return this.request(method, path, body, { retry: false });
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let detail = '';
      try { detail = JSON.parse(text)?.error || ''; } catch { detail = text.slice(0, 160); }
      throw Object.assign(new Error(`Watcharr ${method} ${path} failed: HTTP ${res.status}${detail ? ` — ${detail}` : ''}`), { status: res.status });
    }
    const text = await res.text().catch(() => '');
    if (!text) return null;
    try { return JSON.parse(text); } catch { return null; }
  }

  /** The whole list, normalised to what the sync needs. */
  async listWatched() {
    const data = await this.request('GET', '/watched');
    const list = Array.isArray(data) ? data : Array.isArray(data?.results) ? data.results : [];
    return list.map(normaliseRemote).filter(Boolean);
  }

  /**
   * Add a title. Watcharr keeps one entry per TMDB id and type per user, so
   * a second add of the same film can never create a duplicate: it either
   * restores a soft-deleted entry or answers "already on watched list". The
   * latter is turned into the existing entry (re-read from the list) so the
   * caller can update it instead of failing.
   */
  async addWatched({ tmdbId, type = 'movie', status = 'PLANNED', watchedDate = null }) {
    const contentType = type === 'series' || type === 'tv' ? 'tv' : 'movie';
    try {
      return await this.request('POST', '/watched', {
        contentType,
        tmdbId: Number(tmdbId),
        // Older Watcharr versions read `contentId`; sending both is harmless.
        contentId: Number(tmdbId),
        status,
        ...(watchedDate ? { watchedDate } : {}),
      });
    } catch (err) {
      if (!/already/i.test(String(err?.message || '')) || !(err.status >= 400 && err.status < 500)) throw err;
      const existing = (await this.listWatched()).find((entry) => entry.type === (contentType === 'tv' ? 'series' : 'movie') && String(entry.tmdbId) === String(tmdbId));
      if (!existing) throw err;
      if (existing.status !== status) await this.updateWatched(existing.id, { status });
      return { ...existing, status, alreadyThere: true };
    }
  }

  updateWatched(id, { status }) {
    return this.request('PUT', `/watched/${encodeURIComponent(id)}`, { status });
  }
}

/** One Watcharr entry → { id, tmdbId, imdbId, type, status, title, year, poster, overview, updatedAt, createdAt }. */
export function normaliseRemote(entry) {
  const content = entry?.content;
  if (!entry?.id || !content?.tmdbId) return null; // games and empty rows are not ours
  const released = content.release_date ? String(content.release_date).slice(0, 4) : '';
  return {
    id: entry.id,
    tmdbId: String(content.tmdbId),
    imdbId: content.imdb_id || null,
    type: content.type === 'tv' ? 'series' : 'movie',
    status: STATUSES.includes(entry.status) ? entry.status : 'PLANNED',
    title: String(content.title || '').trim(),
    year: /^\d{4}$/.test(released) ? Number(released) : null,
    poster: content.poster_path ? `https://image.tmdb.org/t/p/w500${content.poster_path}` : null,
    overview: content.overview || '',
    createdAt: entry.createdAt || null,
    updatedAt: entry.updatedAt || entry.createdAt || null,
  };
}

const remoteKey = (type, tmdbId) => `${type === 'series' || type === 'tv' ? 'series' : 'movie'}:${tmdbId}`;

/* ------------------------------------------------------------------ TMDB resolution */

const tmdbMemo = new Map();

/**
 * The TMDB id of a local title: the stream's own id when it has one, else a
 * cached TMDB title search (year ±1 must agree when both sides know it).
 * Returns the id as a string, or null when it cannot be told apart.
 */
export async function resolveTmdbId(subject = {}, { search = tmdb.searchTMDB, configured = tmdb.isConfigured } = {}) {
  if (subject.tmdbId && /^\d+$/.test(String(subject.tmdbId))) return String(subject.tmdbId);
  const title = String(subject.title || '').trim();
  if (!title || !configured()) return null;
  const kind = history.kindOf(subject.kind);
  const year = Number(subject.year) || null;
  const key = `watcharr:tmdb:v1:${kind}|${history.canonicalTitle(title)}|${year || ''}`;
  if (tmdbMemo.has(key)) return tmdbMemo.get(key);
  const cached = await repo.cacheGet(key);
  if (cached && Object.hasOwn(cached, 'tmdbId')) { tmdbMemo.set(key, cached.tmdbId); return cached.tmdbId; }
  let found = null;
  try {
    const { results = [] } = await search({ title, year, type: kind === 'series' ? 'series' : 'movie' });
    const wanted = history.canonicalTitle(title);
    const fits = results.filter((r) => r?.tmdbId && (!year || !r.year || Math.abs(Number(r.year) - year) <= 1));
    // An exact (canonical) title wins; otherwise only an unambiguous single hit.
    const exact = fits.filter((r) => history.canonicalTitle(r.title) === wanted || history.canonicalTitle(r.originalTitle) === wanted);
    const pick = exact.length === 1 ? exact[0] : (!exact.length && fits.length === 1 ? fits[0] : null);
    found = pick ? String(pick.tmdbId) : null;
  } catch (err) {
    log.warn('watcharr', `TMDB lookup failed for "${title}"`, { error: errorText(err) });
    return null; // not cached: try again next sync
  }
  await repo.cacheSet(key, { tmdbId: found }, found ? TMDB_HIT_TTL : TMDB_MISS_TTL);
  tmdbMemo.set(key, found);
  return found;
}

/* ------------------------------------------------------------------ runtime state */

let client = null;
let timer = null;
let eventTimer = null;
let syncing = null;
let remote = { at: null, entries: new Map() }; // key "type:tmdbId" → normalised entry
let lastSync = null;
let lastPreview = null;
let unmatched = [];
let duplicates = []; // local titles that share one TMDB id (two streams of one film)
let listenersAttached = false;

function clientFor(cfg = settings()) {
  if (!client || client.url !== cfg.url || client.username !== cfg.username || client.password !== cfg.password) {
    client = new WatcharrClient(cfg);
  }
  return client;
}

/** FINISHED/DROPPED titles in Watcharr, for the known-title index (empty when pullHide is off). */
export function seenTitles() {
  if (!settings().enabled || !settings().pullHide) return [];
  return [...remote.entries.values()].filter((entry) => SEEN_STATUSES.includes(entry.status)).map((entry) => ({
    tmdbId: entry.tmdbId, imdbId: entry.imdbId, title: entry.title, year: entry.year, kind: entry.type,
    status: entry.status, at: entry.updatedAt, source: 'watcharr', watcharrId: entry.id,
  }));
}

/** PLANNED titles in Watcharr — the Watchlist rail of Discover. */
export function plannedTitles() {
  if (!settings().enabled) return [];
  return [...remote.entries.values()].filter((entry) => entry.status === 'PLANNED')
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map((entry) => ({
      tmdbId: entry.tmdbId, imdbId: entry.imdbId, title: entry.title, year: entry.year,
      type: entry.type, poster: entry.poster, overview: entry.overview, addedAt: entry.createdAt,
    }));
}

/** The Watcharr entry of a local title, or null. Matches by TMDB id only. */
export function remoteFor(subject = {}) {
  if (!subject?.tmdbId) return null;
  return remote.entries.get(remoteKey(subject.kind || subject.type, subject.tmdbId)) || null;
}

/** For the Playlist/History rows: `{ source:'watcharr', status, at }` or null. */
export async function externalStateFor(subject = {}) {
  if (!settings().enabled || !remote.entries.size) return null;
  const tmdbId = await resolveTmdbId(subject).catch(() => null);
  const entry = tmdbId ? remoteFor({ ...subject, tmdbId }) : null;
  return entry ? { source: 'watcharr', status: entry.status, at: entry.updatedAt, watcharrId: entry.id } : null;
}

export function status() {
  const cfg = settings();
  const counts = {};
  for (const entry of remote.entries.values()) counts[entry.status] = (counts[entry.status] || 0) + 1;
  return {
    enabled: cfg.enabled,
    configured: cfg.configured,
    url: cfg.url,
    username: cfg.username,
    syncIntervalMinutes: cfg.syncIntervalMinutes,
    autoSync: cfg.autoSync,
    pushFinished: cfg.pushFinished,
    pushPlanned: cfg.pushPlanned,
    pullHide: cfg.pullHide,
    onFinished: cfg.onFinished,
    tmdbConfigured: tmdb.isConfigured(),
    syncing: Boolean(syncing),
    remote: { fetchedAt: remote.at, total: remote.entries.size, counts },
    lastSync,
    lastPreview,
    unmatched,
    duplicates,
  };
}

/* ------------------------------------------------------------------ the sync */

/**
 * Every local title with its viewing state, deduplicated by title key:
 * playlist items (with stream ids for onFinished), removals and plays.
 */
async function localTitles() {
  const playlist = await import('../playlist/index.js');
  const rows = new Map();
  const put = (subject, extra) => {
    const key = `${history.titleKey(subject)}|${Number(subject.year) || ''}`;
    const current = rows.get(key) || { ...subject, streamIds: [] };
    if (subject.streamId && !current.streamIds.includes(subject.streamId)) current.streamIds.push(subject.streamId);
    rows.set(key, { ...current, ...extra, tmdbId: current.tmdbId || subject.tmdbId || null });
  };
  for (const entry of await playlist.entries()) {
    const stream = entry.stream;
    const meta = stream.payload?.meta || {};
    put({
      streamId: stream.id, title: stream.title, year: stream.year, kind: history.kindOf(stream.kind),
      tmdbId: stream.tmdbId || meta.tmdbId || null, imdbId: stream.imdbId || meta.imdbId || null,
    }, { inPlaylist: true, enabled: entry.enabled, addedAt: entry.addedAt, watch: entry.watch });
  }
  for (const event of playlist.removalHistory()) {
    const subject = { streamId: event.streamId, title: event.title, year: event.year, kind: event.kind, tmdbId: event.tmdbId, imdbId: event.imdbId };
    if (rows.has(`${history.titleKey(subject)}|${Number(subject.year) || ''}`)) continue;
    put(subject, { inPlaylist: false, removed: true, watch: history.watchStateFor(subject) });
  }
  for (const play of history.listPlays()) {
    const subject = { streamId: play.streamId, title: play.title, year: play.year, kind: play.kind, tmdbId: play.tmdbId, imdbId: play.imdbId };
    if (rows.has(`${history.titleKey(subject)}|${Number(subject.year) || ''}`)) continue;
    put(subject, { inPlaylist: false, watch: history.watchStateFor(subject) });
  }
  return [...rows.values()];
}

/**
 * One full round trip. Never throws: the outcome is in `lastSync` and the log.
 * Concurrent calls share the running sync.
 */
/**
 * Run (or, with `dryRun`, only plan) one two-way pass. One at a time: a
 * second caller gets the running pass. The summary lists every action as
 * `{ kind, title, year, type, tmdbId, via?, what?, why? }` — the preview the
 * Settings card shows before "apply".
 */
export function syncNow({ reason = 'manual', dryRun = false } = {}) {
  if (syncing) return syncing;
  syncing = runSync(reason, { dryRun }).finally(() => { syncing = null; });
  return syncing;
}

/**
 * Local titles grouped by what they are in Watcharr: two playlist streams of
 * one film (two sources, two qualities) are one title there, so they are
 * merged before anything is pushed — one add, one FINISHED, one removal rule.
 */
async function groupedTitles() {
  const groups = new Map();
  const missing = [];
  const seenTwice = [];
  for (const title of await localTitles()) {
    const tmdbId = await resolveTmdbId(title);
    if (!tmdbId) {
      if (title.inPlaylist || title.watch?.seen) missing.push({ title: title.title, year: title.year, kind: title.kind, streamId: title.streamIds[0] || null });
      continue;
    }
    const key = remoteKey(title.kind, tmdbId);
    const current = groups.get(key);
    if (!current) { groups.set(key, { ...title, tmdbId, key, members: [title] }); continue; }
    // Merge: in the playlist if any copy is, the furthest play wins, every stream id kept.
    const merged = {
      ...current,
      members: [...current.members, title],
      streamIds: [...new Set([...current.streamIds, ...title.streamIds])],
      inPlaylist: current.inPlaylist || title.inPlaylist,
      enabled: current.enabled || title.enabled,
      imdbId: current.imdbId || title.imdbId || null,
      watch: pickWatch(current.watch, title.watch),
    };
    groups.set(key, merged);
    if (current.inPlaylist && title.inPlaylist) seenTwice.push(merged);
  }
  return { titles: [...groups.values()], missing, seenTwice };
}

const pickWatch = (a, b) => {
  if (!a) return b || null;
  if (!b) return a;
  if (Boolean(a.seen) !== Boolean(b.seen)) return a.seen ? a : b;
  return (Number(a.percent) || 0) >= (Number(b.percent) || 0) ? a : b;
};

async function runSync(reason, { dryRun = false } = {}) {
  const cfg = settings();
  const started = Date.now();
  const summary = { at: new Date(started).toISOString(), reason, dryRun, ok: false, pulled: 0, pushedFinished: 0, pushedPlanned: 0, applied: 0, unmatched: 0, skipped: 0, duplicates: 0, error: null, actions: [] };
  const note = (kind, title, extra = {}) => {
    if (summary.actions.length < 500) summary.actions.push({ kind, title: title.title, year: title.year || null, type: title.kind, tmdbId: title.tmdbId || null, streamIds: title.streamIds || [], ...extra });
  };
  const finish = () => { if (dryRun) lastPreview = summary; else lastSync = summary; return summary; };
  if (!cfg.enabled && !dryRun) { summary.error = 'Watcharr sync is disabled'; return finish(); }
  if (!cfg.configured) { summary.error = 'Watcharr URL, username or password is missing'; return finish(); }
  const api = clientFor(cfg);
  try {
    // 1. Pull the whole list — it is also the lookup table for the push.
    const list = await api.listWatched();
    remote = { at: new Date().toISOString(), entries: new Map(list.map((entry) => [remoteKey(entry.type, entry.tmdbId), entry])) };
    summary.pulled = list.length;

    const state = persistedState();
    const { titles, missing, seenTwice } = await groupedTitles();
    let stateDirty = false;
    for (const twice of seenTwice) note('duplicate', twice, { why: `${twice.streamIds.length} playlist items are the same title — Watcharr gets it once` });

    for (const title of titles) {
      const { tmdbId, key } = title;
      const entry = remote.entries.get(key);
      const pushed = state.pushed[key] || null;

      // Keep the snapshot in step with what was just sent, so the rows show
      // it right away and the rest of this pass sees it.
      const remember = (created, status, when) => {
        const normalised = normaliseRemote(created) || {
          id: created?.id || null, tmdbId, imdbId: title.imdbId || null, type: title.kind, status,
          title: title.title, year: title.year, poster: null, overview: '', createdAt: when, updatedAt: when,
        };
        remote.entries.set(key, { ...normalised, status });
      };

      // 2. vu-movie → Watcharr: FINISHED.
      if (cfg.pushFinished && title.watch?.seen && pushed?.status !== 'FINISHED') {
        const watchedDate = title.watch.lastPlayedAt || new Date().toISOString();
        if (!entry) {
          note('push-finished', title, { via: 'add', watchedDate });
          if (!dryRun) remember(await api.addWatched({ tmdbId, type: title.kind, status: 'FINISHED', watchedDate }), 'FINISHED', watchedDate);
          summary.pushedFinished += 1;
        } else if (entry.status !== 'FINISHED') {
          // A human set DROPPED/HOLD *after* the last play: their call stands.
          const humanLater = ['DROPPED', 'HOLD'].includes(entry.status)
            && entry.updatedAt && String(entry.updatedAt) > String(watchedDate);
          if (humanLater) { summary.skipped += 1; note('skip', title, { why: `${entry.status} in Watcharr after the last play here (${String(entry.updatedAt).slice(0, 10)})` }); }
          else {
            note('push-finished', title, { via: 'update', from: entry.status, watchedDate });
            if (!dryRun) {
              await api.updateWatched(entry.id, { status: 'FINISHED' });
              entry.status = 'FINISHED';
              entry.updatedAt = new Date().toISOString();
            }
            summary.pushedFinished += 1;
          }
        }
        if (!dryRun) { state.pushed[key] = { status: 'FINISHED', at: new Date().toISOString() }; stateDirty = true; }
      }

      // 3. vu-movie → Watcharr: PLANNED for playlist items Watcharr does not know.
      if (cfg.pushPlanned && title.inPlaylist && !entry && !pushed && !title.watch?.seen) {
        const now = new Date().toISOString();
        note('push-planned', title, { via: 'add' });
        if (!dryRun) {
          remember(await api.addWatched({ tmdbId, type: title.kind, status: 'PLANNED' }), 'PLANNED', now);
          state.pushed[key] = { status: 'PLANNED', at: now };
          stateDirty = true;
        }
        summary.pushedPlanned += 1;
      }

      // 4. Watcharr → vu-movie: a FINISHED title still in the playlist — also
      //    one vu-movie itself just reported, so a film watched on the box
      //    leaves the list in the same pass.
      const nowRemote = remote.entries.get(key);
      const willBeFinished = nowRemote?.status === 'FINISHED' || (dryRun && summary.actions.some((a) => a.kind === 'push-finished' && a.tmdbId === tmdbId && a.type === title.kind));
      if (cfg.onFinished !== 'none' && title.inPlaylist && willBeFinished && !state.applied.includes(key)) {
        note('apply', title, { what: cfg.onFinished });
        if (!dryRun) {
          const playlist = await import('../playlist/index.js');
          for (const streamId of title.streamIds) {
            if (cfg.onFinished === 'remove') await playlist.removeItem(streamId, { reason: 'watched' });
            else if (title.enabled !== false) await playlist.updateItem(streamId, { enabled: false });
          }
          log.info('watcharr', `"${title.title}" is FINISHED in Watcharr — playlist item ${cfg.onFinished === 'remove' ? 'removed' : 'disabled'}`);
          state.applied.push(key);
          stateDirty = true;
        }
        summary.applied += 1;
      }
    }

    if (stateDirty) saveState(state);
    unmatched = missing;
    duplicates = seenTwice.map((twice) => ({ title: twice.title, year: twice.year, kind: twice.kind, tmdbId: twice.tmdbId, streamIds: twice.streamIds }));
    summary.unmatched = missing.length;
    summary.duplicates = duplicates.length;
    for (const miss of missing) note('unmatched', miss, { why: 'no TMDB id — not synced' });
    summary.ok = true;
  } catch (err) {
    summary.error = errorText(err);
    if (!dryRun) log.warn('watcharr', `sync failed (${reason})`, { error: summary.error, url: cfg.url });
  }
  summary.durationMs = Date.now() - started;
  finish();
  if (summary.ok && !dryRun) {
    log.info('watcharr', `sync done (${reason})`, {
      pulled: summary.pulled, pushedFinished: summary.pushedFinished, pushedPlanned: summary.pushedPlanned,
      applied: summary.applied, unmatched: summary.unmatched, skipped: summary.skipped, ms: summary.durationMs,
    });
  }
  return summary;
}

/** Settings → "test connection": log in and count the list, with the given or stored credentials. */
export async function testConnection({ url, username, password } = {}) {
  const cfg = settings();
  const api = new WatcharrClient({
    url: url || cfg.url,
    username: username || cfg.username,
    password: password && !/^•+$/.test(password) ? password : cfg.password,
  });
  if (!api.url || !api.username || !api.password) throw Object.assign(new Error('URL, username and password are required'), { status: 422 });
  const list = await api.listWatched();
  const counts = {};
  for (const entry of list) counts[entry.status] = (counts[entry.status] || 0) + 1;
  return { ok: true, total: list.length, counts, username: api.username, url: api.url, tmdb: tmdb.isConfigured() };
}

/* ------------------------------------------------------------------ scheduling */

function scheduleEventSync(reason) {
  const cfg = settings();
  if (!cfg.enabled || !cfg.autoSync) return;
  clearTimeout(eventTimer);
  eventTimer = setTimeout(() => { syncNow({ reason }).catch(() => {}); }, EVENT_DEBOUNCE_MS);
  eventTimer.unref?.();
}

function attachListeners() {
  if (listenersAttached) return;
  listenersAttached = true;
  // A play that crossed the "seen" line, or a title added to the playlist:
  // tell Watcharr soon, not at the next interval.
  history.events.on('play', ({ summary }) => { if (summary?.seen && settings().pushFinished) scheduleEventSync('play'); });
  history.events.on('added', () => { if (settings().pushPlanned) scheduleEventSync('added'); });
}

/** Start (or restart after a Settings save) the periodic sync. */
export function start({ immediate = true } = {}) {
  stop();
  attachListeners();
  const cfg = settings();
  client = null; // credentials may have changed
  if (!cfg.enabled) return false;
  if (!cfg.autoSync) return true; // manual only: "sync now" in Settings / History
  if (cfg.syncIntervalMinutes > 0) {
    timer = setInterval(() => { syncNow({ reason: 'interval' }).catch(() => {}); }, cfg.syncIntervalMinutes * 60000);
    timer.unref?.();
  }
  if (immediate) setTimeout(() => { syncNow({ reason: 'startup' }).catch(() => {}); }, 3000).unref?.();
  return true;
}

export function stop() {
  clearInterval(timer);
  clearTimeout(eventTimer);
  timer = null;
  eventTimer = null;
}

export const reconfigure = () => start({ immediate: true });

/** Test hook: swap the remote snapshot without a server. */
export function _setRemote(entries = []) {
  remote = { at: new Date().toISOString(), entries: new Map(entries.map(normaliseRemote).filter(Boolean).map((entry) => [remoteKey(entry.type, entry.tmdbId), entry])) };
}

export default {
  settings, status, syncNow, testConnection, start, stop, reconfigure,
  seenTitles, plannedTitles, remoteFor, externalStateFor, resolveTmdbId, WatcharrClient,
};
