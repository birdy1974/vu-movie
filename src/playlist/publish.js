/**
 * Publishing the playlist to the Enigma2 receiver: the bouquets (movies in
 * the movie bouquet, series in the series bouquet) followed by the EPG
 * plots — one code path for the **push** button on the Playlist tab and for
 * the automatic push after a playlist change (see ./autopush.js).
 *
 * The whole bouquet + EPG publication is serialised: a second push must not
 * replace the bouquets while the first is still waiting for metadata and
 * then receive the first push's stale EPG mapping.
 */

import { getConfig } from '../core/config.js';
import { errorText, log } from '../core/log.js';
import * as store from '../streams/store.js';
import * as enigma2 from '../enigma2/index.js';
import { pushPlaylistEpg } from '../enigma2/epg.js';
import { enrichEpgPlots } from '../enigma2/epg-metadata.js';
import { enrichSeriesEpgStatus } from './season-status.js';
import { storedPlot, backfillStoredPlots, providersConfigured } from '../metadata/plots.js';
import * as playlist from './index.js';
import { kickPlaylistPrewarm } from './maintenance.js';

let playlistPushQueue = Promise.resolve();

/** Run `operation` after every earlier push has settled; its result/rejection is the caller's. */
export function serialPlaylistPush(operation) {
  const current = playlistPushQueue.then(operation);
  playlistPushQueue = current.catch(() => {});
  return current;
}

/** Whether an entry is a series episode (the series bouquet carries those). */
function isSeriesEntry(entry) {
  return Boolean(entry.series || entry.season);
}

/** The bouquet entries of the enabled playlist items, with the relay URL the box uses. */
export async function bouquetEntries(baseUrl) {
  const entries = (await playlist.enabledStreams()).map((stream) => ({
    title: stream.title,
    year: stream.year,
    url: store.urlsFor(stream, baseUrl).forBox,
    description: `${stream.title}${stream.year ? ` (${stream.year})` : ''}`,
    // The stored metadata plot first (the one the details view showed), then
    // the scraper's description; `streamId` lets a push-time lookup store its find.
    plot: storedPlot(stream),
    streamId: stream.id,
    imdbId: stream.payload?.meta?.imdbId || null,
    tmdbId: stream.payload?.meta?.tmdbId || null,
    subtitle: stream.profile?.subtitlePath ? (stream.profile.subtitleLanguage || '').slice(0, 3) : null,
    ...playlist.bouquetSeriesFields(stream),
  }));
  // The season status line (Season 1 · complete · 10 episodes · 2 seasons ·
  // series continues) rides on the series entries: the EPG title and the
  // bouquet description both carry it. Bounded and cached; without a TVDB
  // key the line still shows what the Playlist knows.
  try {
    return await enrichSeriesEpgStatus(entries, {
      watchStateFor: (streamId) => playlist.watchState({ streamId }),
      removals: playlist.removalHistory(),
    });
  } catch (err) {
    log.warn('playlist', 'series season status could not be enriched — the bouquet keeps the plain description', { error: errorText(err) });
    return entries;
  }
}

/**
 * Push the playlist bouquets (and their EPG) to the receiver.
 *
 * Two bouquets go out: the enabled **movies** into the movie bouquet and the
 * **series episodes** into the series bouquet (Settings → Enigma2; both are
 * registered in bouquets.tv). The series bouquet is skipped when there is
 * nothing series-shaped in the playlist.
 *
 * @param {string} baseUrl  the LAN base URL the bouquet links point at
 * @param {object} options  `dryRun` builds and validates without touching the
 *   box; `serviceType` overrides the configured player; `reason` is for the log
 * @param {object} deps     `pushBouquet` is injectable for tests
 * @returns {{ built, warnings, result, epg }} — `result.ok` says whether the
 *   bouquets are on the box; `epg` is the EPG outcome (null on dry runs/failures)
 */
export async function publishPlaylist(baseUrl, { dryRun = false, serviceType = null, reason = 'manual' } = {}, { pushBouquet = enigma2.pushBouquet, transportForEpg = undefined } = {}) {
  const outcome = await serialPlaylistPush(async () => {
    const built = await playlist.bouquets(baseUrl, { serviceType: Number(serviceType) || null });
    const warnings = built.warnings || [];
    const entries = await bouquetEntries(baseUrl);
    // Plots come stored on the stream records (add time + backfill); the
    // bounded lookup is only a last resort for entries without one. It runs
    // BEFORE the bouquet push, on the very objects the push then writes:
    // enriching copies after the push (the old order) fetched plots into
    // objects nobody read, so every plot-less entry published
    // "No plot available" until some later push happened to find it stored.
    // A dry run builds only — it must not mutate stream records either.
    const publishEntries = dryRun ? entries : await enrichEpgPlots(entries);
    const movieEntries = publishEntries.filter((entry) => !isSeriesEntry(entry));
    const seriesEntries = publishEntries.filter(isSeriesEntry);

    const pushOne = async (label, bouquet, list) => {
      if (!list.length) return { ok: true, skipped: true, label };
      const result = await pushBouquet(list, { name: bouquet.name, dryRun });
      return { ...result, label };
    };
    const movieResult = await pushOne('movie', built.movie, movieEntries);
    const seriesResult = await pushOne('series', built.series, seriesEntries);

    const result = {
      ok: movieResult.ok === true && seriesResult.ok !== false,
      movie: movieResult,
      series: seriesResult,
      // Compatibility with the single-bouquet push: one flag for the reload.
      reloadOk: movieResult.reloadOk === true && (seriesResult.skipped || seriesResult.reloadOk !== false),
      error: movieResult.ok === true ? (seriesResult.ok === false ? seriesResult.error : null) : movieResult.error,
    };
    if (!movieEntries.length && !seriesEntries.length) {
      result.ok = false;
      result.error = 'nothing to push — no streams selected';
    }

    let epg = null;
    if (result.ok && !dryRun) {
      // No servicelistreload gate: the receiver helper validates the bouquet
      // *files on disk* and EPGImport maps by service identity, neither of
      // which needs the reload — the box catches up on its next reload or
      // restart. Gating on reloadOk left boxes whose reload endpoints differ
      // with bouquets but never any EPG (and no obvious error).
      try {
        // The pushed bouquets carry the enriched entries (with their season
        // status): the EPG title is paired with the service entries the
        // bouquet actually recorded, so the status rides the EPG too.
        const epgBouquets = [
          movieResult.bouquet,
          ...(seriesResult.bouquet ? [seriesResult.bouquet] : []),
        ].filter((bouquet) => bouquet && bouquet.text);
        epg = pushPlaylistEpg(publishEntries, epgBouquets, getConfig().enigma2, transportForEpg ? { transportFor: transportForEpg } : {});
        const missing = publishEntries.filter((entry) => !String(entry.plot || '').trim()).length;
        epg.plots = { total: publishEntries.length, missing };
        if (missing && providersConfigured()) {
          epg.message += ` ${missing} of ${publishEntries.length} plots are still missing; they are being looked up in the background — push again later to publish them.`;
          backfillStoredPlots({ reason: 'bouquet-push' }).catch(() => {});
        } else if (missing) {
          epg.message += ` ${missing} of ${publishEntries.length} entries have no plot (no TMDB/OMDB key in Settings → Metadata).`;
        }
      } catch (err) {
        epg = { state: 'error', message: `Bouquet pushed, but EPG setup failed: ${errorText(err)}` };
        log.warn('playlist', 'playlist EPG update failed', { error: errorText(err) });
      }
    }
    return { built, warnings, result, epg };
  });
  const { built, result } = outcome;
  log.info('playlist', `bouquet ${result.ok ? 'pushed' : 'push failed'} from the playlist`, {
    reason, entries: built.count, movies: built.movieCount, series: built.seriesCount, dryRun,
    via: result.movie?.transport?.via || result.movie?.transport || null,
    serviceType: built.movie.serviceType, player: built.movie.player,
    ...(result.ok ? {} : { error: result.error }),
  });
  // Prove (and if needed repair) enabled links without holding the push open.
  if (result.ok && !dryRun) kickPlaylistPrewarm({ reason: 'bouquet-push' });
  return outcome;
}
