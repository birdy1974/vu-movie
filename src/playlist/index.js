/**
 * vu-movie — the Playlist.
 *
 * Before this module the box had a *set* of streams: every stream that existed
 * was pushed into the bouquet and into the playlist, in creation order. The
 * Playlist tab needs more than that — an explicit order, an enable/disable
 * switch per item, a per-item FFmpeg template and a per-item subtitle — and the
 * outputs (VLC .m3u, Enigma2 bouquet, Xtream catalogue, web player) all have to
 * agree on it.
 *
 * So the playlist is a small ordered list of stream ids with flags, persisted in
 * the config file (it is operator data, not runtime state, and it must survive a
 * restart without Postgres):
 *
 *   playlist.items = [{ streamId, enabled, templateId, subtitleLanguage, addedAt }]
 *
 * Reconciliation is intentionally forgiving: a new stream that is not in the
 * list yet is appended the first time the list is read, while an item the user
 * deliberately removed stays available without being re-added automatically.
 * A deleted stream disappears from the live list, but its append-only title
 * snapshot remains in recommendation history. Nothing has to be registered by
 * hand, and suggestions never consult playback/watch events.
 *
 * Everything else in this file only *reads* the existing core modules
 * (streams/store.js, streams/export.js, enigma2, subtitles) — the scraping,
 * relay and transcoding code is untouched.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { getConfig, saveConfig } from '../core/config.js';
import { repo } from '../core/db.js';
import { log, errorText } from '../core/log.js';
import { normaliseProfile, streamKind } from '../core/media.js';
import { uploadSubtitleToReceiver } from '../subtitles/push.js';
import * as store from '../streams/store.js';
import * as relay from '../streams/relay.js';
import * as exporter from '../streams/export.js';
import * as subs from '../subtitles/index.js';
import * as enigma2 from '../enigma2/index.js';
import * as history from './history.js';
import * as watcharr from '../integrations/watcharr.js';

/**
 * A safety bound on the playlist, not a feature: the list lives in the config
 * file and is rewritten on every change, so a runaway producer (a script that
 * adds a thousand streams) must not make that file unbounded. It sits far
 * above any real playlist. It used to be 300, which a long-running box reaches
 * on its own — the API auto-adds every stream — and the items past 300 were
 * dropped AND recorded as removals, which also hid those titles from Search.
 */
const MAX_ITEMS = 2000;

/**
 * How an item's attached subtitle reaches the receiver.
 *
 *   none  attach nothing
 *   soft  a selectable text track inside the Matroska output — no encode at all
 *   burn  hardcoded into the picture: works on every player, but the relay has
 *         to re-encode the video (the one mode that costs the NAS real CPU)
 *   push  copy the .srt onto the box (FTP / mounted share) under the movie's
 *         name — zero transcoding and zero muxing; Enigma2 picks it up next to
 *         a recording of the same name
 *
 * The mode is stored on the *playlist item*; `soft`/`burn` additionally set the
 * stream profile's `subtitles` field, because that is what the ffmpeg builder
 * reads. `push` deliberately leaves the profile untouched (nothing is muxed).
 */
export const SUBTITLE_MODES = ['none', 'soft', 'burn', 'push'];
/** Modes that reach the ffmpeg profile. */
const MUX_SUBTITLE_MODES = ['none', 'soft', 'burn'];

const text = (value, fallback = '') => (value === undefined || value === null ? fallback : String(value));

/* ------------------------------------------------------------------ *
 * persistence
 *
 * The playlist (order, flags, token) lives in the config file, which is a
 * mounted volume on the NAS. That file is not always writable: a read-only
 * mount, a container started without the volume, or a throwaway environment
 * like the sandbox this repository is previewed in. A failed *write* must
 * never fail a *request* — `GET /api/playlist` used to answer 500 with
 * "EACCES: mkdir '/config'", which left the whole Playlist tab (and with it
 * the preview player, the bouquet and the public outputs) empty.
 *
 * So the writes below are best effort: the change is applied in memory
 * (saveConfig() already updates the running config before it touches the
 * disk), the process keeps behaving consistently until it stops, and the
 * operator is told once that nothing was persisted.
 * ------------------------------------------------------------------ */

/** Token generated for this run when the config file cannot be written. */
let memoryToken = '';
/** False as soon as one config write failed; reported to the UI by /api/playlist. */
let configWritable = true;
let persistFailureLogged = false;
let saveItemsQueue = Promise.resolve();
let historyBackfillComplete = false;

/**
 * Persist a playlist patch, tolerating a config file that cannot be written.
 * Returns true when the change really reached the disk.
 */
function persistPlaylist(patch, description) {
  try {
    saveConfig({ playlist: patch });
    configWritable = true;
    return true;
  } catch (err) {
    configWritable = false;
    if (!persistFailureLogged) {
      persistFailureLogged = true;
      log.warn('playlist', `the config file is not writable — ${description} could not be saved (kept in memory for this run only)`,
        { error: errorText(err) });
    }
    return false;
  }
}

/** Whether the last playlist write reached the config file (the UI shows a hint when it did not). */
export function configWritableNow() { return configWritable; }

/** One playlist entry, coerced into the shape the rest of the app expects. */
function normaliseItem(entry = {}) {
  const streamId = text(entry.streamId || entry.stream_id || entry.id).trim();
  if (!streamId) return null;
  return {
    streamId,
    enabled: entry.enabled !== false,
    templateId: text(entry.templateId).trim(),
    subtitleLanguage: text(entry.subtitleLanguage).trim().toLowerCase(),
    // '' = not chosen yet: the item then follows the stream profile.
    subtitleMode: SUBTITLE_MODES.includes(text(entry.subtitleMode).trim().toLowerCase())
      ? text(entry.subtitleMode).trim().toLowerCase()
      : '',
    addedAt: text(entry.addedAt, new Date().toISOString()),
  };
}

function rawItems() {
  const items = getConfig().playlist?.items;
  return Array.isArray(items) ? items.map(normaliseItem).filter(Boolean) : [];
}

/** The playlist name, used for the bouquet, the M3U and the Xtream account. */
export function name() {
  return text(getConfig().playlist?.name, 'vu-movie').trim() || 'vu-movie';
}

/**
 * The unguessable handle in every public output URL (/pl/<token>/…). Created on
 * first use and stored in the config, so an URL handed to the VU+ or to an IPTV
 * app keeps working across restarts. When the config file cannot be written the
 * token is still generated and reused for the lifetime of the process, so those
 * URLs work for this run instead of the endpoint failing.
 */
export function token() {
  const existing = text(getConfig().playlist?.token).trim();
  if (existing) return existing;
  if (memoryToken) return memoryToken;
  const created = crypto.randomBytes(12).toString('base64url');
  memoryToken = created;
  const stored = persistPlaylist({ token: created }, 'the playlist token');
  log.info('playlist', stored
    ? 'generated the playlist token for the public output URLs'
    : 'generated the playlist token for this run (it could not be written to the config file)');
  return created;
}

export function tokenMatches(candidate) {
  const expected = text(getConfig().playlist?.token).trim() || memoryToken;
  if (!expected || !candidate) return false;
  const a = Buffer.from(String(candidate));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Coerce an append-only title snapshot, whether it came from config or Postgres. */
function normaliseAdditionEvent(event = {}) {
  const eventId = text(event.eventId || event.event_id).trim();
  const streamId = text(event.streamId || event.stream_id).trim();
  const title = text(event.title).trim();
  if (!eventId || !streamId || !title) return null;
  const genres = Array.isArray(event.genres) ? [...new Set(event.genres.map((genre) => text(genre).trim()).filter(Boolean))] : [];
  return {
    eventId,
    streamId,
    title,
    year: Number(event.year) || null,
    kind: /series|tv|show/i.test(text(event.kind || event.type)) ? 'series' : 'movie',
    poster: text(event.poster).trim() || null,
    description: text(event.description).trim() || null,
    sourceId: text(event.sourceId || event.source_id).trim() || null,
    tmdbId: text(event.tmdbId || event.tmdb_id).trim() || null,
    imdbId: text(event.imdbId || event.imdb_id).trim() || null,
    genres,
    addedAt: text(event.addedAt || event.added_at, new Date().toISOString()),
  };
}

function additionEventForStream(streamId, stream) {
  if (!stream) return null;
  const meta = stream.payload?.meta || stream.meta || {};
  const event = normaliseAdditionEvent({
    eventId: crypto.randomUUID(),
    streamId,
    title: stream.title || stream.name || 'Untitled',
    year: stream.year,
    kind: stream.kind,
    poster: stream.poster,
    description: stream.description,
    sourceId: stream.sourceId || stream.source_id,
    tmdbId: stream.tmdbId || stream.tmdb_id || meta.tmdbId || meta.tmdb_id,
    imdbId: stream.imdbId || stream.imdb_id || meta.imdbId || meta.imdb_id,
    genres: stream.genres || meta.genres,
    addedAt: new Date().toISOString(),
  });
  return event;
}

/**
 * The snapshot of a title that is leaving the playlist. The stream is the
 * best source; when it is already gone (deleted, expired) the newest addition
 * event of that stream still knows the title.
 */
function removalEventFor(item, { stream = null, additions = [], reason = 'removed' } = {}) {
  const last = additions.filter((event) => event.streamId === item.streamId)
    .sort((a, b) => String(a.addedAt).localeCompare(String(b.addedAt))).pop() || null;
  const meta = stream?.payload?.meta || stream?.meta || {};
  const pick = (...values) => values.find((value) => value !== undefined && value !== null && String(value).trim() !== '');
  const title = pick(stream?.title, stream?.name, last?.title);
  if (!title) return null;
  return history.normaliseRemoval({
    eventId: crypto.randomUUID(),
    streamId: item.streamId,
    title,
    year: pick(stream?.year, last?.year),
    kind: pick(stream?.kind, last?.kind),
    poster: pick(stream?.poster, last?.poster),
    sourceId: pick(stream?.sourceId, stream?.source_id, last?.sourceId),
    tmdbId: pick(stream?.tmdbId, stream?.tmdb_id, meta.tmdbId, meta.tmdb_id, last?.tmdbId),
    imdbId: pick(stream?.imdbId, stream?.imdb_id, meta.imdbId, meta.imdb_id, last?.imdbId),
    season: pick(stream?.season, stream?.upstream?.season),
    episode: pick(stream?.episode, stream?.upstream?.episode),
    addedAt: pick(item.addedAt, last?.addedAt),
    removedAt: new Date().toISOString(),
    reason,
  });
}

/**
 * What the receiver sees of the playlist: the enabled items, their order and
 * the per-item choices that change a bouquet entry (template → container,
 * subtitle). Two lists with the same signature produce the same bouquet, so
 * a save that only touches `addedAt` or a disabled item's language is not a
 * change worth a push.
 */
export function bouquetSignature(items = []) {
  return JSON.stringify([
    name(),
    items.filter((item) => item.enabled !== false)
      .map((item) => [item.streamId, item.templateId || '', item.subtitleMode || '', item.subtitleLanguage || '']),
  ]);
}

/* ------------------------------------------------------------------ *
 * season groups
 *
 * A series stream is one episode. On the Playlist tab and in the Enigma2
 * bouquet a *season* is the unit: all episodes of "The Wire · Season 1" are
 * one line item (and one show/season block on the box). The group is derived
 * from the streams — show title (the episode code stripped) + year + season —
 * nothing extra is stored; saveItemsNow() keeps a season's episodes together
 * and in episode order so every output sees the structure.
 * ------------------------------------------------------------------ */

/** The show a series stream belongs to: the stream's own `series`, else the title without its SxxExx. */
export function showOf(stream = {}) {
  return text(stream.series || stream.upstream?.series).trim() || history.showTitle(stream.title);
}

/** `{ key, show, season }` for a series stream with a season number, null for anything else. */
export function seasonGroupOf(stream = {}) {
  if (!stream || history.kindOf(stream.kind) !== 'series') return null;
  const ep = history.episodeOf({ ...stream, season: stream.season ?? stream.upstream?.season, episode: stream.episode ?? stream.upstream?.episode });
  const season = ep?.season || Number(stream.season ?? stream.upstream?.season) || 0;
  if (!season) return null;
  const show = showOf(stream);
  const year = Number(stream.year) || '';
  return { key: `season:${history.titleKey({ title: show, kind: 'series' })}|${year}|s${season}`, show, season, episode: ep?.episode || null };
}

/**
 * The playlist order with every season's episodes contiguous — at the place
 * the season first appears — and sorted by episode number. Pure.
 * @param {object[]} items   playlist items
 * @param {Map} streamsById  stream records (an item without one keeps its place)
 */
export function groupSeasons(items = [], streamsById = new Map()) {
  const out = [];
  const groups = new Map();
  for (const item of items) {
    const stream = streamsById.get(item.streamId);
    const group = stream ? seasonGroupOf(stream) : null;
    if (!group) { out.push(item); continue; }
    if (!groups.has(group.key)) {
      const bucket = { key: group.key, members: [] };
      groups.set(group.key, bucket);
      out.push(bucket);
    }
    groups.get(group.key).members.push({ item, episode: group.episode || 0 });
  }
  const flat = [];
  for (const step of out) {
    if (!step.members) { flat.push(step); continue; }
    step.members.sort((a, b) => a.episode - b.episode || String(a.item.addedAt).localeCompare(String(b.item.addedAt)));
    for (const member of step.members) flat.push(member.item);
  }
  return flat;
}

/**
 * Tell the listeners (the automatic bouquet push) that the playlist as the
 * outputs see it has changed. `history.events` 'changed' carries the reason
 * and a count; it is emitted after the change is persisted.
 */
export function notifyChanged(reason = 'changed', extra = {}) {
  try { history.events.emit('changed', { reason, at: new Date().toISOString(), ...extra }); } catch { /* a listener's problem */ }
}

async function saveItemsNow(items = [], { streamsById = null, removalReason = 'removed' } = {}) {
  const previous = rawItems();
  const signatureBefore = bouquetSignature(previous);
  const next = [];
  const seen = new Set();
  for (const raw of items) {
    const item = normaliseItem(raw);
    if (!item || seen.has(item.streamId)) continue;
    seen.add(item.streamId);
    next.push(item);
    if (next.length >= MAX_ITEMS) break;
  }

  // A season is one line item: its episodes stay together, in episode order.
  let allStreams = streamsById instanceof Map && streamsById.size >= next.length ? streamsById : null;
  if (!allStreams) {
    try {
      allStreams = new Map((await store.listStreams()).map((stream) => [String(stream.id), stream]));
    } catch (err) {
      log.warn('playlist', 'could not read the stream library while saving the playlist — season order may be off for this save', {
        error: errorText(err),
      });
      allStreams = new Map();
    }
  }
  const grouped = groupSeasons(next, allStreams);
  next.splice(0, next.length, ...grouped);

  const previousIds = new Set(previous.map((item) => item.streamId));
  const nextIds = new Set(next.map((item) => item.streamId));
  // Only a deliberate omission is a removal. Items dropped by the MAX_ITEMS
  // safety bound stay in the library untouched: recording them as removed
  // would hide their titles from Search as well.
  const overflow = items.filter((raw) => {
    const item = normaliseItem(raw);
    return item && !nextIds.has(item.streamId);
  }).map((raw) => normaliseItem(raw).streamId);
  if (overflow.length) {
    log.warn('playlist', `the playlist hit its ${MAX_ITEMS}-item safety bound — ${overflow.length} item(s) were left out of it (their streams are untouched)`, {
      overflow: overflow.slice(0, 10),
    });
  }
  const overflowIds = new Set(overflow);
  const newlyAdded = next.filter((item) => !previousIds.has(item.streamId));
  const removedIds = (Array.isArray(getConfig().playlist?.removedStreamIds) ? getConfig().playlist.removedStreamIds : [])
    .map((id) => text(id).trim()).filter(Boolean);
  const removed = new Set(removedIds);
  for (const item of previous) {
    if (nextIds.has(item.streamId) || overflowIds.has(item.streamId)) continue;
    removed.add(item.streamId);
  }
  for (const id of nextIds) removed.delete(id); // an explicit add makes it eligible again

  const additions = [];
  for (const item of newlyAdded) {
    const supplied = streamsById instanceof Map ? streamsById.get(item.streamId) : null;
    const stream = supplied || await store.getStream(item.streamId);
    const event = additionEventForStream(item.streamId, stream);
    if (event) additions.push(event);
  }

  const priorHistory = (Array.isArray(getConfig().playlist?.additionHistory) ? getConfig().playlist.additionHistory : [])
    .map(normaliseAdditionEvent).filter(Boolean);
  const historyById = new Map(priorHistory.map((event) => [event.eventId, event]));
  for (const event of additions) historyById.set(event.eventId, event);
  const additionHistory = [...historyById.values()];

  // Titles leaving the playlist are remembered with a snapshot, whatever the
  // reason: they stay out of the search results and the Discover rails until
  // the user forgets them (see playlist/history.js).
  const removals = [];
  for (const item of previous) {
    if (nextIds.has(item.streamId) || overflowIds.has(item.streamId)) continue;
    const supplied = streamsById instanceof Map ? streamsById.get(item.streamId) : null;
    const stream = supplied || await store.getStream(item.streamId);
    const event = removalEventFor(item, { stream, additions: additionHistory, reason: stream ? removalReason : 'stream-deleted' });
    if (event) removals.push(event);
  }

  // The config is the durable fallback when Postgres is not configured. The
  // standalone DB table mirrors it when present and deliberately survives a
  // stream deletion (there is no stream_id foreign key).
  let removalHistory = history.listRemovals();
  for (const event of removals) removalHistory = history.appendCapped(removalHistory, event, history.MAX_REMOVALS);
  persistPlaylist({
    items: next,
    removedStreamIds: [...removed],
    additionHistory,
    ...(removals.length ? { removalHistory } : {}),
  }, 'the playlist order and addition history');
  if (additions.length) {
    await repo.recordPlaylistAdditions(additions);
    try { history.events.emit('added', { additions }); } catch { /* a listener's problem */ }
  }
  if (bouquetSignature(next) !== signatureBefore) {
    const reason = additions.length && removals.length ? 'changed'
      : additions.length ? 'added' : removals.length ? (removals.every((event) => event.reason === 'stream-deleted') ? 'stream-deleted' : removalReason)
        : previous.length === next.length && previous.every((item, i) => item.streamId === next[i]?.streamId) ? 'updated' : 'reordered';
    notifyChanged(reason, { count: next.length, added: additions.length, removed: removals.length });
  }
  return next;
}

/** Persist the whole list (order is the caller's order); only new ids make history events. */
export function saveItems(items = [], options = {}) {
  const snapshot = Array.isArray(items) ? items.map((item) => ({ ...item })) : [];
  const operation = saveItemsQueue.then(() => saveItemsNow(snapshot, options));
  saveItemsQueue = operation.catch(() => {});
  return operation;
}

/** Full append-only history of playlist additions, merged from config and optional Postgres. */
export async function additionHistory() {
  // Reconcile once before reading so a stream auto-added since the last playlist
  // GET is captured even if the user opens For You first.
  await sync();
  const configured = (Array.isArray(getConfig().playlist?.additionHistory) ? getConfig().playlist.additionHistory : [])
    .map(normaliseAdditionEvent).filter(Boolean);
  if (!historyBackfillComplete) {
    historyBackfillComplete = true;
    if (configured.length) await repo.recordPlaylistAdditions(configured);
  }
  const stored = await repo.listPlaylistAdditions();
  const configuredIds = new Set(configured.map((event) => event.eventId));
  const byId = new Map();
  for (const event of stored) byId.set(event.eventId, normaliseAdditionEvent(event));
  for (const event of configured) byId.set(event.eventId, event);
  const history = [...byId.values()].filter(Boolean).sort((a, b) => String(a.addedAt).localeCompare(String(b.addedAt)));
  // If Postgres contains additions that predate the current config file, copy
  // them into the config fallback once so switching back to memory mode keeps
  // the same complete history.
  if (stored.some((event) => !configuredIds.has(event.eventId))) {
    persistPlaylist({ additionHistory: history }, 'the playlist recommendation history');
  }
  return history;
}

/**
 * Read the playlist, adding streams that appeared since the last read and
 * dropping items whose stream is gone. Only writes when something changed, so a
 * GET does not rewrite the config file on every poll.
 *
 * "Gone" is a conclusion, not an assumption: a stream missing from the listing
 * is looked up by id before its item is dropped, and only a positive "no
 * record" answer removes it. Without that check a single bad or partial read
 * emptied the playlist: every item was dropped as "the stream no longer
 * exists", written into `removedStreamIds` and the removal history, and the
 * titles were then hidden from Search as already removed. (The listing itself
 * used to be a 200-row page too — see `store.listStreams`.)
 */
export async function sync({ persist = true } = {}) {
  const current = rawItems();
  let streams;
  try {
    streams = await store.listStreams();
  } catch (err) {
    // The library could not be read (Postgres unreachable, query failed).
    // That is no reason to rewrite the playlist from an answer we do not have.
    log.warn('playlist', 'the stream library could not be read — keeping the playlist as it is', {
      items: current.length, error: errorText(err),
    });
    return current;
  }
  const available = new Map(streams.map((stream) => [String(stream.id), stream]));
  const manuallyRemoved = new Set((Array.isArray(getConfig().playlist?.removedStreamIds)
    ? getConfig().playlist.removedStreamIds : []).map((id) => text(id).trim()).filter(Boolean));
  const missing = current.filter((item) => !available.has(item.streamId)).map((item) => item.streamId);
  // Confirm a missing stream by id: only a positive "no record" drops an item.
  const confirmedGone = new Set();
  if (missing.length) {
    const answers = await store.existingStreamIds(missing);
    for (const [id, exists] of answers) if (exists === false) confirmedGone.add(id);
  }
  const items = [];
  const seen = new Set();
  const dropped = [];
  for (const item of current) {
    if (confirmedGone.has(item.streamId)) { dropped.push(item.streamId); continue; }
    if (seen.has(item.streamId)) continue;
    seen.add(item.streamId);
    items.push(item);
  }
  // listStreams() is newest-first; new movies go on top, not bottom. A title
  // deliberately removed by the user remains in `available` but is not
  // silently added again on the next GET.
  const addedStreams = streams.filter((stream) => !seen.has(String(stream.id)) && !manuallyRemoved.has(String(stream.id)));
  const added = addedStreams.map((stream) => normaliseItem({ streamId: stream.id }));
  const nextItems = [...added, ...items];
  const changed = dropped.length || added.length || nextItems.length !== current.length;
  if (changed) {
    if (dropped.length) log.info('playlist', `${dropped.length} item(s) removed — the stream no longer exists`, { streamIds: dropped.slice(0, 10) });
    if (added.length) log.info('playlist', `${added.length} new stream(s) added on top of the playlist`);
    if (persist) return saveItems(nextItems, { streamsById: available });
  }
  return changed ? nextItems : items;
}

/** Resolve every item against the stream store, in playlist order. */
/**
 * The two ways a stream names its title: the TMDB id when it carries one, and
 * always the canonical title + year (history.titleKey ignores case, accents,
 * articles). An episode is its own title — the show's TMDB id is shared by
 * every episode, so season/episode are part of both keys.
 */
export function titleKeys(stream = {}) {
  const tmdbId = stream.tmdbId || stream.payload?.meta?.tmdbId || stream.meta?.tmdbId || stream.candidate?.meta?.tmdbId || null;
  const se = history.kindOf(stream.kind) === 'series' ? history.episodeOf(stream) : null;
  const episode = se ? `|s${se.season}e${se.episode}` : '';
  const kind = history.kindOf(stream.kind);
  return {
    tmdb: tmdbId ? `tmdb:${kind}:${tmdbId}${episode}` : null,
    name: `${history.titleKey({ title: stream.title, kind: stream.kind })}|${Number(stream.year) || ''}${episode}`,
  };
}

/** Two streams are the same title when their TMDB ids agree, or — without ids on both sides — title and year do. */
export function sameTitle(a = {}, b = {}) {
  const x = titleKeys(a);
  const y = titleKeys(b);
  if (x.tmdb && y.tmdb) return x.tmdb === y.tmdb;
  return x.name === y.name;
}

/** One stable key per title, for grouping (the TMDB key wins when there is one). */
export function titleIdentity(stream = {}) {
  const keys = titleKeys(stream);
  return keys.tmdb || keys.name;
}

/**
 * Playlist entries grouped by title: `[{ key, title, year, kind, entries }]`.
 * A copy without a TMDB id joins the copies that have one through the name
 * key, so "The Insider" from three sources is one group whichever of them
 * knew its id.
 */
async function titleGroups() {
  const list = await entries();
  const byName = new Map();
  const byTmdb = new Map();
  const groups = [];
  const groupOf = (entry) => {
    const keys = titleKeys(entry.stream);
    let group = (keys.tmdb && byTmdb.get(keys.tmdb)) || byName.get(keys.name) || null;
    if (!group) {
      group = { key: keys.tmdb || keys.name, title: entry.stream.title, year: entry.stream.year, kind: history.kindOf(entry.stream.kind), entries: [] };
      groups.push(group);
    }
    if (keys.tmdb) byTmdb.set(keys.tmdb, group);
    byName.set(keys.name, group);
    return group;
  };
  for (const entry of list) groupOf(entry).entries.push(entry);
  return groups;
}

/**
 * Titles that are in the playlist more than once, as groups
 * `{ key, title, year, kind, streams: [{ streamId, sourceId, enabled, addedAt, title }] }`.
 */
export async function duplicates() {
  return (await titleGroups())
    .filter((group) => group.entries.length > 1)
    .map(({ entries: members, ...group }) => ({
      ...group,
      streams: members.map((entry) => ({ streamId: entry.streamId, sourceId: entry.stream.sourceId || entry.stream.source_id || '', enabled: entry.enabled, addedAt: entry.addedAt || null, title: entry.stream.title })),
    }));
}

/**
 * The playlist items that are the same title as `subject` (what a search
 * result is about to become) — the question asked before a second copy of a
 * film is created. Empty when the title is new.
 */
export async function findDuplicates(subject = {}) {
  const hits = [];
  for (const entry of await entries()) {
    if (!sameTitle(subject, entry.stream)) continue;
    hits.push({ streamId: entry.streamId, title: entry.stream.title, year: entry.stream.year, sourceId: entry.stream.sourceId || entry.stream.source_id || '', enabled: entry.enabled, addedAt: entry.addedAt || null });
  }
  return hits;
}

export async function entries({ baseUrl = '' } = {}) {
  const items = await sync();
  const resolved = [];
  for (const item of items) {
    // A lookup that fails is not a title that is gone: skipping the row here
    // would make the whole Playlist tab look empty (and let a later save drop
    // the item) because the database blinked. Say so in the log instead.
    let stream = null;
    try {
      stream = await store.getStream(item.streamId);
    } catch (err) {
      log.warn('playlist', `could not read the stream of playlist item ${item.streamId} — leaving the item in place`, {
        error: errorText(err),
      });
      continue;
    }
    if (!stream) continue;
    const session = relay.getSession(stream.id);
    resolved.push({
      ...item,
      stream,
      urls: store.urlsFor(stream, baseUrl),
      session: session ? relay.publicSession(session) : null,
      // How far it has been played across sessions; null until the first play.
      watch: history.watchStateFor({ streamId: stream.id, title: stream.title, year: stream.year, kind: stream.kind, ...history.episodeOf(stream) }),
      // What Watcharr says about it ({ source, status, at, scope }) — for an
      // episode: that episode, else the show; null when unknown or not configured.
      external: await watcharr.externalStateFor({
        title: stream.title, year: stream.year, kind: stream.kind,
        tmdbId: stream.tmdbId || stream.payload?.meta?.tmdbId || null,
        ...history.episodeOf(stream),
      }),
    });
  }
  // The *other* playlist items that are the same title (empty for a unique
  // one): a copy with a TMDB id and one without meet through title + year.
  const byName = new Map();
  const byTmdb = new Map();
  const groupIds = [];
  for (const entry of resolved) {
    const keys = titleKeys(entry.stream);
    let index = (keys.tmdb && byTmdb.get(keys.tmdb)) ?? byName.get(keys.name);
    if (index === undefined) { index = groupIds.length; groupIds.push([]); }
    if (keys.tmdb) byTmdb.set(keys.tmdb, index);
    byName.set(keys.name, index);
    groupIds[index].push(entry.streamId);
    entry.titleGroup = index;
  }
  for (const entry of resolved) {
    entry.duplicateOf = groupIds[entry.titleGroup].filter((id) => id !== entry.streamId);
    delete entry.titleGroup;
    entry.group = seasonGroupOf(entry.stream);
  }
  return resolved;
}

/**
 * The season groups of the playlist, in playlist order:
 * `[{ key, show, season, year, streamIds, episodes, enabled }]`.
 */
export async function seasonGroups() {
  const list = await entries();
  const groups = new Map();
  for (const entry of list) {
    if (!entry.group) continue;
    if (!groups.has(entry.group.key)) {
      groups.set(entry.group.key, { key: entry.group.key, show: entry.group.show, season: entry.group.season, year: entry.stream.year || null, streamIds: [], episodes: 0, enabled: 0 });
    }
    const group = groups.get(entry.group.key);
    group.streamIds.push(entry.streamId);
    group.episodes += 1;
    if (entry.enabled) group.enabled += 1;
  }
  return [...groups.values()];
}

/** The stream ids of one season group (404 when the playlist has no such group). */
export async function seasonGroupStreamIds(key) {
  const group = (await seasonGroups()).find((candidate) => candidate.key === String(key));
  if (!group) throw Object.assign(new Error(`"${key}" is not a season in the playlist`), { status: 404 });
  return group.streamIds;
}

/**
 * One patch for several items in one save (the Playlist tab's season rows:
 * enable/disable, template, subtitle language for every episode at once).
 * `subtitleMode` goes through updateItem per stream — it changes the stream
 * profile, not only the item.
 */
export async function updateItems(streamIds = [], patch = {}) {
  const ids = new Set((Array.isArray(streamIds) ? streamIds : []).map((id) => text(id).trim()).filter(Boolean));
  const items = await sync();
  const next = items.map((item) => (!ids.has(item.streamId) ? item : {
    ...item,
    enabled: patch.enabled === undefined ? item.enabled : patch.enabled !== false,
    templateId: patch.templateId === undefined ? item.templateId : text(patch.templateId).trim(),
    subtitleLanguage: patch.subtitleLanguage === undefined ? item.subtitleLanguage : text(patch.subtitleLanguage).trim().toLowerCase(),
  }));
  await saveItems(next);
  if (patch.subtitleMode !== undefined) {
    for (const id of ids) await updateItem(id, { subtitleMode: patch.subtitleMode });
  }
  return (await sync()).filter((item) => ids.has(item.streamId));
}

/** Remove several items in one save (a whole season). */
export async function removeItems(streamIds = [], { reason = 'removed' } = {}) {
  const ids = new Set((Array.isArray(streamIds) ? streamIds : []).map((id) => text(id).trim()).filter(Boolean));
  const items = await sync();
  const next = items.filter((item) => !ids.has(item.streamId));
  await saveItems(next, { removalReason: reason });
  return { removed: items.length - next.length, items: next };
}

/** The streams the outputs are built from: enabled, in playlist order. */
export async function enabledStreams() {
  const list = await entries();
  return list.filter((entry) => entry.enabled).map((entry) => entry.stream);
}

/**
 * Add streams (idempotent; existing items keep their flags and position, new
 * ones on top). A stream whose *title* is already in the playlist through
 * another stream is reported in `duplicates` (and, with `skipDuplicates`,
 * not added but listed in `skipped`) — the UI asks before a second copy.
 */
export async function addItems(streamIds = [], { enabled = true, skipDuplicates = false } = {}) {
  const wanted = (Array.isArray(streamIds) ? streamIds : [streamIds]).map((id) => text(id).trim()).filter(Boolean);
  const items = await sync();
  const known = new Set(items.map((item) => item.streamId));
  const titles = new Map(); // title identity → the streams already carrying it
  for (const item of items) {
    const stream = await store.getStream(item.streamId);
    if (stream) {
      const key = titleIdentity(stream);
      titles.set(key, [...(titles.get(key) || []), { streamId: stream.id, title: stream.title, year: stream.year, sourceId: stream.sourceId || '' }]);
    }
  }
  const newOnes = [];
  const streamsById = new Map();
  const duplicates = [];
  const skipped = [];
  for (const streamId of wanted) {
    const stream = await store.getStream(streamId);
    if (!stream) throw Object.assign(new Error(`stream "${streamId}" not found`), { status: 404 });
    if (known.has(streamId)) continue;
    const key = titleIdentity(stream);
    const existing = titles.get(key) || [];
    if (existing.length) {
      const note = { streamId, title: stream.title, year: stream.year, existing };
      if (skipDuplicates) { skipped.push(note); continue; }
      duplicates.push(note);
    }
    newOnes.push(normaliseItem({ streamId, enabled }));
    streamsById.set(streamId, stream);
    known.add(streamId);
    titles.set(key, [...existing, { streamId: stream.id, title: stream.title, year: stream.year, sourceId: stream.sourceId || '' }]);
  }
  const added = newOnes.length;
  const nextItems = [...newOnes, ...items];
  if (added) await saveItems(nextItems, { streamsById });
  return { items: added ? nextItems : items, added, duplicates, skipped };
}

/** Remove one item (the stream itself stays in the library; the title goes into the removal history). */
export async function removeItem(streamId, { reason = 'removed' } = {}) {
  const items = await sync();
  const next = items.filter((item) => item.streamId !== String(streamId));
  await saveItems(next, { removalReason: reason });
  return { removed: items.length - next.length, items: next };
}

/** Titles that left the playlist, newest first. */
export function removalHistory() {
  return history.listRemovals().sort((a, b) => String(b.removedAt).localeCompare(String(a.removedAt)));
}

/**
 * The titles the user already has or had — the current items plus the
 * removals not yet forgotten — as a match index for hiding them from search
 * results and the Discover rails (see history.matchKnown).
 */
export async function knownTitles() {
  const items = await sync();
  const additions = (Array.isArray(getConfig().playlist?.additionHistory) ? getConfig().playlist.additionHistory : [])
    .map(normaliseAdditionEvent).filter(Boolean);
  const snapshots = [];
  for (const item of items) {
    const stream = await store.getStream(item.streamId);
    const last = additions.filter((event) => event.streamId === item.streamId).pop();
    const meta = stream?.payload?.meta || stream?.meta || {};
    const title = stream?.title || stream?.name || last?.title;
    if (!title) continue;
    snapshots.push({
      streamId: item.streamId, title, year: stream?.year ?? last?.year, kind: stream?.kind || last?.kind,
      tmdbId: stream?.tmdbId || meta.tmdbId || last?.tmdbId || null,
      imdbId: stream?.imdbId || meta.imdbId || last?.imdbId || null,
      ...history.episodeOf({ ...(stream || {}), title }),
    });
  }
  return history.buildKnownIndex({ items: snapshots, removals: history.listRemovals(), external: watcharr.seenTitles() });
}

/** How far a playlist title has been played, from the relay's play records. */
export function watchState(entry = {}) {
  return history.watchStateFor(entry);
}

/**
 * Per-item flags: enabled, template, subtitle language, subtitle mode. Sent as
 * a patch so the UI can flip one switch without resending the whole list.
 *
 * See SUBTITLE_MODES for what the mode does. Changing it restarts a running
 * session (the ffmpeg command changes) and, for `push`, copies the .srt to the
 * receiver right away so the operator gets an answer instead of a silent
 * "nothing happened".
 */
export async function updateItem(streamId, patch = {}) {
  const items = await sync();
  const index = items.findIndex((item) => item.streamId === String(streamId));
  if (index < 0) throw Object.assign(new Error(`"${streamId}" is not in the playlist`), { status: 404 });
  const current = items[index];
  const next = {
    ...current,
    enabled: patch.enabled === undefined ? current.enabled : patch.enabled !== false,
    templateId: patch.templateId === undefined ? current.templateId : text(patch.templateId).trim(),
    subtitleLanguage: patch.subtitleLanguage === undefined ? current.subtitleLanguage : text(patch.subtitleLanguage).trim().toLowerCase(),
  };
  items[index] = next;
  await saveItems(items);

  if (patch.subtitleMode !== undefined) {
    const mode = text(patch.subtitleMode).trim().toLowerCase();
    if (!SUBTITLE_MODES.includes(mode)) {
      throw Object.assign(new Error(`subtitle mode must be one of: ${SUBTITLE_MODES.join(', ')}`), { status: 422 });
    }
    const stream = await store.getStream(streamId);
    if (!stream) throw Object.assign(new Error('stream not found'), { status: 404 });

    // Persist the choice on the item *before* the side effects, so a failed
    // push (FTP down, no mount) still leaves the operator's intent recorded.
    next.subtitleMode = mode;
    items[index] = next;
    await saveItems(items);

    if (MUX_SUBTITLE_MODES.includes(mode)) {
      const before = text(stream.profile?.subtitles, 'none');
      if (before !== mode) {
        const profile = { ...(stream.profile || {}), subtitles: mode };
        await persistStream(stream, normaliseProfile(profile, stream.upstream?.probe || null));
        relay.stopSession(stream.id, 'subtitle mode changed');
        log.info('playlist', `subtitle mode of "${stream.title}" set to ${mode}`, { stream: stream.id, from: before });
      }
    } else {
      // push: nothing is muxed, so the profile must not ask for a track either.
      if (text(stream.profile?.subtitles, 'none') !== 'none') {
        const profile = { ...(stream.profile || {}), subtitles: 'none' };
        await persistStream(stream, normaliseProfile(profile, stream.upstream?.probe || null));
        relay.stopSession(stream.id, 'subtitle mode changed');
      }
      const pushed = await pushSubtitle(stream);
      if (!pushed.ok) {
        throw Object.assign(new Error(`could not copy the subtitle to the receiver: ${pushed.error}`), { status: 502 });
      }
      log.info('playlist', `subtitle of "${stream.title}" copied to the receiver ${pushed.path}`, { stream: stream.id, via: pushed.via });
      next.pushed = pushed;
    }
  }
  return next;
}

/**
 * Copy an item's attached .srt onto the receiver (FTP upload, or a copy into a
 * mounted receiver share). No transcoding, no muxing — this is the cheapest way
 * to get Dutch subtitles onto a Duo2 and the only one that costs the NAS
 * literally nothing.
 */
export async function pushSubtitle(stream) {
  const file = stream?.profile?.subtitlePath;
  if (!file || !fs.existsSync(file)) return { ok: false, error: 'no subtitle is attached to this item yet' };
  const language = text(stream.profile?.subtitleLanguage, '') || 'sub';
  const name = `${store.slugify(`${stream.title}${stream.year ? `-${stream.year}` : ''}`)}.${String(language).slice(0, 3)}.srt`;
  const dir = getConfig().subtitles.receiverDir || '/media/hdd/movie';
  try {
    const result = uploadSubtitleToReceiver(file, name, dir);
    return result.ok === false ? result : { ...result, name, dir };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}

/** Reorder the playlist; ids that are not in the list are ignored, missing ones keep their place at the end. */
export async function reorder(streamIds = []) {
  const items = await sync();
  const byId = new Map(items.map((item) => [item.streamId, item]));
  const next = [];
  for (const id of (Array.isArray(streamIds) ? streamIds : []).map((value) => text(value).trim())) {
    const item = byId.get(id);
    if (!item) continue;
    next.push(item);
    byId.delete(id);
  }
  for (const item of items) if (byId.has(item.streamId)) next.push(item);
  return saveItems(next);
}

/* ------------------------------------------------------------------ *
 * per-item actions
 * ------------------------------------------------------------------ */

/** Re-save a stream record (the store upserts on id). */
async function persistStream(stream, profile) {
  const saved = await store.createStream({
    ...stream,
    candidate: store.candidateFromStream(stream),
    profile,
    title: stream.title,
    year: stream.year,
    kind: stream.kind,
  });
  return saved;
}

/**
 * Point a stream at one of the saved FFmpeg templates (or back at the guided
 * profile builder with an empty id). The template's command is copied into the
 * profile so the relay runs exactly what the Transcode tab shows, and the
 * `ffmpegTemplateId` keeps the link for later comparisons.
 */
export async function assignTemplate(streamId, templateId, { outputType = '' } = {}) {
  const stream = await store.getStream(streamId);
  if (!stream) throw Object.assign(new Error('stream not found'), { status: 404 });
  const id = text(templateId).trim();
  const profile = { ...(stream.profile || {}) };
  if (!id) {
    delete profile.ffmpegTemplate;
    delete profile.ffmpegTemplateId;
    delete profile.ffmpegTemplateName;
  } else {
    const template = (getConfig().transcode.ffmpegTemplates || []).find((item) => item?.id === id);
    if (!template) throw Object.assign(new Error(`FFmpeg template "${id}" was not found`), { status: 404 });
    if (outputType) {
      profile.outputTemplates = { ...(profile.outputTemplates || {}), [outputType]: id };
    } else {
      profile.ffmpegTemplate = template.command;
      profile.ffmpegTemplateId = template.id;
      profile.ffmpegTemplateName = template.name || '';
      profile.container = template.container || profile.container;
    }
  }
  await persistStream(stream, normaliseProfile(profile, stream.upstream?.probe || null));
  relay.stopSession(stream.id, 'FFmpeg template changed from the playlist');
  await updateItem(streamId, { templateId: outputType ? text(stream.profile?.ffmpegTemplateId).trim() : id });
  log.info('playlist', `template ${id ? `"${id}"` : '(guided builder)'} assigned to "${stream.title}"`, {
    stream: stream.id, outputType: outputType || 'stream',
  });
  return store.getStream(streamId);
}

/**
 * Attach a subtitle to a playlist item. Accepts either a subtitle *search
 * result* (downloaded through the provider) or raw SRT text (the "assign a file"
 * button — the browser reads the file and posts its contents, so no multipart
 * upload path is needed).
 */
/** The provenance record kept with an attached subtitle (the hit minus its bulk). */
export function subtitleSourceOf(result, fetched, { offsetMs = 0 } = {}) {
  const keep = ['providerId', 'id', 'fileId', 'url', 'page', 'title', 'release', 'filename', 'year', 'language', 'format',
    'downloads', 'rating', 'votes', 'uploader', 'uploaderRank', 'uploadedAt', 'encoding', 'sizeBytes', 'fps',
    'videoDurationMs', 'lastTimestampMs', 'cds', 'hearingImpaired', 'foreignPartsOnly', 'machineTranslated',
    'aiTranslated', 'trusted', 'bad', 'featured', 'hd', 'hashMatch', 'matchedBy', 'episodeMatch', 'imdb', 'comments', 'score'];
  const source = {};
  for (const key of keep) if (result && result[key] !== undefined && result[key] !== null && result[key] !== '') source[key] = result[key];
  if (!source.providerId) source.providerId = fetched?.provider || 'file';
  if (!source.release) source.release = fetched?.release || null;
  if (Array.isArray(result?.notes) && result.notes.length) source.notes = result.notes.slice(0, 6);
  source.language = fetched?.language || source.language || null;
  source.cues = fetched?.cues ?? null;
  source.attachedAt = new Date().toISOString();
  if (Number(offsetMs)) source.offsetMs = Number(offsetMs);
  if (fetched?.check) source.check = { verdict: fetched.check.verdict, reasons: fetched.check.reasons || [], lastMs: fetched.check.lastMs ?? null, hiShare: fetched.check.hiShare ?? null };
  if (fetched?.adjustment) source.adjustment = fetched.adjustment;
  return source;
}

export async function attachSubtitle(streamId, { result = null, srt = null, language = '', offsetMs = 0 } = {}) {
  const stream = await store.getStream(streamId);
  if (!stream) throw Object.assign(new Error('stream not found'), { status: 404 });
  let fetched;
  if (srt && String(srt).trim()) {
    const body = String(srt);
    if (!/-->/.test(body)) throw Object.assign(new Error('that file does not look like a subtitle (no "-->" cue found)'), { status: 422 });
    fetched = {
      srt: body,
      cues: (body.match(/-->/g) || []).length,
      language: text(language || 'nl').toLowerCase().slice(0, 8) || 'nl',
      provider: 'file',
      release: 'uploaded file',
    };
  } else if (result?.providerId) {
    // Measured against this item's video (ffprobe length / frame rate): a
    // certain frame-rate drift is corrected, anything doubtful is reported.
    fetched = await subs.fetchSubtitle(result, {
      offsetMs: Number(offsetMs) || 0,
      video: await subs.videoFactsFor(stream, { hash: false }),
    });
  } else {
    throw Object.assign(new Error('a subtitle result or an .srt file is required'), { status: 422 });
  }

  const stored = subs.storeSubtitle(fetched.srt, {
    slug: store.slugify(`${stream.title}-${stream.year || ''}`),
    language: fetched.language,
  });
  const profile = {
    ...(stream.profile || {}),
    subtitlePath: stored,
    subtitleLanguage: fetched.language === 'nl' ? 'nld' : fetched.language === 'en' ? 'eng' : fetched.language,
    subtitles: stream.profile?.subtitles && stream.profile.subtitles !== 'none' ? stream.profile.subtitles : 'soft',
    // Where the file came from and how it measured — the search list marks
    // this hit as "attached" and the header shows it, search after search.
    subtitleSource: subtitleSourceOf(result, fetched, { offsetMs }),
  };
  await persistStream(stream, normaliseProfile(profile, stream.upstream?.probe || null));
  const item = await updateItem(streamId, { subtitleLanguage: fetched.language });
  relay.stopSession(stream.id, 'subtitle changed');
  log.info('playlist', `subtitle ${fetched.language} attached to "${stream.title}"`, {
    stream: stream.id, cues: fetched.cues, provider: fetched.provider,
  });
  // An item already set to "copy the .srt to the box" gets the new file right
  // away — otherwise the receiver would keep the previous language/version while
  // the UI happily reports the new one.
  let pushed = null;
  if (item.subtitleMode === 'push') {
    const fresh = await store.getStream(streamId);
    const result = await pushSubtitle(fresh);
    if (result.ok) {
      pushed = result;
      log.info('playlist', `new subtitle for "${stream.title}" copied to the receiver`, { stream: stream.id, path: result.path });
    } else {
      log.warn('playlist', `could not copy the new subtitle of "${stream.title}" to the receiver`, { stream: stream.id, error: result.error });
      pushed = result;
    }
  }
  return { ...fetched, stored, pushed, stream: await store.getStream(streamId) };
}

/** Detach the stored subtitle from a playlist item. */
export async function detachSubtitle(streamId) {
  const stream = await store.getStream(streamId);
  if (!stream) throw Object.assign(new Error('stream not found'), { status: 404 });
  const profile = { ...(stream.profile || {}) };
  delete profile.subtitlePath;
  delete profile.subtitleLanguage;
  delete profile.subtitleSource;
  await persistStream(stream, profile);
  relay.stopSession(stream.id, 'subtitle removed');
  log.info('playlist', `subtitle removed from "${stream.title}"`, { stream: stream.id });
  return store.getStream(streamId);
}

/* ------------------------------------------------------------------ *
 * outputs: m3u / bouquet / xtream
 * ------------------------------------------------------------------ */

/**
 * The extension the VLC/IPTV output slot really produces for a stream: `mkv`
 * when a template bound to the `vlcTs` slot writes Matroska, `ts` otherwise.
 *
 * One decision, shared by the complete playlist and the Xtream catalogue —
 * both hand a client a URL, and clients (IPTV apps most of all) pick their
 * demuxer from the extension *before* they follow a redirect or read the
 * Content-Type. `relay.outputContainerFor()` asks the template, which is the
 * only place the answer is genuinely known.
 */
export function vlcExtensionFor(stream) {
  return relay.outputContainerFor(stream, 'vlcTs', { container: 'mpegts' }) === 'matroska' ? 'mkv' : 'ts';
}

/**
 * The relay URL a zapping client should play. Same bytes as the VLC `.ts`/`.mkv`
 * link, with `.playlist.` or `.xtream.` before the extension so the relay stops
 * the session when this client changes title (see store.zapPlaybackUrl).
 */
export function zapRelayUrl(stream, baseUrl, kind = 'playlist') {
  const urls = store.urlsFor(stream, baseUrl);
  const plain = vlcExtensionFor(stream) === 'mkv' ? urls.mkv : urls.ts;
  return store.zapPlaybackUrl(plain, kind);
}

/**
 * The .m3u / .m3u8 output of the playlist. `hls` picks the `.m3u8` (HLS) relay
 * URL for streams whose profile actually produces HLS segments; every other
 * stream gets its .ts URL, which is what VLC, Kodi and IPTV apps play.
 *
 * A file movie also gets a second, "(seekable)" entry on its direct link. The
 * .ts relay output is a live stream and VLC cannot seek in it; the direct link
 * is the file itself (or the relay serving it with Range), so VLC can seek.
 * `count` is the number of entries, which is what the receiver sees.
 *
 * The link is chosen from the container the relay will really write, not from
 * the `.ts` habit: a Matroska template bound to the VLC output makes the `.ts`
 * URL deliver Matroska, and players that trust the extension (IPTV apps, and
 * VLC itself when it sniffs) then mis-detect it. The relay labels such a
 * response correctly, so an old `.ts` link keeps working — a new playlist
 * simply publishes the `.mkv` one. `vlcExtensionFor()` is where that decision
 * is made; the Xtream catalogue asks the same question.
 *
 * The published relay link is a zap URL (`.playlist.ts`, or `.xtream.ts` when
 * `zapKind` is `'xtream'`). Zapping to another title stops the session, so
 * coming back starts at the beginning; a pause that keeps the connection
 * continues. The seekable direct entry is not a relay session and is unchanged.
 * HLS entries stay on the plain `.m3u8` link: that session has no resume memory.
 */
export async function playlistText(baseUrl, { name: playlistName = null, hls = false, zapKind = 'playlist' } = {}) {
  const streams = await enabledStreams();
  const items = [];
  for (const stream of streams) {
    const urls = store.urlsFor(stream, baseUrl);
    // HLS only when the stream itself is an HLS stream: the /s/<slug>.m3u8
    // route redirects on exactly this condition, so the playlist must agree
    // with it or the entry would point at a URL that bounces.
    const useHls = hls && stream.profile?.container === 'hls';
    const subtitle = stream.profile?.subtitlePath || '';
    const title = `${stream.title}${stream.year ? ` (${stream.year})` : ''}`;
    const common = {
      logo: stream.poster,
      quality: store.resolutionFor(stream) || stream.upstream?.quality,
      group: playlistName || name(),
      subtitle: subtitle || undefined,
      // The audio channels the probe found (e.g. "AC-3 5.1 (NL)"): they ride
      // the EXTINF title after the resolution, so an IPTV app or VLC shows
      // what the title actually carries.
      audio: store.audioLabelFor(stream) || undefined,
    };
    items.push({ ...common, title, url: useHls ? urls.hls : zapRelayUrl(stream, baseUrl, zapKind) });
    if (urls.direct && streamKind(stream.upstream?.url) === 'file') {
      items.push({ ...common, title: `${title} (seekable)`, url: urls.direct });
    }
  }
  return { text: exporter.buildM3U(items, { name: playlistName || name() }), count: items.length };
}

/** `{ kind, series, season, episode }` of a bouquet entry — the show/season/episode structure the box shows. */
export function bouquetSeriesFields(stream) {
  const group = seasonGroupOf(stream);
  if (!group) return { kind: stream.kind || 'movie', series: null, season: null, episode: null };
  return { kind: 'series', series: group.show, season: group.season, episode: group.episode };
}

/**
 * The two Enigma2 bouquets of the enabled items, in playlist order: **movies
 * go to the movie bouquet** (`enigma2.bouquetName`, `vu-movie`) and **series
 * episodes to the series bouquet** (`enigma2.seriesBouquetName`,
 * `vu-series`). The two never share a bouquet file, so on the box the
 * operator reads a clean "vu-movie (TV)" folder and a "vu-series (TV)"
 * folder instead of one mixed list.
 */
export async function bouquets(baseUrl, { serviceType = null } = {}) {
  const streams = await enabledStreams();
  const type = serviceType || getConfig().enigma2.serviceType || 4097;
  const layout = getConfig().enigma2.seriesLayout;
  const entryOf = (stream) => {
    // The audio channels the probe found, shown in the entry's description
    // and carried through to the service label by buildBouquet (see the
    // `audio` field there).
    const audio = store.audioLabelFor(stream);
    return {
      title: stream.title,
      year: stream.year,
      url: store.urlsFor(stream, baseUrl).forBox,
      description: `${stream.title}${stream.year ? ` (${stream.year})` : ''}${audio ? ` — ${audio}` : ''}`,
      audio: audio || undefined,
      subtitle: stream.profile?.subtitlePath ? (stream.profile.subtitleLanguage || '').slice(0, 3) : null,
      ...bouquetSeriesFields(stream),
    };
  };
  const isSeries = (stream) => history.kindOf(stream.kind) === 'series';
  const movieEntries = streams.filter((stream) => !isSeries(stream)).map(entryOf);
  const seriesEntries = streams.filter(isSeries).map(entryOf);
  const movie = enigma2.buildBouquet({
    name: getConfig().enigma2.bouquetName || name(), serviceType: type, entries: movieEntries, layout,
  });
  const series = enigma2.buildBouquet({
    name: getConfig().enigma2.seriesBouquetName || `${name()}-series`, serviceType: type, entries: seriesEntries, layout,
  });
  return {
    movie,
    series,
    count: streams.length,
    movieCount: movie.entries,
    seriesCount: series.entries,
    warnings: bouquetContainerWarnings(streams, type),
  };
}

/**
 * The movie bouquet alone — the shape the outputs route and older callers
 * used. Series episodes are not part of it (they live in the series
 * bouquet, see bouquets()).
 */
export async function bouquet(baseUrl, { serviceType = null } = {}) {
  const { movie, count, warnings } = await bouquets(baseUrl, { serviceType });
  return { ...movie, count, warnings };
}

/**
 * Which of these entries the box's player may not be able to open.
 *
 * Every entry points at the same `.ts.enigma2` slot, so this is one question
 * asked per item: what container does that slot really write (the template
 * bound to it decides, see relay.outputContainerFor), and can the player the
 * service type selects demux it? GStreamer (4097 / 5001) cannot take Matroska
 * through a `.ts` reference — the TV shows a black screen and the box leaves
 * the movie again, which the relay logs as "receiver left". exteplayer3 (5002)
 * demuxes it itself.
 *
 * One sentence for the whole bouquet, naming a few titles, because a push
 * answers once and a warning per item would be unreadable in a toast.
 */
function bouquetContainerWarnings(streams, serviceType) {
  const advice = enigma2.matroskaOnBoxAdvice({ container: 'matroska', serviceType });
  if (!advice) return [];
  const affected = (streams || []).filter((stream) => relay.outputContainerFor(stream, 'enigma2') === 'matroska');
  if (!affected.length) return [];
  const names = affected.slice(0, 3).map((stream) => `“${stream.title}”`).join(', ');
  const more = affected.length > 3 ? ` and ${affected.length - 3} more` : '';
  log.warn('playlist', `the bouquet hands ${affected.length} Matroska item(s) to a player that cannot demux them`,
    { items: affected.length, serviceType, titles: affected.map((stream) => stream.title).join(', ') });
  return [`${affected.length} bouquet item${affected.length === 1 ? '' : 's'} (${names}${more}) would deliver Matroska on a .ts service reference. ${advice}`];
}

/** Short summary used by the Stream tab's header and by the log page. */
export async function summary() {
  const items = await entries();
  return {
    total: items.length,
    enabled: items.filter((item) => item.enabled).length,
    withTemplate: items.filter((item) => item.stream.profile?.ffmpegTemplate).length,
    withSubtitle: items.filter((item) => item.stream.profile?.subtitlePath).length,
  };
}

export default {
  name, token, tokenMatches, saveItems, sync, entries, enabledStreams, addItems, removeItem, additionHistory, duplicates, findDuplicates, titleIdentity, titleKeys, sameTitle,
  removalHistory, knownTitles, watchState, updateItem, reorder, assignTemplate, attachSubtitle, detachSubtitle, pushSubtitle, playlistText, zapRelayUrl, bouquet, bouquets, summary,
  configWritableNow,
};
