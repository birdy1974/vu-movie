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
 *   POST /api/watched/episode {watchedId, seasonNumber, episodeNumber, status}
 *                             → {watchedEpisode, statusChangedHookResponse:{newShowStatus}}
 *   (a show's entry in GET /api/watched carries watchedEpisodes[] and
 *    watchedSeasons[] with {seasonNumber, episodeNumber, status, updatedAt})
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
 * Series: a stream is one episode ("The Wire S01E02", season/episode on the
 * stream or parsed from the title). An episode seen here → that episode
 * FINISHED in Watcharr under the show's entry (created as WATCHING when
 * missing); the show itself is set to FINISHED once every episode TMDB lists
 * is FINISHED. Watcharr → here per episode as well: an episode FINISHED there
 * tags/disables/removes *that* playlist item, and a show that is WATCHING
 * there is offered with its next unseen episode (Search tag, watchlist rail).
 *
 * Persistent state (config `watcharr.state`, stripped from publicConfig):
 *   pushed   { "<type>:<tmdbId>[:sSeE]": { status, at } }  what we told
 *            Watcharr, so a title the user later deleted there is not pushed again
 *   applied  [ "<type>:<tmdbId>[:sSeE]" ]  onFinished already carried out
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

  /** Set one episode of a show (idempotent on Watcharr's side). */
  setEpisode(watchedId, { season, episode, status = 'FINISHED' }) {
    return this.request('POST', '/watched/episode', {
      watchedId: Number(watchedId), seasonNumber: Number(season), episodeNumber: Number(episode), status,
    });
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
    // Shows: "s1e2" → { id, status, updatedAt }, and the seasons marked as a whole.
    episodes: new Map((Array.isArray(entry.watchedEpisodes) ? entry.watchedEpisodes : [])
      .filter((ep) => Number(ep?.seasonNumber) >= 0 && Number(ep?.episodeNumber) > 0)
      .map((ep) => [episodeKey(ep.seasonNumber, ep.episodeNumber), { id: ep.id || null, status: STATUSES.includes(ep.status) ? ep.status : 'FINISHED', updatedAt: ep.updatedAt || ep.createdAt || null }])),
    seasons: new Map((Array.isArray(entry.watchedSeasons) ? entry.watchedSeasons : [])
      .filter((se) => Number(se?.seasonNumber) >= 0)
      .map((se) => [Number(se.seasonNumber), STATUSES.includes(se.status) ? se.status : 'FINISHED'])),
  };
}

const remoteKey = (type, tmdbId) => `${type === 'series' || type === 'tv' ? 'series' : 'movie'}:${tmdbId}`;
const episodeKey = (season, episode) => `s${Number(season)}e${Number(episode)}`;

/** Is this episode FINISHED in Watcharr — on its own, through its season, or through the whole show? */
function episodeFinished(entry, season, episode) {
  if (!entry) return false;
  if (entry.status === 'FINISHED') return true;
  if (entry.seasons?.get(Number(season)) === 'FINISHED') return true;
  return entry.episodes?.get(episodeKey(season, episode))?.status === 'FINISHED';
}

/* ------------------------------------------------------------------ TMDB: what a show consists of */

const SEASONS_TTL = 24 * 3600;
const seasonsMemo = new Map();

/**
 * [{ season, episodeCount }] of a show (specials/season 0 left out), cached a
 * day; null when TMDB is not configured or fails. Drives "next episode" and
 * "the whole show is finished".
 */
export async function showSeasons(tmdbId, { fetchSeasons = tmdb.getTVSeasons, configured = tmdb.isConfigured } = {}) {
  if (!tmdbId) return null;
  const key = `watcharr:seasons:v1:${tmdbId}`;
  if (seasonsMemo.has(key)) return seasonsMemo.get(key);
  const cached = await repo.cacheGet(key);
  if (cached?.seasons) { seasonsMemo.set(key, cached.seasons); return cached.seasons; }
  if (!configured()) return null;
  try {
    const seasons = (await fetchSeasons(tmdbId))
      .filter((se) => se.season > 0 && se.episodeCount > 0)
      .map((se) => ({ season: se.season, episodeCount: se.episodeCount }));
    await repo.cacheSet(key, { seasons }, SEASONS_TTL);
    seasonsMemo.set(key, seasons);
    return seasons;
  } catch (err) {
    log.warn('watcharr', `TMDB seasons of ${tmdbId} failed`, { error: errorText(err) });
    return null;
  }
}

/**
 * Where a show stands in Watcharr: `{ status, finished, last, next, complete,
 * total }` — `last` = the highest FINISHED episode, `next` = the first one
 * after it that is not FINISHED (from TMDB's episode counts; without them the
 * episode after `last`, flagged `guessed`), `complete` = every listed episode
 * is FINISHED.
 */
export function progressOf(entry, seasons = null) {
  const done = new Set();
  if (entry) {
    for (const [key, ep] of entry.episodes || []) if (ep.status === 'FINISHED') done.add(key);
    for (const [season, status] of entry.seasons || []) {
      if (status !== 'FINISHED') continue;
      const count = seasons?.find((se) => se.season === season)?.episodeCount || 0;
      for (let e = 1; e <= count; e += 1) done.add(episodeKey(season, e));
    }
  }
  const parse = (key) => { const m = /^s(\d+)e(\d+)$/.exec(key); return { season: Number(m[1]), episode: Number(m[2]) }; };
  const finishedList = [...done].map(parse).sort((a, b) => a.season - b.season || a.episode - b.episode);
  const last = finishedList[finishedList.length - 1] || null;
  const total = seasons ? seasons.reduce((sum, se) => sum + se.episodeCount, 0) : null;
  let next = null;
  let complete = false;
  if (entry?.status === 'FINISHED') complete = true;
  else if (seasons) {
    outer: for (const se of seasons) {
      for (let e = 1; e <= se.episodeCount; e += 1) {
        if (!done.has(episodeKey(se.season, e))) { next = { season: se.season, episode: e }; break outer; }
      }
    }
    complete = !next && total > 0 && finishedList.length >= total;
  } else if (last) next = { season: last.season, episode: last.episode + 1, guessed: true };
  else next = { season: 1, episode: 1, guessed: true };
  if (complete) next = null;
  return { status: entry?.status || null, finished: finishedList.length, last, next, complete, total };
}

/* ------------------------------------------------------------------ TMDB resolution */

const tmdbMemo = new Map();

/**
 * The TMDB id of a local title: the stream's own id when it has one, else a
 * cached TMDB title search (year ±1 must agree when both sides know it).
 * Returns the id as a string, or null when it cannot be told apart.
 */
export async function resolveTmdbId(subject = {}, { search = tmdb.searchTMDB, configured = tmdb.isConfigured } = {}) {
  if (subject.tmdbId && /^\d+$/.test(String(subject.tmdbId))) return String(subject.tmdbId);
  const kind = history.kindOf(subject.kind);
  // An episode's stream is named after the episode; the show is what TMDB knows.
  const title = String(kind === 'series' ? history.showTitle(subject.title) : subject.title || '').trim();
  if (!title || !configured()) return null;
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

/** TMDB season lists fetched in the last pass, by tmdbId (for progress without I/O). */
let seasonsSeen = new Map();

/**
 * Titles Watcharr knows, for the known-title index (empty when pullHide is
 * off): FINISHED/DROPPED movies and shows (seen elsewhere), plus WATCHING /
 * PLANNED shows with their progress — those only tag a search result with
 * the next episode, they hide nothing.
 */
export function seenTitles() {
  if (!settings().enabled || !settings().pullHide) return [];
  const out = [];
  for (const entry of remote.entries.values()) {
    const seen = SEEN_STATUSES.includes(entry.status);
    if (!seen && entry.type !== 'series') continue;
    if (!seen && !['WATCHING', 'PLANNED', 'HOLD'].includes(entry.status)) continue;
    out.push({
      tmdbId: entry.tmdbId, imdbId: entry.imdbId, title: entry.title, year: entry.year, kind: entry.type,
      status: entry.status, at: entry.updatedAt, source: 'watcharr', watcharrId: entry.id,
      ...(entry.type === 'series' ? { progress: publicProgress(progressOf(entry, seasonsSeen.get(entry.tmdbId) || null)) } : {}),
    });
  }
  return out;
}

const publicProgress = (progress) => ({ finished: progress.finished, last: progress.last, next: progress.next, complete: progress.complete, total: progress.total });

/**
 * The Watchlist rail of Discover: PLANNED titles, and shows that are WATCHING
 * with the next episode to look for (first).
 */
export function plannedTitles() {
  if (!settings().enabled) return [];
  const rows = [];
  for (const entry of remote.entries.values()) {
    const watching = entry.type === 'series' && entry.status === 'WATCHING';
    if (entry.status !== 'PLANNED' && !watching) continue;
    const progress = entry.type === 'series' ? publicProgress(progressOf(entry, seasonsSeen.get(entry.tmdbId) || null)) : null;
    if (watching && !progress?.next) continue; // every episode seen: nothing to look for
    rows.push({
      tmdbId: entry.tmdbId, imdbId: entry.imdbId, title: entry.title, year: entry.year,
      type: entry.type, poster: entry.poster, overview: entry.overview, addedAt: entry.createdAt,
      status: entry.status, ...(progress ? { progress } : {}),
    });
  }
  return rows.sort((a, b) => (a.status === 'WATCHING' ? 0 : 1) - (b.status === 'WATCHING' ? 0 : 1) || String(b.addedAt).localeCompare(String(a.addedAt)));
}

/** The Watcharr entry of a local title, or null. Matches by TMDB id only. */
export function remoteFor(subject = {}) {
  if (!subject?.tmdbId) return null;
  return remote.entries.get(remoteKey(subject.kind || subject.type, subject.tmdbId)) || null;
}

/**
 * For the Playlist/History rows: `{ source:'watcharr', status, at, scope }`
 * or null. For an episode the episode's own status (scope 'episode'); the
 * show's status rides along as `show`. Without an episode number, the show's.
 */
export async function externalStateFor(subject = {}) {
  if (!settings().enabled || !remote.entries.size) return null;
  const tmdbId = await resolveTmdbId(subject).catch(() => null);
  const entry = tmdbId ? remoteFor({ ...subject, tmdbId }) : null;
  if (!entry) return null;
  const se = history.kindOf(subject.kind) === 'series' ? history.episodeOf(subject) : null;
  if (!se) return { source: 'watcharr', status: entry.status, at: entry.updatedAt, watcharrId: entry.id, scope: entry.type === 'series' ? 'show' : 'title' };
  const episode = entry.episodes?.get(episodeKey(se.season, se.episode)) || null;
  if (episodeFinished(entry, se.season, se.episode)) {
    return { source: 'watcharr', status: 'FINISHED', at: episode?.updatedAt || entry.updatedAt, watcharrId: entry.id, scope: 'episode', show: entry.status, season: se.season, episode: se.episode };
  }
  if (episode) return { source: 'watcharr', status: episode.status, at: episode.updatedAt, watcharrId: entry.id, scope: 'episode', show: entry.status, season: se.season, episode: se.episode };
  // The show is known, this episode is not: the show's status, said so.
  return { source: 'watcharr', status: entry.status, at: entry.updatedAt, watcharrId: entry.id, scope: 'show', show: entry.status, season: se.season, episode: se.episode };
}

/** The episodes of a show that count as FINISHED in Watcharr: [{ season, episode }], seasons/whole show expanded with TMDB's counts. */
export async function finishedEpisodes(tmdbId) {
  const entry = tmdbId ? remote.entries.get(remoteKey('series', tmdbId)) : null;
  if (!entry) return [];
  const seasons = await showSeasons(tmdbId);
  const out = new Map();
  for (const [key, ep] of entry.episodes) if (ep.status === 'FINISHED') out.set(key, key);
  for (const se of seasons || []) {
    if (entry.status === 'FINISHED' || entry.seasons.get(se.season) === 'FINISHED') {
      for (let e = 1; e <= se.episodeCount; e += 1) out.set(episodeKey(se.season, e), episodeKey(se.season, e));
    }
  }
  return [...out.keys()].map((key) => { const m = /^s(\d+)e(\d+)$/.exec(key); return { season: Number(m[1]), episode: Number(m[2]) }; })
    .sort((a, b) => a.season - b.season || a.episode - b.episode);
}

/** Where a show stands in Watcharr (for the UI): progressOf with the TMDB seasons, by tmdbId or title. */
export async function seriesProgress(subject = {}) {
  if (!settings().enabled) return null;
  let tmdbId = await resolveTmdbId({ ...subject, kind: 'series' }).catch(() => null);
  let entry = tmdbId ? remote.entries.get(remoteKey('series', tmdbId)) : null;
  if (!entry && subject.title) {
    // No TMDB key (or no hit): the show by title + year in what Watcharr sent.
    const key = history.titleKey({ title: subject.title, kind: 'series' });
    const year = Number(subject.year) || null;
    const hits = [...remote.entries.values()].filter((candidate) => candidate.type === 'series'
      && history.titleKey({ title: candidate.title, kind: 'series' }) === key
      && (!year || !candidate.year || Math.abs(candidate.year - year) <= 1));
    if (hits.length === 1) { entry = hits[0]; tmdbId = entry.tmdbId; }
  }
  if (!entry) return null;
  const seasons = await showSeasons(tmdbId);
  return { tmdbId, title: entry.title, status: entry.status, ...publicProgress(progressOf(entry, seasons)) };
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
    watching: [...remote.entries.values()].filter((entry) => entry.type === 'series' && entry.status === 'WATCHING').length,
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
  // One row per title — for a series per *episode* ("The Wire" + s1e2); the
  // show is what gets resolved against TMDB, the episode is what is synced.
  const keyOf = (subject) => {
    const se = history.kindOf(subject.kind) === 'series' ? history.episodeOf(subject) : null;
    return `${history.titleKey(subject)}|${Number(subject.year) || ''}${se ? `|${episodeKey(se.season, se.episode)}` : ''}`;
  };
  const put = (subject, extra) => {
    const key = keyOf(subject);
    const kind = history.kindOf(subject.kind);
    const se = kind === 'series' ? history.episodeOf(subject) : null;
    const current = rows.get(key) || {
      ...subject, kind, streamIds: [],
      title: kind === 'series' ? history.showTitle(subject.title) : subject.title,
      episodeTitle: subject.title,
      season: se?.season || null, episode: se?.episode || null,
    };
    if (subject.streamId && !current.streamIds.includes(subject.streamId)) current.streamIds.push(subject.streamId);
    rows.set(key, { ...current, ...extra, tmdbId: current.tmdbId || subject.tmdbId || null });
  };
  for (const entry of await playlist.entries()) {
    const stream = entry.stream;
    const meta = stream.payload?.meta || {};
    put({
      streamId: stream.id, title: stream.title, year: stream.year, kind: history.kindOf(stream.kind),
      tmdbId: stream.tmdbId || meta.tmdbId || null, imdbId: stream.imdbId || meta.imdbId || null,
      season: stream.season || stream.upstream?.season || null, episode: stream.episode || stream.upstream?.episode || null,
    }, { inPlaylist: true, enabled: entry.enabled, addedAt: entry.addedAt, watch: entry.watch });
  }
  for (const event of playlist.removalHistory()) {
    const subject = { streamId: event.streamId, title: event.title, year: event.year, kind: event.kind, tmdbId: event.tmdbId, imdbId: event.imdbId, season: event.season, episode: event.episode };
    if (rows.has(keyOf(subject))) continue;
    put(subject, { inPlaylist: false, removed: true, watch: history.watchStateFor(subject) });
  }
  for (const play of history.listPlays()) {
    const subject = { streamId: play.streamId, title: play.title, year: play.year, kind: play.kind, tmdbId: play.tmdbId, imdbId: play.imdbId, season: play.season, episode: play.episode };
    if (rows.has(keyOf(subject))) continue;
    put(subject, { inPlaylist: false, watch: history.watchStateFor(subject) });
  }
  return [...rows.values()];
}

/**
 * Run (or, with `dryRun`, only plan) one two-way pass. One at a time: a
 * second caller gets the running pass. The summary lists every action as
 * `{ kind, title, year, type, tmdbId, season?, episode?, via?, what?, why? }`
 * — the preview the Settings card shows before "apply".
 */
export function syncNow({ reason = 'manual', dryRun = false } = {}) {
  if (syncing) return syncing;
  syncing = runSync(reason, { dryRun }).finally(() => { syncing = null; });
  return syncing;
}

const pickWatch = (a, b) => {
  if (!a) return b || null;
  if (!b) return a;
  if (Boolean(a.seen) !== Boolean(b.seen)) return a.seen ? a : b;
  return (Number(a.percent) || 0) >= (Number(b.percent) || 0) ? a : b;
};

/** Merge two local rows that turned out to be the same title (or episode). */
function mergeUnits(current, title) {
  return {
    ...current,
    members: [...(current.members || [current]), title],
    streamIds: [...new Set([...current.streamIds, ...title.streamIds])],
    inPlaylist: current.inPlaylist || title.inPlaylist,
    enabled: current.enabled || title.enabled,
    imdbId: current.imdbId || title.imdbId || null,
    watch: pickWatch(current.watch, title.watch),
  };
}

/**
 * Local titles grouped by what they are in Watcharr: two playlist streams of
 * one film (two sources, two qualities) are one title there, so they are
 * merged before anything is pushed — one add, one FINISHED, one removal rule.
 * A series becomes one *show* group with its episodes as units (plus the
 * streams that carry no episode number at all).
 */
async function groupedTitles() {
  const movies = new Map();
  const shows = new Map(); // "series:<tmdbId>" → { title, year, tmdbId, key, episodes: Map("s1e2" → unit), loose: [unit] }
  const missing = [];
  const seenTwice = [];
  for (const title of await localTitles()) {
    const tmdbId = await resolveTmdbId(title);
    if (!tmdbId) {
      if (title.inPlaylist || title.watch?.seen) missing.push({ title: title.episodeTitle || title.title, year: title.year, kind: title.kind, streamId: title.streamIds[0] || null });
      continue;
    }
    const key = remoteKey(title.kind, tmdbId);
    if (title.kind === 'series') {
      const show = shows.get(key) || { key, title: title.title, year: title.year, tmdbId, kind: 'series', imdbId: title.imdbId || null, episodes: new Map(), loose: [], streamIds: [] };
      show.streamIds = [...new Set([...show.streamIds, ...title.streamIds])];
      show.imdbId = show.imdbId || title.imdbId || null;
      if (title.season && title.episode) {
        const epKey = episodeKey(title.season, title.episode);
        const current = show.episodes.get(epKey);
        const unit = current ? mergeUnits(current, title) : { ...title, tmdbId, key: `${key}:${epKey}`, members: [title] };
        show.episodes.set(epKey, unit);
        if (current?.inPlaylist && title.inPlaylist) seenTwice.push(unit);
      } else {
        show.loose.push({ ...title, tmdbId, key });
      }
      shows.set(key, show);
      continue;
    }
    const current = movies.get(key);
    if (!current) { movies.set(key, { ...title, tmdbId, key, members: [title] }); continue; }
    const merged = mergeUnits(current, title);
    movies.set(key, merged);
    if (current.inPlaylist && title.inPlaylist) seenTwice.push(merged);
  }
  return { movies: [...movies.values()], shows: [...shows.values()], missing, seenTwice };
}

async function runSync(reason, { dryRun = false } = {}) {
  const cfg = settings();
  const started = Date.now();
  const summary = { at: new Date(started).toISOString(), reason, dryRun, ok: false, pulled: 0, pushedFinished: 0, pushedPlanned: 0, pushedEpisodes: 0, applied: 0, unmatched: 0, skipped: 0, duplicates: 0, error: null, actions: [] };
  const note = (kind, title, extra = {}) => {
    if (summary.actions.length < 500) {
      summary.actions.push({
        kind, title: title.title, year: title.year || null, type: title.kind, tmdbId: title.tmdbId || null, streamIds: title.streamIds || [],
        ...(title.season && title.episode ? { season: title.season, episode: title.episode } : {}), ...extra,
      });
    }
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
    const { movies, shows, missing, seenTwice } = await groupedTitles();
    let stateDirty = false;
    const now = () => new Date().toISOString();
    const markPushed = (key, status) => { if (!dryRun) { state.pushed[key] = { status, at: now() }; stateDirty = true; } };
    const markApplied = (key) => { if (!dryRun) { state.applied.push(key); stateDirty = true; } };
    for (const twice of seenTwice) note('duplicate', twice, { why: `${twice.streamIds.length} playlist items are the same ${twice.season ? 'episode' : 'title'} — Watcharr gets it once` });

    // Keep the snapshot in step with what was just sent, so the rows show it
    // right away and the rest of this pass sees it.
    const remember = (key, created, title, status, when) => {
      const normalised = normaliseRemote(created) || {
        id: created?.id || null, tmdbId: title.tmdbId, imdbId: title.imdbId || null, type: title.kind, status,
        title: title.title, year: title.year, poster: null, overview: '', createdAt: when, updatedAt: when, episodes: new Map(), seasons: new Map(),
      };
      const entry = { ...normalised, status };
      remote.entries.set(key, entry);
      return entry;
    };
    const applyToPlaylist = async (unit) => {
      const playlist = await import('../playlist/index.js');
      for (const streamId of unit.streamIds) {
        if (cfg.onFinished === 'remove') await playlist.removeItem(streamId, { reason: 'watched' });
        else if (unit.enabled !== false) await playlist.updateItem(streamId, { enabled: false });
      }
    };

    // ---- movies
    for (const title of movies) {
      const { tmdbId, key } = title;
      const entry = remote.entries.get(key);
      const pushed = state.pushed[key] || null;

      // 2. vu-movie → Watcharr: FINISHED.
      if (cfg.pushFinished && title.watch?.seen && pushed?.status !== 'FINISHED') {
        const watchedDate = title.watch.lastPlayedAt || now();
        if (!entry) {
          note('push-finished', title, { via: 'add', watchedDate });
          if (!dryRun) remember(key, await api.addWatched({ tmdbId, type: title.kind, status: 'FINISHED', watchedDate }), title, 'FINISHED', watchedDate);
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
              entry.updatedAt = now();
            }
            summary.pushedFinished += 1;
          }
        }
        markPushed(key, 'FINISHED');
      }

      // 3. vu-movie → Watcharr: PLANNED for playlist items Watcharr does not know.
      if (cfg.pushPlanned && title.inPlaylist && !entry && !pushed && !title.watch?.seen) {
        note('push-planned', title, { via: 'add' });
        if (!dryRun) remember(key, await api.addWatched({ tmdbId, type: title.kind, status: 'PLANNED' }), title, 'PLANNED', now());
        markPushed(key, 'PLANNED');
        summary.pushedPlanned += 1;
      }

      // 4. Watcharr → vu-movie: a FINISHED title still in the playlist — also
      //    one vu-movie itself just reported, so a film watched on the box
      //    leaves the list in the same pass.
      const nowRemote = remote.entries.get(key);
      const willBeFinished = nowRemote?.status === 'FINISHED' || (dryRun && summary.actions.some((a) => a.kind === 'push-finished' && a.tmdbId === tmdbId && a.type === 'movie'));
      if (cfg.onFinished !== 'none' && title.inPlaylist && willBeFinished && !state.applied.includes(key)) {
        note('apply', title, { what: cfg.onFinished });
        if (!dryRun) {
          await applyToPlaylist(title);
          log.info('watcharr', `"${title.title}" is FINISHED in Watcharr — playlist item ${cfg.onFinished === 'remove' ? 'removed' : 'disabled'}`);
        }
        markApplied(key);
        summary.applied += 1;
      }
    }

    // ---- series: per episode under the show's entry
    seasonsSeen = new Map();
    for (const show of shows) {
      const { tmdbId, key } = show;
      let entry = remote.entries.get(key) || null;
      const units = [...show.episodes.values()].sort((a, b) => a.season - b.season || a.episode - b.episode);
      const seenUnits = units.filter((unit) => unit.watch?.seen);
      const inPlaylist = units.some((unit) => unit.inPlaylist) || show.loose.some((unit) => unit.inPlaylist);
      const finishedHere = new Set(); // episodes FINISHED after this pass (for "whole show done" and the pull)
      let addNoted = false; // dry run: "add the show" is said once, not per episode

      // 2. vu-movie → Watcharr: each seen episode FINISHED.
      if (cfg.pushFinished) {
        for (const unit of seenUnits) {
          const epKey = episodeKey(unit.season, unit.episode);
          const pushed = state.pushed[unit.key];
          if (pushed?.status === 'FINISHED') { finishedHere.add(epKey); continue; }
          if (entry && ['DROPPED', 'HOLD'].includes(entry.status) && entry.updatedAt && String(entry.updatedAt) > String(unit.watch.lastPlayedAt || '')) {
            summary.skipped += 1;
            note('skip', unit, { why: `show is ${entry.status} in Watcharr after the last play here` });
            continue;
          }
          if (!entry) {
            if (!addNoted) note('push-show', show, { via: 'add', status: 'WATCHING' });
            addNoted = true;
            if (!dryRun) entry = remember(key, await api.addWatched({ tmdbId, type: 'series', status: 'WATCHING' }), show, 'WATCHING', now());
          }
          if (entry && episodeFinished(entry, unit.season, unit.episode)) {
            finishedHere.add(epKey);
            markPushed(unit.key, 'FINISHED');
            continue;
          }
          note('push-episode', unit, { via: 'episode', watchedDate: unit.watch.lastPlayedAt || null });
          if (!dryRun && entry) {
            const answer = await api.setEpisode(entry.id, { season: unit.season, episode: unit.episode, status: 'FINISHED' });
            entry.episodes.set(epKey, { id: answer?.watchedEpisode?.id || null, status: 'FINISHED', updatedAt: now() });
            const newShowStatus = answer?.statusChangedHookResponse?.newShowStatus;
            if (newShowStatus && STATUSES.includes(newShowStatus)) entry.status = newShowStatus;
            else if (entry.status === 'PLANNED') { await api.updateWatched(entry.id, { status: 'WATCHING' }); entry.status = 'WATCHING'; }
          }
          finishedHere.add(epKey);
          markPushed(unit.key, 'FINISHED');
          summary.pushedEpisodes += 1;
        }
        // A seen series stream without an episode number: the show is at
        // least being watched — say so, but no episode can be ticked.
        const looseSeen = show.loose.filter((unit) => unit.watch?.seen);
        if (looseSeen.length && (!entry || entry.status === 'PLANNED') && !state.pushed[`${key}:loose`]) {
          if (!addNoted) note('push-show', show, { via: entry ? 'update' : 'add', status: 'WATCHING', why: `${looseSeen.length} seen stream(s) without an episode number` });
          if (!dryRun) {
            if (!entry) entry = remember(key, await api.addWatched({ tmdbId, type: 'series', status: 'WATCHING' }), show, 'WATCHING', now());
            else { await api.updateWatched(entry.id, { status: 'WATCHING' }); entry.status = 'WATCHING'; }
          }
          markPushed(`${key}:loose`, 'WATCHING');
        }
      }

      // 2b. The whole show: every episode TMDB lists is FINISHED → the show is.
      const seasons = await showSeasons(tmdbId);
      if (seasons) seasonsSeen.set(tmdbId, seasons);
      if (cfg.pushFinished && entry && entry.status !== 'FINISHED' && seasons && (finishedHere.size || entry.status === 'WATCHING')) {
        const projected = dryRun ? { ...entry, episodes: new Map([...entry.episodes, ...[...finishedHere].map((epKey) => [epKey, { status: 'FINISHED' }])]) } : entry;
        const progress = progressOf(projected, seasons);
        if (progress.complete && !state.pushed[`${key}:complete`]) {
          note('push-show', show, { via: 'update', status: 'FINISHED', why: `all ${progress.total} episodes finished` });
          if (!dryRun) { await api.updateWatched(entry.id, { status: 'FINISHED' }); entry.status = 'FINISHED'; entry.updatedAt = now(); }
          markPushed(`${key}:complete`, 'FINISHED');
          summary.pushedFinished += 1;
        }
      }

      // 3. vu-movie → Watcharr: PLANNED for a show in the playlist Watcharr does not know.
      if (cfg.pushPlanned && inPlaylist && !entry && !state.pushed[key] && !seenUnits.length) {
        note('push-planned', show, { via: 'add' });
        if (!dryRun) entry = remember(key, await api.addWatched({ tmdbId, type: 'series', status: 'PLANNED' }), show, 'PLANNED', now());
        markPushed(key, 'PLANNED');
        summary.pushedPlanned += 1;
      }

      // 4. Watcharr → vu-movie: an episode FINISHED there (on its own, through
      //    its season, or because the whole show is FINISHED/DROPPED) that is
      //    still in the playlist.
      // (In a preview the entry may not exist yet: the episodes pushed above count.)
      if (cfg.onFinished !== 'none' && (entry || finishedHere.size)) {
        for (const unit of units) {
          if (!unit.inPlaylist || state.applied.includes(unit.key)) continue;
          const epKey = episodeKey(unit.season, unit.episode);
          const done = finishedHere.has(epKey) || (entry && (episodeFinished(entry, unit.season, unit.episode) || entry.status === 'DROPPED'));
          if (!done) continue;
          note('apply', unit, { what: cfg.onFinished });
          if (!dryRun) {
            await applyToPlaylist(unit);
            log.info('watcharr', `"${show.title} ${history.episodeLabel(unit.season, unit.episode)}" is FINISHED in Watcharr — playlist item ${cfg.onFinished === 'remove' ? 'removed' : 'disabled'}`);
          }
          markApplied(unit.key);
          summary.applied += 1;
        }
        // Streams without an episode number follow the show as a whole.
        if (entry && SEEN_STATUSES.includes(entry.status)) {
          for (const unit of show.loose) {
            if (!unit.inPlaylist || state.applied.includes(`${key}:${unit.streamIds[0]}`)) continue;
            note('apply', { ...unit, title: unit.episodeTitle || unit.title }, { what: cfg.onFinished, why: `show is ${entry.status} in Watcharr` });
            if (!dryRun) await applyToPlaylist(unit);
            markApplied(`${key}:${unit.streamIds[0]}`);
            summary.applied += 1;
          }
        }
      }
    }
    // Seasons of shows Watcharr knows but the playlist does not: needed for
    // "next episode" on the watchlist. Only shows being watched, cached a day.
    for (const entry of remote.entries.values()) {
      if (entry.type !== 'series' || entry.status !== 'WATCHING' || seasonsSeen.has(entry.tmdbId)) continue;
      const seasons = await showSeasons(entry.tmdbId);
      if (seasons) seasonsSeen.set(entry.tmdbId, seasons);
    }

    if (stateDirty) saveState(state);
    unmatched = missing;
    duplicates = seenTwice.map((twice) => ({ title: twice.episodeTitle || twice.title, year: twice.year, kind: twice.kind, tmdbId: twice.tmdbId, streamIds: twice.streamIds }));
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
      pulled: summary.pulled, pushedFinished: summary.pushedFinished, pushedEpisodes: summary.pushedEpisodes, pushedPlanned: summary.pushedPlanned,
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
