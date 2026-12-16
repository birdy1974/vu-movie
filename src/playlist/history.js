/**
 * vu-movie — what happened to a title after it was added.
 *
 * Two append-only records, both kept in the config next to the addition
 * history (the durable, no-Postgres fallback the playlist already uses):
 *
 *   removals   every title that left the playlist — removed by hand or
 *              dropped because its stream was deleted or expired — as a
 *              snapshot (title, year, kind, ids, poster) so it survives the
 *              stream itself. A removed title stays *known*: the search and
 *              the Discover rails hide it until the user says "forget".
 *
 *   plays      one event per relay session: how far the play head got
 *              (ffmpeg's out_time plus the resume offset — see
 *              relay.playheadSeconds) against the movie's length. From this
 *              a title is "seen" when its furthest play head reached
 *              `playlist.watchedPercent` (75 %) of the length. Only what
 *              flows through the relay is measured: the Enigma2 box, VLC on
 *              the .ts/.mkv URLs, the browser preview, HLS. The "direct
 *              upstream link" never touches the app and leaves no trace.
 *
 * The pure helpers here (keys, matching, summaries) are unit-tested; the
 * reading/writing of config happens in playlist/index.js.
 */

import { EventEmitter } from 'node:events';
import { getConfig, saveConfig } from '../core/config.js';
import { log, errorText } from '../core/log.js';

/**
 * 'play'  { play, summary }   a play was recorded (summary = watchSummary of the title)
 * 'added' { additions }       titles were added to the playlist
 * Integrations (Watcharr) listen here instead of being imported by the playlist.
 */
export const events = new EventEmitter();
events.setMaxListeners(20);

const MAX_REMOVALS = 2000;
const MAX_PLAYS = 2000;
/** Plays shorter than this are a zap-through, not a viewing — not recorded. */
export const MIN_PLAY_SECONDS = 30;
export const DEFAULT_WATCHED_PERCENT = 75;

export const text = (value, fallback = '') => (value === undefined || value === null ? fallback : String(value));

/* ------------------------------------------------------------------ keys */

/** "Léon: The Professional" → "leon the professional" (accents, punctuation, articles' case folded). */
export function canonicalTitle(value) {
  return text(value).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function kindOf(value) {
  return /series|tv|show|episode/i.test(text(value)) ? 'series' : 'movie';
}

/**
 * "S02E05" / "2x05" in a title → { season, episode }, or null. Fields on the
 * record win over the title.
 */
export function episodeOf(entry = {}) {
  const season = Number(entry.season);
  const episode = Number(entry.episode);
  if (season > 0 && episode > 0) return { season, episode };
  const title = text(entry.title);
  const m = /(?:^|[^a-z0-9])s(\d{1,2})\s*[ex](\d{1,3})(?![0-9])/i.exec(title)
    || /(?:^|[^a-z0-9])(\d{1,2})x(\d{2,3})(?![0-9])/i.exec(title);
  return m ? { season: Number(m[1]), episode: Number(m[2]) } : null;
}

/** "The Wire S01E02 - The Detail" → "The Wire": the show an episode belongs to. */
export function showTitle(value) {
  const title = text(value).trim();
  const cut = title.search(/(?:^|[\s.\-–—(\[])(?:s\d{1,2}\s*[ex]\d{1,3}|\d{1,2}x\d{2,3})(?![0-9])/i);
  const head = (cut > 0 ? title.slice(0, cut) : title).replace(/[\s.\-–—:(\[]+$/, '').trim();
  return head || title;
}

/** "S01E02" */
export function episodeLabel(season, episode) {
  return `S${String(Number(season) || 0).padStart(2, '0')}E${String(Number(episode) || 0).padStart(2, '0')}`;
}

/**
 * The identity of a title without its year: the year is matched separately
 * (±1). For a series it is the *show*: "The Wire S01E02" and "The Wire
 * S01E03" share one key, so the show is what Search knows about.
 */
export function titleKey(entry = {}) {
  const kind = kindOf(entry.kind || entry.type);
  return `${kind}|${canonicalTitle(kind === 'series' ? showTitle(entry.title) : entry.title)}`;
}

/* ------------------------------------------------------------------ records */

export function normaliseRemoval(event = {}) {
  const eventId = text(event.eventId).trim();
  const title = text(event.title).trim();
  if (!eventId || !title) return null;
  return {
    eventId,
    streamId: text(event.streamId).trim() || null,
    title,
    year: Number(event.year) || null,
    kind: kindOf(event.kind),
    poster: text(event.poster).trim() || null,
    sourceId: text(event.sourceId).trim() || null,
    tmdbId: text(event.tmdbId).trim() || null,
    imdbId: text(event.imdbId).trim() || null,
    season: episodeOf(event)?.season ?? null,
    episode: episodeOf(event)?.episode ?? null,
    addedAt: text(event.addedAt).trim() || null,
    removedAt: text(event.removedAt).trim() || new Date().toISOString(),
    reason: text(event.reason).trim() || 'removed',
    // true once the user said "show it in search again": the title is no
    // longer hidden, the record itself stays.
    forgotten: event.forgotten === true,
  };
}

export function normalisePlay(event = {}) {
  const streamId = text(event.streamId).trim();
  const playheadSec = Math.max(0, Number(event.playheadSec) || 0);
  if (!streamId || !event.title) return null;
  return {
    streamId,
    title: text(event.title).trim(),
    year: Number(event.year) || null,
    kind: kindOf(event.kind),
    tmdbId: text(event.tmdbId).trim() || null,
    imdbId: text(event.imdbId).trim() || null,
    season: episodeOf(event)?.season ?? null,
    episode: episodeOf(event)?.episode ?? null,
    startedAt: text(event.startedAt).trim() || null,
    endedAt: text(event.endedAt).trim() || new Date().toISOString(),
    playheadSec: Math.round(playheadSec),
    durationSec: Number(event.durationSec) > 0 ? Math.round(Number(event.durationSec)) : null,
    bytesOut: Number(event.bytesOut) || 0,
    output: text(event.output).trim() || null,
    receiver: event.receiver === true,
    reason: text(event.reason).trim() || null,
  };
}

/** Append with a cap, oldest first out. */
export function appendCapped(list, event, max) {
  const next = [...(Array.isArray(list) ? list : []), event];
  return next.length > max ? next.slice(next.length - max) : next;
}
export { MAX_REMOVALS, MAX_PLAYS };

/* ------------------------------------------------------------------ watched */

/**
 * The viewing of one title, from every play that belongs to it (same
 * streamId, or the same title key when the stream was re-resolved under a
 * new id). The furthest play head counts — a movie watched in three evenings
 * is one viewing — against the longest length any play knew.
 *
 * @returns {{ plays: number, playheadSec: number, durationSec: number|null,
 *   percent: number|null, seen: boolean, lastPlayedAt: string|null, totalSec: number }|null}
 */
export function watchSummary(plays = [], { watchedPercent = DEFAULT_WATCHED_PERCENT } = {}) {
  const list = plays.filter(Boolean);
  if (!list.length) return null;
  const playheadSec = Math.max(...list.map((play) => play.playheadSec || 0));
  const durationSec = Math.max(0, ...list.map((play) => play.durationSec || 0)) || null;
  const percent = durationSec ? Math.min(100, Math.round((playheadSec / durationSec) * 100)) : null;
  const lastPlayedAt = list.map((play) => play.endedAt).filter(Boolean).sort().pop() || null;
  return {
    plays: list.length,
    playheadSec,
    durationSec,
    percent,
    seen: percent !== null && percent >= watchedPercent,
    lastPlayedAt,
    // Wall-clock seconds of the sessions together — a rough "time spent".
    totalSec: list.reduce((sum, play) => {
      const a = Date.parse(play.startedAt || ''); const b = Date.parse(play.endedAt || '');
      return sum + (Number.isFinite(a) && Number.isFinite(b) && b > a ? Math.round((b - a) / 1000) : 0);
    }, 0),
  };
}

/** Plays that belong to a title: by stream id first, then by title key + year (±1). */
export function playsFor(plays = [], entry = {}) {
  const ids = new Set([entry.streamId, ...(entry.streamIds || [])].filter(Boolean).map(String));
  const key = entry.title ? titleKey(entry) : null;
  const year = Number(entry.year) || null;
  // For a series the key is the show: the episode has to agree as well.
  const episode = key && kindOf(entry.kind) === 'series' ? episodeOf(entry) : null;
  const sameEpisode = (play) => {
    if (!episode) return true;
    const other = episodeOf(play);
    return Boolean(other) && other.season === episode.season && other.episode === episode.episode;
  };
  return plays.filter((play) => {
    if (!play) return false;
    if (ids.has(String(play.streamId))) return true;
    if (!key || titleKey(play) !== key) return false;
    if (kindOf(entry.kind) === 'series' && !sameEpisode(play)) return false;
    const playYear = Number(play.year) || null;
    return !year || !playYear || Math.abs(playYear - year) <= 1;
  });
}

/* ------------------------------------------------------------------ known titles */

/**
 * An index of the titles the user already has (in the playlist) or had
 * (removed, not forgotten), for hiding them from search results and the
 * Discover rails. Each entry: { state: 'in-playlist'|'removed', title, year,
 * kind, streamId, removedAt, reason, eventId, tmdbId, imdbId }.
 */
export function buildKnownIndex({ items = [], removals = [], external = [] } = {}) {
  const index = { byTmdb: new Map(), byImdb: new Map(), byTitle: new Map(), size: 0 };
  const add = (entry) => {
    if (!entry?.title) return;
    index.size += 1;
    const kind = kindOf(entry.kind);
    if (entry.tmdbId) index.byTmdb.set(`${kind}|${entry.tmdbId}`, entry);
    if (entry.imdbId) index.byImdb.set(String(entry.imdbId).toLowerCase(), entry);
    const key = titleKey(entry);
    if (!index.byTitle.has(key)) index.byTitle.set(key, []);
    index.byTitle.get(key).push(entry);
  };
  // Seen elsewhere (Watcharr) first, then removed titles, current items
  // last: an item that is in the playlist *now* wins over everything else.
  // Series are the exception: one removed episode says less about the show
  // than Watcharr's progress does, so those removals go first (lowest rank).
  const removed = (removal) => add({
    state: 'removed', title: removal.title, year: removal.year, kind: removal.kind,
    streamId: removal.streamId, removedAt: removal.removedAt, reason: removal.reason,
    eventId: removal.eventId, tmdbId: removal.tmdbId, imdbId: removal.imdbId,
    ...(removal.season != null ? { season: removal.season, episode: removal.episode ?? null } : {}),
  });
  for (const removal of removals) {
    if (removal && !removal.forgotten && kindOf(removal.kind) === 'series') removed(removal);
  }
  for (const seen of external) {
    if (!seen?.title && !seen?.tmdbId) continue;
    // FINISHED/DROPPED = seen elsewhere (a movie is hidden, a series tagged);
    // a series that is WATCHING/PLANNED there is only tagged, with the next
    // episode to look for.
    const seenStatus = ['FINISHED', 'DROPPED'].includes(String(seen.status || '').toUpperCase());
    add({
      state: seenStatus ? 'seen-elsewhere' : 'tracked-elsewhere', title: seen.title || `tmdb:${seen.tmdbId}`, year: seen.year, kind: seen.kind,
      streamId: null, removedAt: seen.at || null, reason: `${seen.source || 'external'}:${String(seen.status || '').toLowerCase()}`,
      eventId: null, tmdbId: seen.tmdbId, imdbId: seen.imdbId, source: seen.source || 'external', status: seen.status || null,
      ...(seen.progress ? { progress: seen.progress } : {}),
    });
  }
  for (const removal of removals) {
    if (removal && !removal.forgotten && kindOf(removal.kind) !== 'series') removed(removal);
  }
  for (const item of items) {
    if (!item?.title) continue;
    add({
      state: 'in-playlist', title: item.title, year: item.year, kind: item.kind,
      streamId: item.streamId, tmdbId: item.tmdbId, imdbId: item.imdbId, eventId: null,
      ...(item.season != null ? { season: item.season, episode: item.episode ?? null } : {}),
    });
  }
  return index;
}

/** The known entry a search/Discover candidate corresponds to, or null. */
export function matchKnown(index, candidate = {}) {
  if (!index || !index.size || !candidate) return null;
  const kind = kindOf(candidate.kind || candidate.type);
  if (candidate.tmdbId) {
    const hit = index.byTmdb.get(`${kind}|${candidate.tmdbId}`);
    if (hit) return hit;
  }
  if (candidate.imdbId) {
    const hit = index.byImdb.get(String(candidate.imdbId).toLowerCase());
    if (hit) return hit;
  }
  if (!candidate.title) return null;
  const entries = index.byTitle.get(titleKey({ title: candidate.title, kind })) || [];
  if (!entries.length) return null;
  const year = Number(candidate.year) || null;
  // Prefer the in-playlist entry, then (movies) a removal, then what
  // Watcharr says; a candidate or entry without a year matches on the title
  // alone. For a series Watcharr's progress beats one removed episode.
  const fits = entries.filter((entry) => !year || !entry.year || Math.abs(entry.year - year) <= 1);
  if (!fits.length) return null;
  const rank = kind === 'series' ? ['in-playlist', 'seen-elsewhere', 'tracked-elsewhere', 'removed'] : ['in-playlist', 'removed'];
  for (const state of rank) { const hit = fits.find((entry) => entry.state === state); if (hit) return hit; }
  return fits[fits.length - 1];
}

/**
 * Split a result list into the ones to show and the ones that are known.
 * Every result is annotated with `known` (null or the entry); with
 * `includeKnown` nothing is removed — the UI shows the tag instead.
 */
export function partitionKnown(results = [], index, { includeKnown = false, hideKinds = ['movie'] } = {}) {
  const shown = [];
  const hidden = [];
  for (const result of results) {
    const known = matchKnown(index, result);
    const annotated = known ? { ...result, known: publicKnown(known) } : result;
    // A series in the playlist is usually one episode of it: the series stays
    // visible (tagged) so the next episode can be found; a movie is hidden.
    // "Tracked elsewhere" (WATCHING/PLANNED in Watcharr) never hides anything.
    if (known && known.state !== 'tracked-elsewhere' && !includeKnown && hideKinds.includes(kindOf(result.kind || result.type))) hidden.push(annotated);
    else shown.push(annotated);
  }
  return { results: shown, hidden, hiddenKnown: hidden.map((r) => ({ title: r.title, year: r.year || null, ...r.known })) };
}

export function publicKnown(entry) {
  if (!entry) return null;
  return {
    state: entry.state, streamId: entry.streamId || null, removedAt: entry.removedAt || null,
    reason: entry.reason || null, eventId: entry.eventId || null,
    ...(entry.source ? { source: entry.source, status: entry.status || null } : {}),
    ...(entry.progress ? { progress: entry.progress } : {}),
    ...(entry.season != null ? { season: entry.season, episode: entry.episode ?? null } : {}),
  };
}

/* ------------------------------------------------------------------ storage */

function listOf(name) {
  const list = getConfig().playlist?.[name];
  return Array.isArray(list) ? list : [];
}

export function watchedPercent() {
  const value = Number(getConfig().playlist?.watchedPercent);
  return Number.isFinite(value) && value > 0 && value <= 100 ? value : DEFAULT_WATCHED_PERCENT;
}

/** Every title that left the playlist, oldest first (forgotten ones included). */
export function listRemovals() {
  return listOf('removalHistory').map(normaliseRemoval).filter(Boolean);
}

/** Every measured play, oldest first. */
export function listPlays() {
  return listOf('playHistory').map(normalisePlay).filter(Boolean);
}

function persist(patch, description) {
  try {
    saveConfig({ playlist: patch });
    return true;
  } catch (err) {
    log.warn('playlist', `the config file is not writable — ${description} could not be saved`, { error: errorText(err) });
    return false;
  }
}

/** Append removal events (already normalised) to the durable record. */
export function recordRemovals(events = []) {
  const valid = events.map(normaliseRemoval).filter(Boolean);
  if (!valid.length) return listRemovals();
  let next = listRemovals();
  for (const event of valid) next = appendCapped(next, event, MAX_REMOVALS);
  persist({ removalHistory: next }, 'the playlist removal history');
  return next;
}

/** Stop hiding a removed title from search and Discover; the record stays. */
export function forgetRemoval(eventId) {
  const id = text(eventId).trim();
  let hit = null;
  const next = listRemovals().map((event) => {
    if (event.eventId !== id) return event;
    hit = { ...event, forgotten: true };
    return hit;
  });
  if (hit) persist({ removalHistory: next }, 'the playlist removal history');
  return hit;
}

/**
 * Record how far a relay session got. Called by the relay when a session
 * ends; a play shorter than MIN_PLAY_SECONDS (a zap-through) is not a viewing
 * and is dropped. Returns the stored event or null.
 */
export function recordPlay(event = {}) {
  const play = normalisePlay(event);
  if (!play || play.playheadSec < MIN_PLAY_SECONDS) return null;
  persist({ playHistory: appendCapped(listPlays(), play, MAX_PLAYS) }, 'the play history');
  try { events.emit('play', { play, summary: watchStateFor(play) }); } catch { /* a listener's problem */ }
  return play;
}

/** Drop every recorded play of one stream/title (the user says "mark as not seen"). */
export function forgetPlays(entry = {}) {
  const plays = listPlays();
  const mine = new Set(playsFor(plays, entry));
  if (!mine.size) return 0;
  persist({ playHistory: plays.filter((play) => !mine.has(play)) }, 'the play history');
  return mine.size;
}

/** The viewing summary of one title from the stored plays, or null. */
export function watchStateFor(entry = {}) {
  return watchSummary(playsFor(listPlays(), entry), { watchedPercent: watchedPercent() });
}
