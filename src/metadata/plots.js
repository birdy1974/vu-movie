/**
 * vu-movie — stored plots for the playlist EPG.
 *
 * The meta details view fetches TMDB/OMDB live and used to throw the plot
 * away, and the bouquet push then repeated every lookup under one shared
 * ten-second deadline. On a long playlist that deadline ran out after a
 * handful of titles and every later movie got "No plot available" — until the
 * next push, whose cache hits let it get a little further.
 *
 * A plot is now resolved once per stream and stored on the record
 * (`payload.meta.plot`, no schema change):
 *   1. when a title is added to the playlist (POST /api/streams) — reusing the
 *      exact plot the details view showed if the user opened the title first,
 *      because the details endpoints write into the same cache;
 *   2. by a background backfill for streams that still lack one (at startup
 *      and after every push), without any push deadline;
 *   3. the push itself keeps only a short bounded lookup as a last resort and
 *      also stores whatever it finds, so no lookup is ever repeated.
 *
 * Matching: unattended lookups (add time, backfill, push) accept only a
 * TMDB/OMDB result whose title and year match the stream, exactly as the EPG
 * code did before. A plot the user has actually seen in the details view is
 * taken as-is — that view shows the first provider hit — so the EPG never
 * disagrees with what the UI showed for the same title.
 */
import crypto from 'node:crypto';
import { repo } from '../core/db.js';
import { getConfig } from '../core/config.js';
import { log, errorText } from '../core/log.js';
import * as tmdb from './tmdb.js';
import * as omdb from './omdb.js';
import { showTitle, kindOf, episodeOf } from '../playlist/history.js';

const PLOT_TTL_SECONDS = 30 * 86400;
const MISS_TTL_SECONDS = 86400;

function language() {
  return getConfig().metadata?.language || 'en-US';
}

function hash(parts) {
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** The normalised lookup query of a stream record or bouquet entry. */
export function plotQuery(source = {}) {
  const meta = source.payload?.meta || {};
  const kind = kindOf(source.kind || source.type);
  const title = String(source.title || '').trim();
  // Season/episode numbers normally sit on the record (or in its upstream), but
  // an episode can also exist only as a title ("Trinity S01E02") — an older
  // record, or a stream added before the picker stored the fields. Parse them
  // from the title rather than treating the whole title as a show name: that
  // asked TMDB/OMDB for "Trinity S01E02", matched nothing and published "No
  // plot available.". Without both numbers, fall back to the show-level lookup.
  const fromTitle = kind === 'series' ? episodeOf({ title }) : null;
  const season = Number(source.season ?? source.upstream?.season) || fromTitle?.season || 0;
  const episode = Number(source.episode ?? source.upstream?.episode) || fromTitle?.episode || 0;
  const isEpisode = kind === 'series' && season > 0 && episode > 0;
  return {
    title: isEpisode ? showQueryTitle(title) : title,
    year: Number(source.year) || null,
    kind,
    imdbId: source.imdbId || meta.imdbId || null,
    tmdbId: source.tmdbId || meta.tmdbId || null,
    season: isEpisode ? season : null,
    episode: isEpisode ? episode : null,
  };
}

/**
 * The show name as a provider wants it: the title without an episode code
 * ("Show S01E02") and without the trailing "(2025)" year many sources append
 * to the show name — TMDB/OMDB match on the bare name, so a title that keeps
 * the year never matches ("No plot available" for every episode of a series
 * whose name carries its year). The record's own `year` still travels to the
 * provider as the ± tolerance in matchesTitle.
 */
export function showQueryTitle(title) {
  const base = showTitle(title).replace(/\s*\((?:19|20)\d{2}\)\s*$/, '').trim();
  return base || showTitle(title);
}

/**
 * Cache keys, most specific first. Provider ids identify a title regardless
 * of how a scraper spelled it; the title key is what the details view and the
 * add path share when no id is known. The language is part of every key so a
 * changed Settings → Metadata language does not serve old-language plots.
 * Episodes get their own namespace: episode 1's overview must never overwrite
 * episode 2's or the show's overview in the shared cache.
 *
 * v3: series lookups no longer require the exact first-air year and strip a
 * "(2025)" suffix from the show name, so a "no match" cached under v2 may
 * name a plot the fixed lookup finds. The version bump lets those titles be
 * asked again instead of being served a day-old miss.
 */
export function plotCacheKeys(query) {
  const q = plotQuery(query);
  const keys = [];
  const suffix = q.season && q.episode ? `:ep${q.season}x${q.episode}` : '';
  if (q.tmdbId) keys.push(`plot:v3:tmdb:${hash([kindOf(q.kind), String(q.tmdbId), language()])}${suffix}`);
  if (q.imdbId) keys.push(`plot:v3:imdb:${hash([String(q.imdbId), language()])}${suffix}`);
  if (q.title) keys.push(`plot:v3:title:${hash([q.title.toLowerCase(), q.year, q.kind, language()])}${suffix}`);
  return keys;
}

function cleanPlot(value) {
  const text = String(value || '').trim();
  return text && text !== 'N/A' ? text : '';
}

/** The plot the details view or an earlier lookup already produced, if any. */
export async function cachedPlot(query, { cache = repo } = {}) {
  for (const key of plotCacheKeys(query)) {
    const hit = await cache.cacheGet(key);
    if (hit?.plot) return { ...hit, cached: true };
    if (hit?.miss) return { plot: '', miss: true, cached: true };
  }
  return null;
}

/** Remember a resolved plot under every key the title can be asked by. */
export async function rememberPlot(query, result, { cache = repo } = {}) {
  const plot = cleanPlot(result?.plot);
  if (!plot) return null;
  const value = {
    plot,
    imdbId: result.imdbId || plotQuery(query).imdbId || null,
    tmdbId: result.tmdbId || plotQuery(query).tmdbId || null,
    source: result.source || null,
  };
  const keys = new Set([...plotCacheKeys(query), ...plotCacheKeys({ ...plotQuery(query), imdbId: value.imdbId, tmdbId: value.tmdbId })]);
  for (const key of keys) await cache.cacheSet(key, value, PLOT_TTL_SECONDS);
  return value;
}

/** A confirmed "no matching title" is kept for a day so backfills do not repeat it every run. */
async function rememberMiss(query, { cache = repo } = {}) {
  const [key] = plotCacheKeys(query).slice(-1);
  if (key) await cache.cacheSet(key, { plot: '', miss: true }, MISS_TTL_SECONDS);
}

/**
 * Called by the metadata detail endpoints: the plot the user is looking at
 * becomes the stored plot of that title when it is added (or backfilled).
 */
export async function rememberEnrichedPlot(query, enriched, { cache = repo } = {}) {
  if (!enriched) return null;
  const plot = cleanPlot(enriched.tmdb?.overview) || cleanPlot(enriched.omdb?.plot);
  if (!plot) return null;
  return rememberPlot(query, {
    plot,
    imdbId: enriched.imdbId || enriched.tmdb?.imdbId || enriched.omdb?.imdbId || null,
    tmdbId: enriched.tmdbId || enriched.tmdb?.tmdbId || null,
    source: enriched.tmdb?.overview ? 'tmdb' : 'omdb',
  }, { cache });
}

function titleKey(value) {
  return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Unattended lookups only accept a result that is clearly the same title. */
export function matchesTitle(entry, candidate) {
  if (entry.tmdbId || entry.imdbId) return true;
  const wanted = titleKey(entry.title);
  const names = [candidate?.title, candidate?.originalTitle].map(titleKey);
  if (!wanted || !names.includes(wanted)) return false;
  const entryYear = Number(entry.year) || 0;
  const candidateYear = Number(candidate?.year) || 0;
  if (!entryYear || !candidateYear) return true;
  // A series' record year is often the year of the season or episode — or the
  // release year the source lists for it — not the show's first-air year (a
  // scraper says 2025 for a show that started in 2018). A show that was
  // already running by that year is the same show, so only a show that
  // *starts later* can be ruled out. Movies keep the exact ±1 year rule.
  if (kindOf(entry.kind || entry.type) === 'series') return candidateYear <= entryYear + 1;
  return Math.abs(entryYear - candidateYear) <= 1;
}

export function providersConfigured() {
  return tmdb.isConfigured() || omdb.isConfigured();
}

/** One `/tv/{id}/season/{n}` call serves every episode of that season in a push. */
const seasonEpisodeCache = new Map();
const SEASON_TTL_MS = 6 * 3600 * 1000;

async function seasonEpisodes(tmdbId, season, signal) {
  const key = `${tmdbId}:${season}:${language()}`;
  const hit = seasonEpisodeCache.get(key);
  if (hit && Date.now() - hit.at < SEASON_TTL_MS) return hit.episodes;
  const episodes = await tmdb.getSeasonEpisodes(tmdbId, season, signal);
  if (seasonEpisodeCache.size > 200) seasonEpisodeCache.clear();
  seasonEpisodeCache.set(key, { at: Date.now(), episodes });
  return episodes;
}

/** Resolve the show's TMDB id and return the overview of one specific episode. */
async function lookupEpisodePlot(entry, signal) {
  let tmdbId = entry.tmdbId ? Number(entry.tmdbId) : null;
  if (!tmdbId) {
    const show = await tmdb.searchTMDB({ ...entry, type: 'series', signal });
    const hit = (show.results || []).find((candidate) => matchesTitle(entry, candidate));
    if (!hit) return null;
    tmdbId = hit.tmdbId;
  }
  const rows = await seasonEpisodes(tmdbId, Number(entry.season), signal);
  const row = rows.find((item) => Number(item.episode) === Number(entry.episode));
  const plot = cleanPlot(row?.overview);
  if (!plot) return null;
  return { plot, tmdbId, imdbId: entry.imdbId || null, source: 'tmdb-episode' };
}

/** TMDB first, OMDB second; returns `{ plot, imdbId, tmdbId, source }` or null. */
export async function lookupPlot(entry, signal) {
  // Normalise first: season/episode come from the record or, for an episode
  // that only exists as a title, from the title itself.
  const normalised = plotQuery(entry);
  const isEpisode = Number(normalised.season) > 0 && Number(normalised.episode) > 0 && normalised.kind === 'series';
  const lookupEntry = { ...entry, title: normalised.title, season: normalised.season, episode: normalised.episode, kind: normalised.kind };
  const query = { title: normalised.title, year: entry.year, type: normalised.kind, imdbId: entry.imdbId, tmdbId: entry.tmdbId, signal };
  // Try the episode-specific overview first (TMDB /tv/{id}/season/{n},
  // OMDB Season/Episode). If neither provider has one, fall through to the
  // show's overview so the EPG is never blank for a known show.
  if (isEpisode && tmdb.isConfigured()) {
    try {
      const found = await lookupEpisodePlot({ ...lookupEntry, tmdbId: entry.tmdbId, imdbId: entry.imdbId }, signal);
      if (found) return found;
    } catch (error) { if (signal?.aborted) throw error; }
  }
  if (tmdb.isConfigured()) {
    try {
      const results = await tmdb.searchTMDB(query);
      const hit = results.results?.find((item) => matchesTitle(lookupEntry, item) && cleanPlot(item.overview));
      if (hit) return { plot: cleanPlot(hit.overview), imdbId: hit.imdbId || null, tmdbId: hit.tmdbId || null, source: 'tmdb' };
    } catch (error) { if (signal?.aborted) throw error; }
  }
  if (omdb.isConfigured() && !signal?.aborted) {
    if (isEpisode) {
      try {
        const result = await omdb.searchOMDB({ ...query, season: lookupEntry.season, episode: lookupEntry.episode });
        const sameEpisode = !result.season || !result.episode
          || (Number(result.season) === Number(lookupEntry.season) && Number(result.episode) === Number(lookupEntry.episode));
        if (sameEpisode && cleanPlot(result.plot)) {
          return {
            plot: cleanPlot(result.plot),
            // OMDB returns the *episode's* IMDb id for an S/E query, not the show's.
            imdbId: entry.imdbId || null,
            tmdbId: null,
            source: 'omdb-episode',
          };
        }
      } catch (error) { if (signal?.aborted) throw error; }
    }
    const result = await omdb.searchOMDB(query);
    if (matchesTitle(lookupEntry, result) && cleanPlot(result.plot)) {
      return { plot: cleanPlot(result.plot), imdbId: result.imdbId || null, tmdbId: null, source: 'omdb' };
    }
  }
  return null;
}

function normaliseLookupResult(value) {
  if (!value) return null;
  if (typeof value === 'string') return cleanPlot(value) ? { plot: cleanPlot(value) } : null;
  return cleanPlot(value.plot) ? { ...value, plot: cleanPlot(value.plot) } : null;
}

/**
 * Resolve the plot of one title: shared cache first, then the providers.
 * Returns `{ plot, imdbId, tmdbId, source, cached }` or null. A provider
 * failure propagates (callers decide whether to retry later); a confirmed
 * miss is cached and returns null.
 */
export async function resolvePlot(query, { signal = undefined, lookup = lookupPlot, cache = repo } = {}) {
  const q = plotQuery(query);
  if (!q.title && !q.imdbId && !q.tmdbId) return null;
  const hit = await cachedPlot(q, { cache });
  if (hit?.plot) return hit;
  if (hit?.miss) return null;
  // Without provider keys there is nothing to ask — and nothing to remember
  // as a miss, or keys added later would wait a day for these titles.
  if (lookup === lookupPlot && !providersConfigured()) return null;
  if (signal?.aborted) throw new Error('plot lookup aborted');
  const found = normaliseLookupResult(await lookup(q, signal));
  if (found) return { ...(await rememberPlot(q, found, { cache })), cached: false };
  if (!signal?.aborted) await rememberMiss(q, { cache });
  return null;
}

/** The plot text the EPG should publish for a stream record. */
export function storedPlot(stream) {
  const meta = stream?.payload?.meta || {};
  return cleanPlot(meta.plot) || cleanPlot(stream?.description) || cleanPlot(meta.description);
}

export function hasStoredPlot(stream) {
  return Boolean(cleanPlot(stream?.payload?.meta?.plot));
}

/** Write a resolved plot (and the provider ids it came with) onto the stream record. */
export async function storePlotOnStream(stream, result, { db = repo } = {}) {
  const plot = cleanPlot(result?.plot);
  if (!stream?.id || !plot) return stream;
  // Re-read before writing: another chore (subtitle attach, template change)
  // may have saved the record since the caller loaded it.
  const current = await db.getStream(stream.id);
  if (!current || current.payload?.meta?.ephemeral === true) return current || stream;
  const meta = {
    ...(current.payload?.meta || {}),
    plot,
    plotSource: result.source || null,
    plotAt: new Date().toISOString(),
    ...(result.imdbId && !current.payload?.meta?.imdbId ? { imdbId: result.imdbId } : {}),
    ...(result.tmdbId && !current.payload?.meta?.tmdbId ? { tmdbId: result.tmdbId } : {}),
  };
  const payload = { ...(current.payload || {}), meta };
  const saved = await db.saveStream({ ...current, payload });
  // Callers that still hold the old object (afterStreamCreated's subtitle
  // chores re-save `stream` as-is) must not write the plot away again.
  stream.payload = payload;
  return saved;
}

/**
 * Make sure a stream carries a plot: cache or providers, then persist.
 * Never throws — a missing plot must not fail the chore that asked for it.
 * Returns `{ state: 'stored' | 'exists' | 'missing' | 'skipped' | 'error', plot }`.
 */
export async function ensureStreamPlot(stream, { timeoutMs = 15000, signal = undefined, lookup = lookupPlot, cache = repo, db = repo } = {}) {
  if (!stream?.id || stream.payload?.meta?.ephemeral === true) return { state: 'skipped', plot: storedPlot(stream) };
  if (hasStoredPlot(stream)) return { state: 'exists', plot: storedPlot(stream) };
  if (!providersConfigured() && lookup === lookupPlot) return { state: 'skipped', plot: storedPlot(stream) };
  try {
    const abort = signal || AbortSignal.timeout(timeoutMs);
    const found = await resolvePlot(plotQuery(stream), { signal: abort, lookup, cache });
    if (!found) return { state: 'missing', plot: storedPlot(stream) };
    await storePlotOnStream(stream, found, { db });
    return { state: 'stored', plot: found.plot, cached: found.cached === true };
  } catch (error) {
    log.warn('metadata', `plot lookup failed for "${stream.title}"`, { error: errorText(error), stream: stream.id });
    return { state: 'error', plot: storedPlot(stream), error: errorText(error) };
  }
}

/* ---------------- background backfill ---------------- */

let backfillRun = null;
const backfillState = { lastStartedAt: null, lastFinishedAt: null, lastSummary: null };

/**
 * Fill the stored plot of every saved (non-preview) stream that lacks one,
 * a few lookups at a time and without a push deadline. Concurrent calls
 * join the run in progress. Returns `{ checked, stored, missing, errors }`.
 *
 * The walk pages through ALL streams oldest-first. It used to read only
 * the 200 newest (listStreams is newest-first) one at a time: everything
 * older than the 200 newest never got a plot at all, and a run cut short
 * by a restart resumed at the newest again — so the oldest third of a
 * long playlist stayed at "No plot available" forever while the newest
 * titles were re-checked every start. Oldest-first means an interrupted
 * run resumes exactly where the starvation was worst.
 */
export function backfillStoredPlots({ reason = 'manual', streams = null, lookup = lookupPlot, cache = repo, db = repo, timeoutMs = 15000 } = {}) {
  if (backfillRun) return backfillRun;
  backfillRun = (async () => {
    const summary = { reason, checked: 0, stored: 0, missing: 0, errors: 0 };
    backfillState.lastStartedAt = new Date().toISOString();
    try {
      if (!providersConfigured() && lookup === lookupPlot) return summary;
      let rows = streams;
      if (!rows) {
        rows = [];
        for (let offset = 0; ; offset += 500) {
          const page = await db.listStreams(500, offset);
          rows.push(...page);
          if (!Array.isArray(page) || page.length < 500) break;
        }
        rows.reverse(); // listStreams is newest-first; backfill oldest first
        rows = rows.filter((row) => row?.payload?.meta?.ephemeral !== true);
      }
      const pending = rows.filter((row) => row && !hasStoredPlot(row));
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, pending.length) }, async () => {
        while (next < pending.length) {
          const row = pending[next++];
          summary.checked += 1;
          const result = await ensureStreamPlot(row, { timeoutMs, lookup, cache, db });
          if (result.state === 'stored') summary.stored += 1;
          else if (result.state === 'error') summary.errors += 1;
          else summary.missing += 1;
        }
      }));
      if (summary.checked) log.info('metadata', 'stored plot backfill finished', summary);
      return summary;
    } finally {
      backfillState.lastFinishedAt = new Date().toISOString();
      backfillState.lastSummary = summary;
      backfillRun = null;
    }
  })();
  return backfillRun;
}

export function backfillStatus() {
  return { running: Boolean(backfillRun), ...backfillState };
}

export default {
  plotQuery, plotCacheKeys, cachedPlot, rememberPlot, rememberEnrichedPlot, matchesTitle, lookupPlot, resolvePlot,
  storedPlot, hasStoredPlot, storePlotOnStream, ensureStreamPlot, backfillStoredPlots, backfillStatus, providersConfigured,
};
