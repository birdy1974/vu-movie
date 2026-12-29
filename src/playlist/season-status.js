/**
 * vu-movie — the season status line the bouquet and the EPG show for a
 * series entry.
 *
 * On the box a season is a folder of episodes; what the operator sees in
 * the EPG for those episodes (and in the bouquet's description) is one
 * status line per season:
 *
 *   Season 1 · complete · 10 episodes · 2 seasons · series continues
 *
 * Built from two sources:
 *
 *  - what *we* know: the episodes the Playlist has for the season, how many
 *    of them are watched, and how many seasons the series has here;
 *  - what **TVDB** says (when a TVDB API key is configured): the complete
 *    episode count per season, the total season count, and whether the
 *    series is still continuing or has ended — the "continues / ended"
 *    fact only TVDB can answer.
 *
 * Without a TVDB key the line degrades to what the Playlist knows
 * ("N episodes · M seasons") and leaves out the continues/ended part; a
 * TVDB lookup failure never breaks a bouquet push (the text simply omits
 * what could not be confirmed).
 */

import { getConfig } from '../core/config.js';
import { log } from '../core/log.js';
import * as tvdb from '../metadata/tvdb.js';

/** The show a season status is about, as a stable cache key. */
export function showKey({ title = '', tmdbId = null, year = null } = {}) {
  return `${tmdbId ? `tmdb:${tmdbId}` : ''}|${String(title || '').trim().toLowerCase()}|${year || ''}`;
}

/** `{ season, episode }` of a bouquet entry (the fields the picker stores). */
function episodeOf(entry = {}) {
  const season = Number(entry.season);
  const episode = Number(entry.episode);
  if (season > 0 && episode > 0) return { season, episode };
  return null;
}

/**
 * The one-line status of one season.
 *
 * @param {object} o
 * @param {number} o.season            the season number
 * @param {number|null} o.episodeTotal  complete episode count (TVDB; null when unknown)
 * @param {number} o.episodeWatched     how many episodes are watched (seen here or removed as watched)
 * @param {number|null} o.seasonTotal   total number of seasons of the series (TVDB; null when unknown)
 * @param {string} [o.continues]        'series continues' / 'series ended' / ''
 * @returns {string} the status line
 */
export function seasonStatusLine({ season, episodeTotal = null, episodeWatched = 0, seasonTotal = null, continues = '' } = {}) {
  const parts = [`Season ${String(season || 0).padStart(2, '0')}`];
  if (episodeTotal != null && episodeTotal > 0) {
    const complete = episodeWatched >= episodeTotal;
    if (complete) {
      parts.push('complete', `${episodeTotal} episodes`);
    } else {
      parts.push(`${episodeWatched}/${episodeTotal} watched`);
    }
  } else if (episodeWatched > 0) {
    parts.push(`${episodeWatched} watched`);
  } else {
    parts.push('in the playlist');
  }
  if (seasonTotal != null && seasonTotal > 0) parts.push(`${seasonTotal} season${seasonTotal === 1 ? '' : 's'}`);
  if (continues) parts.push(continues);
  return parts.join(' · ');
}

/**
 * Enrich the bouquet/EPG entries of a series with their season status.
 *
 * @param {object[]} entries  bouquet entries (`series`, `season`, `episode`,
 *   `title`, `year`, `tmdbId`, `streamId` — the shape publish.js builds)
 * @param {object} [options]
 *   `watchStateFor(streamId)` — the entry's watch summary (or null); injectable
 *   `removals`               — removal history events (watched removals count); injectable
 *   `tvdbState(...)`         — TVDB series state; injectable for tests
 *   `timeoutMs`              — per-show TVDB budget
 *
 * The status is written to `entry.seriesStatus` (the EPG title) and appended
 * to `entry.description` (the bouquet's #DESCRIPTION). Pure in what it
 * computes; the only I/O is the bounded TVDB lookup.
 */
export async function enrichSeriesEpgStatus(entries = [], {
  watchStateFor = () => null,
  removals = [],
  tvdbState = tvdb.seriesState,
  timeoutMs = 15_000,
} = {}) {
  const list = (Array.isArray(entries) ? entries : []).filter(Boolean);
  // Group by show; the show's status is one TVDB question, shared by all its
  // season entries.
  const byShow = new Map();
  for (const entry of list) {
    const show = String(entry.series || '').trim();
    if (!show) continue;
    const ep = episodeOf(entry);
    if (!ep) continue;
    let bucket = byShow.get(show);
    if (!bucket) {
      bucket = { show, entries: [], tmdbId: entry.tmdbId || null, year: entry.year || null };
      byShow.set(show, bucket);
    }
    bucket.entries.push({ entry, ep });
  }

  const result = list.map((entry) => ({ ...entry }));
  const byIndex = new Map(list.map((entry, index) => [entry, index]));
  const jobs = [];
  for (const bucket of byShow.values()) {
    const job = (async () => {
      const signal = AbortSignal.timeout(timeoutMs);
      let state = null;
      try {
        state = await tvdbState({
          tmdbId: bucket.tmdbId, title: bucket.show, year: bucket.year, signal,
        });
      } catch (err) {
        if (err?.name !== 'TimeoutError') log.debug('series', `TVDB status lookup failed for "${bucket.show}"`, { error: String(err?.message || err) });
      }
      const continues = tvdb.continuesLabel(state);
      // What the season's episodes look like here: the ones in the bouquet
      // plus the removals of this show that were watched.
      for (const { entry, ep } of bucket.entries) {
        const seasonEntries = bucket.entries.filter((item) => item.ep.season === ep.season);
        const seenHere = seasonEntries.filter((item) => {
          const watch = watchStateFor(item.entry.streamId || item.entry.stream);
          return Boolean(watch && watch.seen);
        }).length;
        const watchedRemovals = removals.filter((removal) =>
          String(removal.title || '').toLowerCase().includes(bucket.show.toLowerCase())
          && Number(removal.season) === ep.season
          && removal.reason === 'watched'
        ).length;
        const episodeWatched = seenHere + watchedRemovals;
        const seasonInfo = state?.found
          ? state.seasons.find((s) => Number(s.season) === ep.season)
          : null;
        const line = seasonStatusLine({
          season: ep.season,
          episodeTotal: seasonInfo ? Number(seasonInfo.episodeCount) : null,
          episodeWatched,
          seasonTotal: state?.found ? state.seasonCount : null,
          continues,
        });
        const index = byIndex.get(entry);
        if (index === undefined) continue;
        result[index].seriesStatus = line;
        result[index].description = [result[index].description, line].filter(Boolean).join(' — ');
      }
    })();
    jobs.push(job);
  }
  await Promise.all(jobs);
  return result;
}

/** Whether the season-status line is worth computing (a TVDB key helps, but the line is shown without one too). */
export function seasonStatusEnabled() {
  return true;
}

export default { showKey, seasonStatusLine, enrichSeriesEpgStatus, seasonStatusEnabled };
