/**
 * Publishing the playlist to the Enigma2 receiver: the bouquet (enabled items,
 * in order) followed by the EPG plots — one code path for the **push** button
 * on the Playlist tab and for the automatic push after a playlist change
 * (see ./autopush.js).
 *
 * The whole bouquet + EPG publication is serialised: a second push must not
 * replace the bouquet while the first is still waiting for metadata and then
 * receive the first push's stale EPG mapping.
 */
import { getConfig } from '../core/config.js';
import { errorText, log } from '../core/log.js';
import * as store from '../streams/store.js';
import * as enigma2 from '../enigma2/index.js';
import { pushPlaylistEpg } from '../enigma2/epg.js';
import { enrichEpgPlots } from '../enigma2/epg-metadata.js';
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

/** The bouquet entries of the enabled playlist items, with the relay URL the box uses. */
export async function bouquetEntries(baseUrl) {
  return (await playlist.enabledStreams()).map((stream) => ({
    title: stream.title,
    year: stream.year,
    url: store.urlsFor(stream, baseUrl).forBox,
    description: `${stream.title}${stream.year ? ` (${stream.year})` : ''}`,
    // The stored metadata plot first (the one the details view showed), then
    // the scraper's description; `streamId` lets a push-time lookup store its find.
    plot: storedPlot(stream),
    streamId: stream.id,
    kind: stream.kind || 'movie',
    imdbId: stream.payload?.meta?.imdbId || null,
    tmdbId: stream.payload?.meta?.tmdbId || null,
    subtitle: stream.profile?.subtitlePath ? (stream.profile.subtitleLanguage || '').slice(0, 3) : null,
    season: stream.upstream?.season || null,
    series: stream.title,
  }));
}

/**
 * Push the playlist bouquet (and its EPG) to the receiver.
 *
 * @param {string} baseUrl  the LAN base URL the bouquet links point at
 * @param {object} options  `dryRun` builds and validates without touching the
 *   box; `serviceType` overrides the configured player; `reason` is for the log
 * @param {object} deps     `pushBouquet` is injectable for tests
 * @returns {{ built, warnings, result, epg }} — `result.ok` says whether the
 *   bouquet is on the box; `epg` is the EPG outcome (null on dry runs/failures)
 */
export async function publishPlaylist(baseUrl, { dryRun = false, serviceType = null, reason = 'manual' } = {}, { pushBouquet = enigma2.pushBouquet } = {}) {
  const outcome = await serialPlaylistPush(async () => {
    const built = await playlist.bouquet(baseUrl, { serviceType: Number(serviceType) || null });
    const warnings = built.warnings || [];
    const entries = await bouquetEntries(baseUrl);
    const result = await pushBouquet(entries, { name: playlist.name(), dryRun });
    let epg = null;
    if (result.ok && !dryRun) {
      if (!result.reloadOk) {
        epg = { state: 'error', message: 'Bouquet uploaded but reload failed; EPG import not requested. Restore OpenWebif and push again.' };
      } else {
        try {
          // Plots come stored on the stream records (add time + backfill);
          // the bounded lookup is only a last resort for entries without one.
          const enriched = await enrichEpgPlots(entries);
          epg = pushPlaylistEpg(enriched, result.bouquet, getConfig().enigma2);
          const missing = enriched.filter((entry) => !String(entry.plot || '').trim()).length;
          epg.plots = { total: enriched.length, missing };
          if (missing && providersConfigured()) {
            epg.message += ` ${missing} of ${enriched.length} plots are still missing; they are being looked up in the background — push again later to publish them.`;
            backfillStoredPlots({ reason: 'bouquet-push' }).catch(() => {});
          } else if (missing) {
            epg.message += ` ${missing} of ${enriched.length} entries have no plot (no TMDB/OMDB key in Settings → Metadata).`;
          }
        } catch (err) {
          epg = { state: 'error', message: `Bouquet pushed, but EPG setup failed: ${errorText(err)}` };
          log.warn('playlist', 'playlist EPG update failed', { error: errorText(err) });
        }
      }
    }
    return { built, warnings, result, epg };
  });
  const { built, result } = outcome;
  log.info('playlist', `bouquet ${result.ok ? 'pushed' : 'push failed'} from the playlist`, {
    reason, entries: built.count, dryRun, via: result.transport?.via || result.transport || null,
    serviceType: built.serviceType, player: built.player, ...(result.ok ? {} : { error: result.error }),
  });
  // Prove (and if needed repair) enabled links without holding the push open.
  if (result.ok && !dryRun) kickPlaylistPrewarm({ reason: 'bouquet-push' });
  return outcome;
}
