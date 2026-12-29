/**
 * vu-movie — the series schedule: new seasons and episodes, added by themselves.
 *
 * A series in the Playlist is a handful of resolved episodes. TV shows keep
 * producing: a new season airs, an existing season adds episodes. This
 * module (Settings → Playlist → *Series schedule*, `PLAYLIST_SERIES_SCHEDULE`)
 * periodically asks, for every series in the Playlist, what the show
 * actually has (the same auto chain the picker uses — MovieBox season-info →
 * TMDB season list) and adds whatever is missing:
 *
 *   - **the same quality as the other episodes of the series** — the
 *     episodes already in the Playlist are measured (their upstream height),
 *     and a resolved candidate of that quality is preferred; the picker's
 *     fallback (Full HD first) applies when the series has nothing to
 *     measure or the quality is not available;
 *   - the new episodes join the Playlist like any other add, so every output
 *     follows: the M3U, the web player, the Xtream catalogue and the
 *     Enigma2 bouquet (with Auto push).
 *
 * Episodes the user deliberately removed stay out (the removal history is
 * consulted); episodes already watched are not re-added.
 *
 * A run is bounded — a handful of new episodes per show per run, two
 * resolves at a time — so a long-dormant show with a hundred missing
 * episodes cannot flood the NAS with a hundred simultaneous provider
 * lookups.
 */

import { getConfig } from '../core/config.js';
import { log, errorText } from '../core/log.js';
import * as store from '../streams/store.js';
import * as registry from '../scrapers/registry.js';
import * as series from '../scrapers/series.js';
import * as history from './history.js';
import * as playlist from './index.js';

const DEFAULT_INTERVAL_MINUTES = 360;
const MIN_INTERVAL_MINUTES = 15;
const MAX_INTERVAL_MINUTES = 10_080;
const STARTUP_DELAY_MS = 30_000;
/** How many new episodes one show may add per run (a season airs at most a handful at once). */
const MAX_NEW_EPISODES_PER_SHOW = 20;
/** How many episodes are resolved at the same time. */
const RESOLVE_CONCURRENCY = 2;

const state = {
  started: false,
  timer: null,
  running: false,
  nextRunAt: null,
  lastStartedAt: null,
  lastFinishedAt: null,
  lastSummary: null,
  lastError: null,
  counters: { runs: 0, added: 0, failed: 0, skipped: 0 },
};

/** Test hook: replace the pieces a run needs. */
let deps = {
  resolveTarget: registry.resolveTarget,
  probeCandidates: registry.probeCandidates,
  getSeriesSeasons: series.getSeriesSeasons,
  createStream: store.createStream,
  addItems: playlist.addItems,
};

export function _configure(overrides = {}) {
  deps = { ...deps, ...overrides };
}

export function settings() {
  const config = getConfig().playlist || {};
  const raw = Number(config.seriesScheduleIntervalMinutes);
  return {
    enabled: config.seriesScheduleEnabled === true,
    intervalMinutes: Math.max(MIN_INTERVAL_MINUTES, Math.min(MAX_INTERVAL_MINUTES,
      Math.round(Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_INTERVAL_MINUTES))),
  };
}

function cancelTimer() {
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  state.nextRunAt = null;
}

function queueNext(delayMs) {
  cancelTimer();
  if (!state.started) return;
  const next = settings();
  if (!next.enabled) return;
  state.nextRunAt = new Date(Date.now() + delayMs).toISOString();
  state.timer = setTimeout(async () => {
    state.timer = null;
    state.nextRunAt = null;
    try { await runSeriesSchedule({ reason: 'scheduled' }); }
    catch (error) {
      state.lastError = errorText(error);
      log.warn('playlist', 'scheduled series check failed', { error: state.lastError });
    } finally {
      const again = settings();
      if (state.started && again.enabled) queueNext(again.intervalMinutes * 60_000);
    }
  }, Math.max(0, delayMs));
  state.timer.unref?.();
}

export function start() {
  state.started = true;
  queueNext(STARTUP_DELAY_MS);
  const next = settings();
  log.info('playlist', next.enabled
    ? `series schedule on: new seasons/episodes of the Playlist's series are checked every ${next.intervalMinutes} minutes`
    : 'series schedule is disabled; new seasons/episodes are not added automatically',
  { enabled: next.enabled, intervalMinutes: next.intervalMinutes });
  return next.enabled;
}

export function stop() {
  state.started = false;
  cancelTimer();
}

/** Apply a Settings change without a restart: re-arm the timer. */
export function reconfigure() {
  if (!state.started) return getStatus();
  queueNext(STARTUP_DELAY_MS);
  return getStatus();
}

/* ------------------------------------------------------------------ *
 * the run
 * ------------------------------------------------------------------ */

/**
 * The quality the series' existing episodes are in: the most common upstream
 * height (1080 for "1080p"), from what each stream resolved to. Null when the
 * series has nothing measurable yet.
 */
export function seriesQualityPreference(streams = []) {
  const heights = new Map();
  for (const stream of streams || []) {
    const height = Number(stream?.upstream?.height)
      || Number(series.qualityHeight(stream?.upstream?.quality || ''))
      || Number(series.qualityHeight(stream?.profile?.resolution || '')) || 0;
    if (!height) continue;
    heights.set(height, (heights.get(height) || 0) + 1);
  }
  if (!heights.size) return null;
  let best = null;
  for (const [height, count] of [...heights.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])) {
    if (!best || count > best.count) best = { height, count };
  }
  return best ? best.height : null;
}

/**
 * Pick the candidate to add an episode in: the series' own quality first,
 * then the picker's rule (Full HD, else the highest below, never a jump to
 * 4K unless nothing else exists). Playable candidates win.
 */
export function pickSeriesCandidate(candidates = [], preferredHeight = null) {
  const list = (candidates || []).filter(Boolean);
  if (!list.length) return null;
  const heightOf = (candidate) => Number(candidate?.height) || series.qualityHeight(candidate?.quality || '');
  const rank = (candidate) => {
    const height = heightOf(candidate);
    if (preferredHeight && height === preferredHeight) return [0, 0];
    if (preferredHeight && height && height < preferredHeight) return [1, preferredHeight - height];
    if (height === 1080) return [2, 0];
    if (height && height < 1080) return [3, 1080 - height];
    if (height && height > 1080) return [4, height - 1080];
    return [5, 0];
  };
  const pick = (pool) => [...pool].sort((a, b) => {
    const [ta, da] = rank(a);
    const [tb, db] = rank(b);
    return ta - tb || da - db;
  })[0] || null;
  return pick(list.filter((c) => c.ok !== false)) || pick(list);
}

/** The show a series stream belongs to (same as the playlist's grouping). */
function showOfStream(stream = {}) {
  return String(stream.series || stream.upstream?.series || playlist.showOf(stream)).trim();
}

/** The TMDB id of a stream (it lives in the candidate meta). */
function tmdbOf(stream = {}) {
  return stream.tmdbId || stream.tmdb_id || stream.payload?.meta?.tmdbId || stream.payload?.tmdbId || null;
}

/** One playable stream for an episode, resolved through the series' own provider. */
async function resolveEpisode({ show, season, episode, year, sourceId, preferredHeight, signal }) {
  const title = `${show} S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
  const resolved = await deps.resolveTarget({
    url: null, sourceId: sourceId || null, title, year: year || null,
    kind: 'series', season, episode, useBrowser: true, signal,
  });
  const candidates = resolved.candidates || [];
  const probed = candidates.length
    ? await deps.probeCandidates(candidates, { concurrency: 2, signal })
    : candidates;
  const candidate = pickSeriesCandidate(probed, preferredHeight);
  if (!candidate?.url) return { ok: false, error: resolved.error || 'no playable stream found for the episode' };
  const stream = await deps.createStream({
    title, year: year || null, kind: 'series',
    sourceId: candidate.sourceId || sourceId || '',
    candidate, season, episode,
  });
  return { ok: true, stream };
}

/**
 * Load one whole season of a show into the Playlist — the routine the
 * schedule and the season-progression both use. Episodes are resolved in
 * order, in the series' own quality (see seriesQualityPreference), and added
 * through the normal playlist add so every output follows.
 *
 * @param {object} o
 * @param {string} o.show        the show title
 * @param {number} o.season      the season to load
 * @param {object[]} [o.episodes]  `[{ episode }]` — the season's episodes;
 *   when omitted they are discovered (MovieBox → TMDB) like the picker does.
 * @param {object} [o.meta]      `{ year, tmdbId, subjectId, sourceId }` of the show
 * @param {string} [o.reason]     for the log
 * @returns {{ added: number, failed: number, skipped: number, episodes: number }}
 */
export async function loadSeasonForSeries({ show, season, episodes = null, meta = {}, reason = 'series-schedule' } = {}) {
  const number = Number(season);
  if (!show || !number) return { added: 0, failed: 0, skipped: 0, episodes: 0 };
  const existing = (await playlist.entries()).filter((entry) => {
    const group = entry.group;
    return group && group.show === show && group.season === number;
  }).map((entry) => entry.stream);
  // The season's own episodes: given, or discovered.
  let discovered = episodes;
  if (!discovered) {
    try {
      const outcome = await deps.getSeriesSeasons({
        subjectId: meta.subjectId || null, title: show, year: meta.year || null,
        tmdbId: meta.tmdbId || null, signal: AbortSignal.timeout(30_000),
      });
      discovered = (outcome.seasons || []).find((entry) => Number(entry.season) === number)?.episodes || [];
    } catch (err) {
      log.warn('playlist', `could not discover the episodes of ${show} S${String(number).padStart(2, '0')}`, { error: errorText(err) });
      discovered = [];
    }
  }
  const episodeNumbers = (discovered || [])
    .map((entry) => Number(entry.episode))
    .filter((episode) => episode > 0)
    .sort((a, b) => a - b);
  if (!episodeNumbers.length) return { added: 0, failed: 0, skipped: 0, episodes: 0 };

  const preferredHeight = seriesQualityPreference(existing);
  const sourceId = existing[0]?.sourceId || meta.sourceId || '';
  const removals = playlist.removalHistory();
  // The episodes of the season the Playlist already has, by `season:episode`.
  const knownIds = new Set(existing
    .map((stream) => history.episodeOf(stream))
    .filter((ep) => ep && Number(ep.season) === number)
    .map((ep) => `${number}:${Number(ep.episode)}`));

  let added = 0;
  let failed = 0;
  let skipped = 0;
  let next = 0;
  const workers = Array.from({ length: Math.min(RESOLVE_CONCURRENCY, episodeNumbers.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= episodeNumbers.length) return;
      const episode = episodeNumbers[index];
      if (knownIds.has(`${number}:${episode}`)) continue;
      const alreadyRemoved = removals.some((removal) =>
        String(removal.title || '').toLowerCase().includes(String(show).toLowerCase())
        && Number(removal.season) === number && Number(removal.episode) === episode);
      if (alreadyRemoved) { skipped += 1; continue; }
      try {
        const outcome = await resolveEpisode({
          show, season: number, episode, year: meta.year || null, sourceId,
          preferredHeight, signal: AbortSignal.timeout(120_000),
        });
        if (!outcome.ok) {
          failed += 1;
          log.warn('playlist', `series schedule: no stream for ${show} S${String(number).padStart(2, '0')}E${String(episode).padStart(2, '0')}`, { error: outcome.error, reason });
          continue;
        }
        const addedNow = await deps.addItems([outcome.stream.id], { skipDuplicates: true });
        // `addItems` syncs first, and the sync auto-adds a freshly created
        // stream — so the episode is in the playlist even when `added` is 0.
        const inPlaylist = (addedNow.items || []).some((item) => String(item.streamId) === String(outcome.stream.id));
        if (inPlaylist) {
          added += 1;
          knownIds.add(`${number}:${episode}`);
          log.info('playlist', `series schedule: added ${show} S${String(number).padStart(2, '0')}E${String(episode).padStart(2, '0')} (${reason})`);
        } else {
          skipped += 1;
        }
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        failed += 1;
        log.warn('playlist', `series schedule: could not resolve ${show} S${String(number).padStart(2, '0')}E${String(episode).padStart(2, '0')}`, { error: errorText(err), reason });
      }
    }
  });
  await Promise.all(workers);
  return { added, failed, skipped, episodes: episodeNumbers.length };
}

/**
 * One pass over every series in the Playlist: discover what the show has,
 * add the missing episodes.
 *
 * @returns {{ shows: number, added: number, failed: number, skipped: number, newEpisodes: number }}
 */
export async function runSeriesSchedule({ reason = 'scheduled' } = {}) {
  if (state.running) return { skipped: true, reason: 'a series schedule run is already in progress', ...state.lastSummary };
  state.running = true;
  state.lastStartedAt = new Date().toISOString();
  state.lastError = null;
  const startedAt = Date.now();
  try {
    const entries = await playlist.entries();
    // Group the series of the Playlist by show.
    const byShow = new Map();
    for (const entry of entries) {
      const stream = entry.stream;
      if (!stream || history.kindOf(stream.kind) !== 'series') continue;
      const group = entry.group;
      const show = group ? group.show : showOfStream(stream);
      if (!show) continue;
      if (!byShow.has(show)) {
        byShow.set(show, { show, streams: [], year: stream.year || null, tmdbId: stream.tmdbId || null });
      }
      const bucket = byShow.get(show);
      bucket.streams.push(stream);
      if (!bucket.year && stream.year) bucket.year = stream.year;
      const tmdbId = tmdbOf(stream);
      if (!bucket.tmdbId && tmdbId) bucket.tmdbId = tmdbId;
    }

    const summary = { shows: byShow.size, added: 0, failed: 0, skipped: 0, newEpisodes: 0 };
    for (const bucket of byShow.values()) {
      try {
        const outcome = await deps.getSeriesSeasons({
          subjectId: bucket.streams[0]?.movieboxSubjectId || null,
          title: bucket.show, year: bucket.year, tmdbId: bucket.tmdbId,
          signal: AbortSignal.timeout(60_000),
        });
        const seasons = outcome.seasons || [];
        if (!seasons.length) {
          summary.skipped += 1;
          continue;
        }
        // Which episodes the Playlist already has (by show + season + episode).
        const have = new Set(bucket.streams
          .filter((stream) => Number(stream.season))
          .map((stream) => `${Number(stream.season)}:${Number(stream.episode)}`));
        const removals = playlist.removalHistory();
        const removalsByShow = removals.filter((removal) =>
          String(removal.title || '').toLowerCase().includes(bucket.show.toLowerCase()));
        const missing = [];
        for (const seasonEntry of seasons) {
          const season = Number(seasonEntry.season);
          if (!season) continue;
          for (const ep of seasonEntry.episodes || []) {
            const episode = Number(ep.episode);
            if (!episode || have.has(`${season}:${episode}`)) continue;
            if (removalsByShow.some((removal) => Number(removal.season) === season && Number(removal.episode) === episode)) continue;
            missing.push({ season, episode });
            if (missing.length >= MAX_NEW_EPISODES_PER_SHOW) break;
          }
          if (missing.length >= MAX_NEW_EPISODES_PER_SHOW) break;
        }
        if (!missing.length) { summary.skipped += 1; continue; }
        // Group the missing episodes per season and load them one season at a
        // time (the season is the unit the picker uses as well).
        const bySeason = new Map();
        for (const item of missing) {
          if (!bySeason.has(item.season)) bySeason.set(item.season, []);
          bySeason.get(item.season).push({ episode: item.episode });
        }
        for (const [season, episodes] of [...bySeason.entries()].sort((a, b) => a[0] - b[0])) {
          const outcome2 = await loadSeasonForSeries({
            show: bucket.show, season, episodes,
            meta: { year: bucket.year, tmdbId: bucket.tmdbId, sourceId: bucket.streams[0]?.sourceId || '' },
            reason,
          });
          summary.added += outcome2.added;
          summary.failed += outcome2.failed;
          summary.skipped += outcome2.skipped;
        }
        summary.newEpisodes += missing.length;
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        state.lastError = errorText(err);
        log.warn('playlist', `series schedule: the check of "${bucket.show}" failed`, { error: errorText(err), reason });
        summary.failed += 1;
      }
    }

    // Backstop for season completions: a season that finished being watched
    // while this schedule was off (or whose last episodes were removed by
    // hand) is still handled — next season loaded, or the ended-series
    // message sent. Guarded per show+season, so a normal run does nothing.
    try {
      const completions = await import('./season-progress.js').then((mod) => mod.checkSeasonCompletions({ reason }));
      summary.completions = completions.results.length;
      if (completions.results.length) {
        log.info('playlist', `series schedule: ${completions.results.length} season(s) completed`, {
          reason,
          details: completions.results.map((item) => `${item.show} S${String(item.season).padStart(2, '0')} → ${item.action}`).join(', '),
        });
      }
    } catch (err) {
      log.warn('playlist', 'series schedule: the season-completion backstop failed', { error: errorText(err), reason });
    }

    state.lastSummary = { ...summary, ms: Date.now() - startedAt };
    state.lastFinishedAt = new Date().toISOString();
    state.counters.runs += 1;
    state.counters.added += summary.added;
    state.counters.failed += summary.failed;
    log.info('playlist', `series schedule: ${summary.shows} series checked, ${summary.added} episode(s) added`, {
      ...summary, reason,
    });
    return { skipped: false, ...state.lastSummary };
  } catch (error) {
    state.lastError = errorText(error);
    state.lastFinishedAt = new Date().toISOString();
    throw error;
  } finally {
    state.running = false;
  }
}

export function getStatus() {
  const next = settings();
  return {
    enabled: next.enabled,
    intervalMinutes: next.intervalMinutes,
    running: state.running,
    nextRunAt: state.nextRunAt,
    lastStartedAt: state.lastStartedAt,
    lastFinishedAt: state.lastFinishedAt,
    lastSummary: state.lastSummary,
    lastError: state.lastError,
    counters: { ...state.counters },
  };
}

export default {
  settings, start, stop, reconfigure, runSeriesSchedule, loadSeasonForSeries,
  seriesQualityPreference, pickSeriesCandidate, getStatus, _configure,
};
