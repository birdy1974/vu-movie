/**
 * vu-movie — season progression: what happens when a season is fully watched.
 *
 * A season in the Playlist is a set of episodes; the *watched* removal
 * (autoremove.js) takes each episode out as it is seen. This module watches
 * the moment the whole season is gone and decides what follows:
 *
 *   - **there is a next season** → it is loaded into the Playlist
 *     automatically, in the same quality as the series' other episodes
 *     (series-scheduler.loadSeasonForSeries — the same routine the schedule
 *     uses). The Enigma2 bouquet follows through the normal automatic push.
 *   - **there is no next season** → TVDB is asked whether the series still
 *     continues or has ended. When TVDB says it **ended**, a message is sent
 *     to the Enigma2 box so the operator knows on the TV that this was the
 *     last season and nothing more will be added
 *     (enigma2/message.js + the receiver helper's MessageBox).
 *
 * "A season is complete" means: every episode the season source lists (or,
 * without a source, every episode we know of) has been watched — seen
 * (play head ≥ the watched share) in the Playlist, removed as "watched",
 * or played to the end in the play history.
 *
 * Triggered by a watched removal, and re-checked by the series schedule, so
 * a completion that happened while the schedule was off is still handled.
 */

import { getConfig } from '../core/config.js';
import { log, errorText } from '../core/log.js';
import * as history from './history.js';
import * as tvdb from '../metadata/tvdb.js';
import * as seriesScheduler from './series-scheduler.js';
import { sendReceiverMessage } from '../enigma2/message.js';

/** Test hook: inject the discovery + TVDB pieces. */
const deps = { getSeriesSeasons: null };

const state = {
  /** `show|season` keys already handled, so a repeated event does not redo the work. */
  handled: new Set(),
  last: null,
  counters: { completed: 0, nextSeasons: 0, endedMessages: 0, skipped: 0 },
};

export function _configure({ getSeriesSeasons = null } = {}) {
  deps.getSeriesSeasons = getSeriesSeasons;
}

async function discoverSeasons({ show, year, tmdbId, subjectId }) {
  const getSeasons = deps.getSeriesSeasons || (await import('../scrapers/series.js')).getSeriesSeasons;
  return getSeasons({
    subjectId: subjectId || null, title: show, year: year || null, tmdbId: tmdbId || null,
    signal: AbortSignal.timeout(45_000),
  });
}

/**
 * Is one episode of `show` watched?
 *   in the Playlist and seen → yes
 *   removed with reason "watched" → yes
 *   played to the watched share (play history) → yes
 */
function episodeWatched({ show, season, episode, playlistEntries = [], removals = [] }) {
  const key = `${season}:${episode}`;
  const entry = playlistEntries.find((item) => {
    const group = item.group;
    return group && group.show === show && group.season === season && Number(group.episode) === episode;
  });
  if (entry?.watch?.seen) return true;
  if (removals.some((removal) =>
    String(removal.title || '').toLowerCase().includes(String(show).toLowerCase())
    && Number(removal.season) === season && Number(removal.episode) === episode
    && removal.reason === 'watched')) return true;
  // The play history: an episode played past the watched share counts even
  // when the item was removed by hand before the auto-removal ran.
  const watch = history.watchStateFor({
    streamId: entry?.streamId || '', title: `${show} S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`,
    kind: 'series', season, episode,
  });
  return Boolean(watch?.seen);
}

/**
 * Handle one completed season: load the next season, or message the box when
 * the series is over. Idempotent per show+season.
 *
 * @returns {Promise<{complete: boolean, action: string, detail?: object}>}
 */
export async function checkSeasonComplete({ show, season, year = null, tmdbId = null, subjectId = null, reason = 'watched-removal' } = {}) {
  if (!show || !Number(season)) return { complete: false, action: 'skipped' };
  const key = `${show}|${season}`;
  if (state.handled.has(key)) return { complete: false, action: 'already-handled' };
  const entries = await import('./index.js').then((mod) => mod.entries());
  const playlistEntries = entries.filter((entry) => {
    const group = entry.group;
    return group && group.show === show;
  });
  const removals = history.listRemovals();

  // The season's roster: the source (MovieBox → TMDB) when it answers,
  // otherwise every episode we know of for this show+season.
  let seasonEntry = null;
  let seasons = [];
  try {
    const outcome = await discoverSeasons({ show, year, tmdbId, subjectId });
    seasons = outcome.seasons || [];
    seasonEntry = seasons.find((entry) => Number(entry.season) === Number(season)) || null;
  } catch (err) {
    log.debug('playlist', `season progression: no season source for "${show}" S${String(season).padStart(2, '0')}`, { error: errorText(err) });
  }

  const episodesOf = seasonEntry?.episodes || [];
  const episodeNumbers = episodesOf.map((entry) => Number(entry.episode)).filter((e) => e > 0);
  const watched = episodeNumbers.filter((episode) =>
    episodeWatched({ show, season, episode, playlistEntries, removals }));
  const seasonEpisodesInPlaylist = playlistEntries
    .filter((entry) => entry.group?.season === Number(season)).length;

  const complete = episodeNumbers.length
    ? watched.length >= episodeNumbers.length
    : seasonEpisodesInPlaylist === 0
      && removals.some((removal) =>
        String(removal.title || '').toLowerCase().includes(String(show).toLowerCase())
        && Number(removal.season) === Number(season) && removal.reason === 'watched');

  if (!complete) {
    state.counters.skipped += 1;
    return { complete: false, action: 'incomplete', watched: watched.length, episodes: episodeNumbers.length };
  }

  state.handled.add(key);
  state.counters.completed += 1;
  const nextSeason = Number(season) + 1;
  const nextExists = seasons.some((entry) => Number(entry.season) === nextSeason);
  if (!nextExists) {
    // TVDB decides whether the series is really over.
    let status = null;
    try {
      status = await tvdb.seriesState({
        tmdbId: tmdbId || null, title: show, year,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      if (err?.name !== 'TimeoutError') log.debug('playlist', `TVDB status failed for "${show}"`, { error: errorText(err) });
    }
    if (status?.found && status.ended === true) {
      const text = `The last season of “${show}” was watched and the series has ended. Nothing more will be added to the playlist.`;
      const sent = await sendReceiverMessage({ title: 'vu-movie', text });
      state.counters.endedMessages += sent.ok ? 1 : 0;
      state.last = { at: new Date().toISOString(), show, season, action: 'ended-message', sent };
      log.info('playlist', `season progression: "${show}" S${String(season).padStart(2, '0')} complete and the series ended — message sent to the receiver`, { reason, sent: sent.ok });
      return { complete: true, action: 'ended-message', detail: sent };
    }
    if (status?.found && status.ended === false) {
      // Still running, no next season aired yet: wait, do not message.
      state.last = { at: new Date().toISOString(), show, season, action: 'waiting-for-next-season' };
      log.info('playlist', `season progression: "${show}" S${String(season).padStart(2, '0')} complete, the series continues — waiting for the next season`, { reason });
      return { complete: true, action: 'waiting-for-next-season' };
    }
    state.last = { at: new Date().toISOString(), show, season, action: 'no-next-season-unknown' };
    log.info('playlist', `season progression: "${show}" S${String(season).padStart(2, '0')} complete, no next season and TVDB is not configured/did not answer`, { reason });
    return { complete: true, action: 'no-next-season-unknown' };
  }

  // A next season exists: load it in the series' own quality.
  const loaded = await seriesScheduler.loadSeasonForSeries({
    show, season: nextSeason,
    episodes: seasons.find((entry) => Number(entry.season) === nextSeason)?.episodes || null,
    meta: { year, tmdbId, subjectId, sourceId: playlistEntries.find((entry) => entry.group?.season === Number(season))?.stream?.sourceId || '' },
    reason: `next-season:${reason}`,
  });
  state.counters.nextSeasons += loaded.added > 0 ? 1 : 0;
  state.last = { at: new Date().toISOString(), show, season, action: 'next-season-loaded', nextSeason, loaded };
  log.info('playlist', `season progression: "${show}" S${String(season).padStart(2, '0')} complete — loaded season ${nextSeason} (${loaded.added} episode(s))`, { reason, ...loaded });
  return { complete: true, action: 'next-season-loaded', detail: loaded };
}

/**
 * Re-check every series of the Playlist for completed seasons (the schedule
 * pass). A completion that happened while this was off is handled here; the
 * in-flight/handled guards keep it from repeating.
 */
export async function checkSeasonCompletions({ reason = 'series-schedule' } = {}) {
  const entries = await import('./index.js').then((mod) => mod.entries());
  const byShow = new Map();
  for (const entry of entries) {
    const stream = entry.stream;
    if (!stream || history.kindOf(stream.kind) !== 'series') continue;
    const group = entry.group;
    const show = group ? group.show : null;
    if (!show) continue;
    if (!byShow.has(show)) {
      byShow.set(show, { show, seasons: new Set(), year: stream.year || null, tmdbId: stream.tmdbId || null });
    }
    const bucket = byShow.get(show);
    if (group?.season) bucket.seasons.add(group.season);
    if (!bucket.year && stream.year) bucket.year = stream.year;
    const tmdbId = stream.tmdbId || stream.tmdb_id || stream.payload?.meta?.tmdbId || null;
    if (!bucket.tmdbId && tmdbId) bucket.tmdbId = tmdbId;
  }
  const results = [];
  for (const bucket of byShow.values()) {
    for (const season of bucket.seasons) {
      try {
        const outcome = await checkSeasonComplete({
          show: bucket.show, season, year: bucket.year, tmdbId: bucket.tmdbId, reason,
        });
        if (outcome.complete) results.push({ show: bucket.show, season, ...outcome });
      } catch (err) {
        log.warn('playlist', `season progression failed for "${bucket.show}" S${String(season).padStart(2, '0')}`, { error: errorText(err), reason });
      }
    }
  }
  return { checked: byShow.size, results };
}

export function status() {
  return { ...state.counters, last: state.last, handled: [...state.handled] };
}

/** Test hook: forget what was handled. */
export function _reset() {
  state.handled.clear();
  state.last = null;
  state.counters = { completed: 0, nextSeasons: 0, endedMessages: 0, skipped: 0 };
}

export default { checkSeasonComplete, checkSeasonCompletions, status, _reset, _configure };
