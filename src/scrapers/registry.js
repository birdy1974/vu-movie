/**
 * vu-movie — source registry and the resolve pipeline.
 *
 * Layers (per your decision D1):
 *   1. recipes   — per-site JSON describing search + how to open a title
 *   2. browser   — generic headless sniffer (always available, handles WASM players)
 *   3. moviebox  — native signed-API client, no browser needed
 *   4. external  — optional external extractor (your own resolver, …)
 *
 * Whatever layer produced a candidate, the candidate is then *probed* with ffprobe
 * before it is offered: dead mirrors, expired tokens and 403s are filtered out here
 * instead of failing later in VLC.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorText, log, logError, truncate } from '../core/log.js';
import { getConfig, saveConfig } from '../core/config.js';
import {
  probe, parseHlsMaster, streamKind, checkBinaries, isInitSegmentUrl,
  parseHlsMediaDuration, parseDashMediaDuration, formatResolution, audioOnlyReason,
  audioTrackFromRendition, allHlsAudioRenditions,
} from '../core/media.js';
import { request, resolveUrl } from './http.js';
import { normalizeSearchMetadata } from './metadata.js';
import { trimUnrelatedResults, coversQuery, termCoverage, queryTerms } from './search-relevance.js';
import * as browser from './browser.js';
import * as moviebox from './moviebox.js';
import { diagnoseReachability } from './diagnostics.js';
import * as external from './external.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUILTIN_FILE = path.join(__dirname, 'builtin-sources.json');

let cache = null;

/** Load built-in recipes + user overrides (/config/sources/*.json). */
export function loadSources({ force = false } = {}) {
  if (cache && !force) return cache;
  const cfg = getConfig();
  const byId = new Map();

  const addFrom = (file) => {
    try {
      if (!fs.existsSync(file)) return 0;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const recipe of list) {
        if (!recipe?.id) continue;
        byId.set(recipe.id, recipe);
      }
      log.debug('scraper', `loaded ${list.length} source recipe(s) from ${file}`);
      return list.length;
    } catch (err) {
      logError('scraper', `could not parse source file ${file}`, err);
      return 0;
    }
  };

  addFrom(BUILTIN_FILE);

  // user recipes: each file may override a built-in by id
  try {
    const dir = cfg.sources.dir;
    if (dir && fs.existsSync(dir)) {
      for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
        addFrom(path.join(dir, file));
      }
    }
  } catch (err) {
    log.warn('scraper', 'could not scan the user source directory', { dir: cfg.sources.dir, error: String(err?.message || err) });
  }

  for (const custom of cfg.scraper.customSources || []) {
    if (custom?.id) byId.set(custom.id, { kind: 'browser', enabled: true, ...custom });
  }

  // Recipes stored in /config/sources (or added by hand) predate DASH/HLS
  // media detection and may be missing fields entirely. Fold the current
  // patterns in so an old recipe cannot be the reason a `.mpd` player is
  // invisible to the sniffer.
  let upgradedRecipes = 0;
  const sources = [...byId.values()].map((raw) => {
    const { site, upgraded } = browser.upgradeRecipe(raw);
    if (upgraded) upgradedRecipes += 1;
    return {
      id: site.id,
      name: site.name || site.id,
      home: site.home || '',
      mirrors: Array.isArray(site.mirrors)
        ? site.mirrors.map((mirror) => (typeof mirror === 'string'
          ? { name: '', url: mirror }
          : { name: String(mirror?.name || ''), url: String(mirror?.url || mirror?.home || '') }))
          .filter((mirror) => mirror.url)
        : [],
      enabled: site.enabled !== false,
      kind: site.kind || 'browser',
      notes: site.notes || '',
      match: site.match || [],
      search: site.search || null,
      resolve: site.resolve || { kind: 'browser' },
      mediaPatterns: site.mediaPatterns || null,
      mediaPatternsVersion: site.mediaPatternsVersion || null,
    };
  });
  if (upgradedRecipes) {
    log.debug('scraper', `upgraded ${upgradedRecipes} source recipe(s) to media-detection v${browser.RECIPE_SCHEMA_VERSION}`, {
      version: browser.RECIPE_SCHEMA_VERSION,
    });
  }

  for (const id of cfg.sources.disabled || []) {
    const s = sources.find((x) => x.id === id);
    if (s) s.enabled = false;
  }
  if ((cfg.sources.enabled || []).length) {
    for (const s of sources) s.enabled = cfg.sources.enabled.includes(s.id);
  }

  cache = sources;
  // The sniffer needs each recipe's media patterns; give it a way to look them
  // up (it cannot import this module — registry.js already imports browser.js)
  // and drop any compiled patterns cached for the previous list.
  browser.registerSourceLookup(() => loadSources());
  log.info('scraper', `source registry ready: ${sources.length} sites (${sources.filter((s) => s.enabled).length} enabled)`,
    { sites: sources.map((s) => s.id).join(',') });
  return sources;
}

export function listSources() {
  return loadSources().map((s) => ({
    ...s,
    health: healthOf(s.id),
  }));
}

export function getSource(id) {
  return loadSources().find((s) => s.id === id) || null;
}

export function matchSourceByUrl(url) {
  if (!url) return null;
  return loadSources().find((s) => (s.match || []).some((m) => String(url).includes(m))) || null;
}

/* ---------------- health bookkeeping (shown on the dashboard) ---------------- */

const health = new Map();
/**
 * Failure classification — only "hard" outages (captcha blocks, parked sites,
 * TLS reset across all hosts) trip the circuit breaker; a normal zero-results
 * response or transient HTTP 5xx just increments `failures` without backing off.
 */
const CIRCUIT_BREAK_ERR_PATTERNS = [
  /just a moment|security verification|verify you are human|captcha|cloudflare/i,
  /blocked by bot protection/i,
  /redirected off-site|pop-under\/ad/i,
  /FlareSolverr/i,
  /visitor-login failed.*TLS|all hosts closed the connection/i,
];
const BACKOFF_SCHEDULE_MS = [0, 0, 60_000, 5 * 60_000, 30 * 60_000]; // failures → cooldown
const CIRCUIT_COOLDOWN_RESET_MS = 15 * 60_000; // reset failure count after 15 min of quiet
function shouldTripCircuit(message) {
  const text = String(message || '');
  return CIRCUIT_BREAK_ERR_PATTERNS.some((re) => re.test(text));
}
function noteHealth(id, ok, message) {
  const prev = health.get(id) || { id, ok: null, checks: 0, failures: 0, cooldownUntil: 0, lastFailureAt: 0 };
  const now = Date.now();
  let failures = ok ? 0 : prev.failures + 1;
  // Reset failure count if the source was healthy again for long enough.
  if (!ok && prev.lastFailureAt && now - prev.lastFailureAt > CIRCUIT_COOLDOWN_RESET_MS) failures = 1;
  const tripped = !ok && shouldTripCircuit(message);
  const tier = Math.min(failures, BACKOFF_SCHEDULE_MS.length - 1);
  const cooldownMs = tripped ? BACKOFF_SCHEDULE_MS[tier] : 0;
  const cooldownUntil = tripped ? now + cooldownMs : 0;
  health.set(id, {
    ...prev,
    ok,
    message: message || (ok ? 'ok' : prev.message),
    checks: prev.checks + 1,
    failures,
    tripped,
    cooldownUntil,
    backoffSeconds: cooldownMs ? Math.round(cooldownMs / 1000) : 0,
    lastCheck: new Date().toISOString(),
    lastFailureAt: ok ? prev.lastFailureAt : now,
    lastSuccessAt: ok ? now : prev.lastSuccessAt || null,
    // A search that just worked proves the source is back: any exclusion
    // the automatic source check (source-scheduler.js) or the
    // error-skip below imposed ends here.
    autoDisabled: ok ? false : Boolean(prev.autoDisabled),
    autoDisabledAt: ok ? 0 : (prev.autoDisabledAt || 0),
    skipNextSearch: ok ? false : Boolean(prev.skipNextSearch),
  });
}
/** Returns true when a source is currently in its circuit-breaker cooldown. */
export function isSourceCoolingDown(id) {
  const h = health.get(id);
  return Boolean(h?.cooldownUntil && Date.now() < h.cooldownUntil);
}
export function healthOf(id) {
  const h = health.get(id);
  if (!h) return { id, ok: null, checks: 0, failures: 0, message: 'not used yet', coolingDown: false, autoDisabled: false, skipNextSearch: false };
  return { ...h, coolingDown: Boolean(h.cooldownUntil && Date.now() < h.cooldownUntil) };
}

/** Patch a health entry without counting a new check (exclusion bookkeeping). */
function patchHealth(id, fields) {
  const prev = health.get(id) || { id, ok: null, checks: 0, failures: 0, cooldownUntil: 0, lastFailureAt: 0, autoDisabled: false, skipNextSearch: false };
  health.set(id, { ...prev, ...fields });
}

/**
 * A source is excluded from a search when the periodic source check found it
 * gives no results (`autoDisabled`, until a probe succeeds again) or when it
 * errored on the previous search (`skipNextSearch`, one search only).
 */
export function isSourceExcluded(id) {
  const h = health.get(id);
  return Boolean(h?.autoDisabled || h?.skipNextSearch);
}

/** Exclude (or readmit) a source until its next successful probe/search. */
export function setSourceAutoDisabled(id, on = true) {
  patchHealth(id, on
    ? { autoDisabled: true, autoDisabledAt: Date.now() }
    : { autoDisabled: false, autoDisabledAt: 0 });
}

/**
 * Record a search error: counts as a health failure and excludes the source
 * from the next search. Used by the search paths and by the source-check
 * scheduler when a probe times out before `searchSource` can note it.
 */
export function noteSourceError(id, message) {
  noteHealth(id, false, message);
  patchHealth(id, { skipNextSearch: true });
}

/**
 * Persist which sources are enabled (`sources.disabled` in config, plus the
 * `sources.enabled` allowlist when one is already in use — writing a partial
 * allowlist would disable every unlisted source, so both lists are always
 * rewritten from the full desired set) and reload the registry. Sources
 * being enabled are readmitted from any source-check exclusion at once.
 * @param {string[]} enabledIds ids that should end up enabled
 * @returns {string[]} the ids actually enabled (unknown ids dropped)
 */
export function setSourcesEnabled(enabledIds) {
  const known = loadSources().map((s) => s.id);
  const enabled = new Set((enabledIds || []).filter((id) => known.includes(id)));
  const wasAllowlist = (getConfig().sources?.enabled || []).length > 0;
  saveConfig({
    sources: {
      disabled: known.filter((id) => !enabled.has(id)),
      enabled: wasAllowlist ? [...enabled] : [],
    },
  });
  for (const id of enabled) setSourceAutoDisabled(id, false);
  loadSources({ force: true });
  return [...enabled];
}
/** Manually reset a source's circuit breaker (called from the UI / /api/health reset). */
export function resetSourceHealth(id = null) {
  if (id) health.delete(id);
  else health.clear();
}

/* ---------------- search ---------------- */

function firstMappedField(item, map, key, aliases = []) {
  const hasValue = (value) => value != null && value !== '' && (!Array.isArray(value) || value.length > 0);
  const mapped = pickPath(item, map?.[key]);
  if (hasValue(mapped)) return mapped;
  for (const alias of aliases) {
    const value = pickPath(item, alias);
    if (hasValue(value)) return value;
  }
  return null;
}

/**
 * Search one source. Returns normalised result rows.
 * @param {object} source recipe
 * @param {string} query
 */
export async function searchSource(source, query, { signal = null, detailed = false } = {}) {
  const started = Date.now();
  const finish = (results, error = null, extra = null) => (detailed ? { results, error, ...(extra || {}) } : results);
  try {
    if (signal?.aborted) throw Object.assign(new Error('search aborted'), { name: 'AbortError' });
    if (source.search?.kind === 'api') {
      const search = source.search;
      const url = String(search.url).replace(/\{(?:query|q)\}/g, encodeURIComponent(query));
      const res = await request(url, {
        method: search.method || 'GET',
        headers: search.headers || {},
        json: true,
        allowFailure: true,
        retries: 1,
        signal,
      });
      if (!res.ok) throw new Error(res.error || `HTTP ${res.status}`);
      const items = pickPath(res.data, search.items) || [];
      const rows = (Array.isArray(items) ? items : []).map((item) => {
        const map = search.map || {};
        const rawKind = String(pickPath(item, map.kind) || item.type || item.mediaType || '');
        const kind = /tv|serie|show/i.test(rawKind) ? 'series' : 'movie';
        const typeMap = search.typeMap || {};
        const mappedType = typeMap[rawKind.toLowerCase()] ?? rawKind;
        const id = pickPath(item, map.id) ?? item.id ?? item.subjectId ?? '';
        const values = { ...item, id, type: mappedType, mediaType: rawKind, kind };
        const urlTemplate = search.resultUrl;
        const rawUrl = urlTemplate
          ? String(urlTemplate).replace(/\{([\w.-]+)\}/g, (_match, key) => encodeURIComponent(String(pickPath(values, key) ?? '')))
          : pickPath(item, map.url) || item.url || '';
        const rawPoster = pickPath(item, map.poster) || item.poster || null;
        const poster = rawPoster
          ? /^https?:\/\//i.test(String(rawPoster))
            ? String(rawPoster)
            : resolveUrl(`${String(search.posterBaseUrl || source.home).replace(/\/?$/, '/')}`, String(rawPoster).replace(/^\/+/, ''))
          : null;
        const rawReleaseDate = firstMappedField(item, map, 'releaseDate', [
          'release_date', 'first_air_date', 'releaseDate', 'air_date', 'airDate',
        ]);
        const metadata = normalizeSearchMetadata({
          rating: firstMappedField(item, map, 'rating', ['vote_average', 'voteAverage', 'rating', 'imdbRatingValue', 'score']),
          genres: firstMappedField(item, map, 'genres', ['genres', 'genre_names', 'genreNames', 'genre', 'categories', 'genre_ids', 'genreIds']),
          runtime: firstMappedField(item, map, 'runtime', ['runtime', 'duration', 'runtimeMinutes']),
          description: firstMappedField(item, map, 'description', ['overview', 'description', 'plot', 'summary']),
          releaseDate: rawReleaseDate,
          language: firstMappedField(item, map, 'language', ['original_language', 'originalLanguage', 'language']),
        });
        const rawYear = pickPath(item, map.year) || item.year || rawReleaseDate;
        const year = Number(rawYear) || Number(/\b((?:19|20)\d{2})\b/.exec(String(rawYear || ''))?.[1])
          || Number(metadata.releaseDate?.slice(0, 4)) || null;
        return {
          title: pickPath(item, map.title) || item.title || item.name || '',
          year,
          kind,
          poster,
          url: rawUrl ? resolveUrl(source.home, rawUrl) : '',
          sourceId: source.id,
          sourceName: source.name,
          ...metadata,
        };
      }).filter((r) => r.url && r.title);
      // A structured search is trusted, but an API that pads its title matches
      // with recommendations gets the padding removed (see search-relevance.js).
      const related = trimUnrelatedResults(rows, query);
      noteHealth(source.id, rows.length > 0, rows.length ? `${rows.length} results` : 'no results');
      // A clean-but-empty answer is no error: it spends any one-search skip
      // without earning a new one (errors throw and land in the catch).
      if (!rows.length) patchHealth(source.id, { skipNextSearch: false });
      log.info('scraper', `${source.id}: api search → ${related.length} results`, {
        ms: Date.now() - started, ...(related.length !== rows.length ? { unrelated: rows.length - related.length } : {}),
      });
      return finish(related);
    }

    // browser search
    const searchUrl = source.search?.url || `${source.home}/search/{query}`;
    const res = await browser.searchSite({
      baseUrl: source.home,
      searchUrl,
      query,
      linkSelector: source.search?.linkSelector,
      linkPattern: source.search?.linkPattern,
      // How long this site may take to render its cards (recipe > config).
      waitMs: Number(source.search?.waitMs) || undefined,
      signal,
    });
    const rows = (res.results || []).map((r) => {
      const metadata = normalizeSearchMetadata(r, `${r.text || ''} ${r.cardText || ''}`);
      return {
        title: r.title,
        year: Number(r.year || metadata.releaseDate?.slice(0, 4) || (/(19|20)\d{2}/.exec(r.title) || [])[0]) || null,
        kind: r.kind || (/(season|s\d{1,2}e\d{1,2}|series)/i.test(r.title) ? 'series' : 'movie'),
        poster: r.poster || null,
        url: r.url,
        sourceId: source.id,
        sourceName: source.name,
        ...metadata,
      };
    });
    noteHealth(source.id, rows.length > 0, res.error || (rows.length ? `${rows.length} results` : 'search page returned no links'));
    // An errored search excludes the source from the next one; a clean empty
    // page spends any pending skip instead. (Results *with* a warning error
    // still count as the search having worked.)
    if (res.error && !rows.length) patchHealth(source.id, { skipNextSearch: true });
    else if (!rows.length) patchHealth(source.id, { skipNextSearch: false });
    log.info('scraper', `${source.id}: browser search → ${rows.length} results`, {
      ms: Date.now() - started,
      error: res.error,
      // Only interesting when the search came back empty: the counts tell a
      // bug report apart from "the site was simply still loading".
      ...(rows.length ? {} : { diagnostics: res.diagnostics }),
    });
    return finish(rows, res.error || null, { diagnostics: res.diagnostics });
  } catch (err) {
    if (signal?.aborted) throw err;
    const message = errorText(err);
    noteHealth(source.id, false, message);
    // "Disable for the next search": a source that just errored sits out one.
    patchHealth(source.id, { skipNextSearch: true });
    logError('scraper', `${source.id}: search failed`, err, { query });
    return finish([], message);
  }
}

/**
 * Probe MovieBox with one small search. Used by the periodic source check
 * (source-scheduler.js), which has no recipe row for MovieBox to search.
 * Health bookkeeping mirrors the MovieBox job in `searchAll`.
 */
export async function probeMovieBox(query, { signal = null } = {}) {
  try {
    const rows = await moviebox.search(query, { perPage: 5, signal });
    noteHealth('moviebox', rows.length > 0, rows.length ? `${rows.length} results` : 'no results');
    if (!rows.length) patchHealth('moviebox', { skipNextSearch: false });
    return { results: rows.length, error: null };
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    const message = errorText(err);
    noteHealth('moviebox', false, message);
    patchHealth('moviebox', { skipNextSearch: true });
    return { results: 0, error: message };
  }
}

/**
 * How many search results a source test is willing to open (and how many of
 * their candidates are probed). A source that returns rows but no playable
 * stream from its first few results is judged by that sample, not by walking
 * its whole catalogue.
 */
export const SOURCE_VERIFY_RESULTS = 3;
export const SOURCE_VERIFY_CANDIDATES = 3;

/** Test seam: swap the resolver/prober so a source test needs no browser or
 * ffprobe (the source-check tests drive the real criteria with stubs). */
let verifyDeps = null;
export function _setVerifyDepsForTest(deps) {
  verifyDeps = deps || null;
}

/** Resolve one search result for a source and probe its candidates. */
async function verifyOneResult(source, result, signal, resolve, prober) {
  const resolved = await resolve({
    url: result.url,
    sourceId: source.id,
    title: result.title || null,
    year: result.year || null,
    kind: result.kind || null,
    useBrowser: true,
    signal,
  });
  // Only streams this source itself handed out count. resolveTarget also
  // consults MovieBox by title and the external extractor as fallbacks —
  // those would make a dead site look healthy.
  const own = (resolved?.candidates || []).filter((candidate) => candidate?.url
    && String(candidate.sourceId || '') === String(source.id));
  const candidates = own.slice(0, SOURCE_VERIFY_CANDIDATES);
  if (!candidates.length) return { candidates: 0, playable: 0, error: resolved?.error || 'result produced no stream from this source' };
  const probed = await prober(candidates, { limit: SOURCE_VERIFY_CANDIDATES, concurrency: 2, signal });
  const playable = (probed || []).filter((candidate) => candidate.ok === true && candidate.unverified !== true);
  return {
    candidates: candidates.length,
    playable: playable.length,
    error: playable.length ? null : ((probed || [])[0]?.error || 'no candidate passed the probe'),
  };
}

/**
 * Test whether a source hands out an actual playable stream.
 *
 * Search rows alone are not proof: a site can answer its search page (or a
 * JSON catalogue API) and still produce nothing playable — dead embeds, a
 * player that no longer loads, every mirror 403. The criteria here is the
 * same one a search uses before offering a candidate: a result resolves to a
 * stream, and ffprobe finds video in it (HLS masters expanded first).
 *
 * @returns {{ok:boolean, results:number, candidates:number, playable:number, error:string|null}}
 */
export async function verifySource(sourceId, query = 'the', { signal = null } = {}) {
  const resolve = verifyDeps?.resolve || resolveTarget;
  const prober = verifyDeps?.prober || probeCandidates;
  if (sourceId === 'moviebox') {
    let rows;
    try {
      rows = await moviebox.search(query, { perPage: 5, signal });
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      const message = errorText(err);
      noteHealth('moviebox', false, message);
      patchHealth('moviebox', { skipNextSearch: true });
      return { ok: false, results: 0, candidates: 0, playable: 0, error: message };
    }
    if (!rows.length) {
      noteHealth('moviebox', false, 'no results');
      patchHealth('moviebox', { skipNextSearch: false });
      return { ok: false, results: 0, candidates: 0, playable: 0, error: 'search returned no results' };
    }
    let candidates = 0;
    let lastError = null;
    for (const row of rows.slice(0, SOURCE_VERIFY_RESULTS)) {
      if (signal?.aborted) throw Object.assign(new Error('source test aborted'), { name: 'AbortError' });
      try {
        const picked = verifyDeps?.movieboxStreams
          ? await verifyDeps.movieboxStreams(row.title, { year: row.year || null, kind: row.kind || null, signal })
          : await moviebox.findStreamsByTitle(row.title, {
            year: row.year || null, kind: row.kind || null, signal,
          });
        const list = (picked?.candidates || []).slice(0, SOURCE_VERIFY_CANDIDATES);
        candidates += list.length;
        if (!list.length) { lastError = 'no candidates for the matched title'; continue; }
        const probed = await prober(list, { limit: SOURCE_VERIFY_CANDIDATES, concurrency: 2, signal });
        const playable = probed.filter((candidate) => candidate.ok === true && candidate.unverified !== true).length;
        if (playable > 0) {
          noteHealth('moviebox', true, `${playable} of ${candidates} candidate(s) playable`);
          return { ok: true, results: rows.length, candidates, playable, error: null };
        }
        lastError = probed[0]?.error || 'no candidate passed the probe';
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        lastError = errorText(err);
      }
    }
    noteHealth('moviebox', false, lastError || 'no playable stream');
    patchHealth('moviebox', { skipNextSearch: false });
    return { ok: false, results: rows.length, candidates, playable: 0, error: lastError || 'no playable stream' };
  }

  const source = getSource(sourceId);
  if (!source) return { ok: false, results: 0, candidates: 0, playable: 0, error: 'unknown source' };
  const outcome = await searchSource(source, query, { signal, detailed: true });
  if (signal?.aborted) throw Object.assign(new Error('source test aborted'), { name: 'AbortError' });
  if (!outcome.results.length) {
    // searchSource already noted health (no rows = failure) and cleared the
    // one-search skip; report the search-level reason.
    return { ok: false, results: 0, candidates: 0, playable: 0, error: outcome.error || 'search returned no results' };
  }
  let candidates = 0;
  let lastError = null;
  for (const result of outcome.results.slice(0, SOURCE_VERIFY_RESULTS)) {
    if (signal?.aborted) throw Object.assign(new Error('source test aborted'), { name: 'AbortError' });
    try {
      const attempt = await verifyOneResult(source, result, signal, resolve, prober);
      candidates += attempt.candidates;
      if (attempt.playable > 0) {
        noteHealth(source.id, true, `${attempt.playable} of ${candidates} candidate(s) playable`);
        return { ok: true, results: outcome.results.length, candidates, playable: attempt.playable, error: null };
      }
      lastError = attempt.error;
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      lastError = errorText(err);
    }
  }
  noteHealth(source.id, false, lastError || 'search returned results but no playable stream');
  patchHealth(source.id, { skipNextSearch: false });
  return { ok: false, results: outcome.results.length, candidates, playable: 0, error: lastError || 'no playable stream' };
}

function posterTitleKey(value) {
  return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Strip a trailing parenthesised year (e.g. "Unabomber (2022)") from a title so
 * that a site returning the title with the year and one returning it without
 * land in the same grouping bucket. Also strips common quality/edition tags
 * (HD, 4K, "free", etc.) that sites append to titles.
 */
export function canonicalTitleKey(value) {
  let t = posterTitleKey(value);
  // posterTitleKey strips parens to spaces → "unabomber (2022)" becomes
  // "unabomber 2022". Strip a trailing 4-digit year with or without parens.
  t = t.replace(/\s+(?:19|20)\d{2}\s*$/, '').trim();
  t = t.replace(/\s+(?:hd|4k|uhd|1080p|720p|480p|free|online|watch|movie|series)$/, '').trim();
  return t;
}

function normalizedPosterUrl(result) {
  if (!result?.poster) return '';
  try {
    const base = /^https?:/i.test(String(result.url || '')) ? result.url : undefined;
    const url = new URL(String(result.poster), base);
    return ['http:', 'https:'].includes(url.protocol) ? url.toString() : '';
  } catch { return ''; }
}

/**
 * Reuse poster artwork across equivalent results from different sources. Many
 * sites omit poster metadata even when another enabled source has it.
 */
export function fillMissingPosters(results) {
  const exact = new Map();
  const byTitleKind = new Map();
  const sourceRank = (sourceId) => sourceId === 'overlook' ? 3 : sourceId === 'moviebox' ? 2 : 1;
  const add = (map, key, poster, rank) => {
    if (!key) return;
    const candidates = map.get(key) || [];
    if (!candidates.some((candidate) => candidate.poster === poster)) candidates.push({ poster, rank });
    map.set(key, candidates);
  };

  for (const result of results) {
    const title = posterTitleKey(result.title);
    const kind = String(result.kind || '').toLowerCase();
    const poster = normalizedPosterUrl(result);
    if (!title || !poster) continue;
    const rank = sourceRank(result.sourceId);
    add(exact, `${title}|${result.year || ''}|${kind}`, poster, rank);
    add(byTitleKind, `${title}|${kind}`, poster, rank);
  }

  const bestPoster = (candidates) => candidates?.slice().sort((a, b) => b.rank - a.rank)[0]?.poster || '';
  return results.map((result) => {
    if (normalizedPosterUrl(result)) return result;
    const title = posterTitleKey(result.title);
    const kind = String(result.kind || '').toLowerCase();
    const exactCandidates = exact.get(`${title}|${result.year || ''}|${kind}`);
    const titleCandidates = byTitleKind.get(`${title}|${kind}`) || [];
    const uniqueTitlePosters = [...new Set(titleCandidates.map((candidate) => candidate.poster))];
    const poster = bestPoster(exactCandidates)
      || (uniqueTitlePosters.length === 1 ? uniqueTitlePosters[0] : '');
    return poster ? { ...result, poster } : result;
  });
}

/** Fill absent metadata from an exact title/year/type match on another source. */
export function fillMissingMetadata(results) {
  const byExactTitle = new Map();
  const byCanonicalTitle = new Map();
  const sourceRank = (sourceId) => sourceId === 'overlook' ? 3 : sourceId === 'moviebox' ? 2 : 1;
  const fields = ['rating', 'genres', 'runtime', 'description', 'releaseDate', 'language'];
  const hasValue = (result, field) => field === 'genres'
    ? Array.isArray(result[field]) && result[field].length > 0
    : result[field] != null && result[field] !== '';
  const hasYear = (r) => Number.isFinite(Number(r?.year)) && Number(r.year) > 1800;

  for (const result of results) {
    const title = posterTitleKey(result.title);
    const canon = canonicalTitleKey(result.title);
    const kind = String(result.kind || '').toLowerCase();
    if (title) {
      const exactKey = `${title}|${result.year || ''}|${kind}`;
      const exact = byExactTitle.get(exactKey) || [];
      exact.push(result);
      byExactTitle.set(exactKey, exact);
    }
    if (canon) {
      const canonKey = `${canon}|${kind}`;
      const c = byCanonicalTitle.get(canonKey) || [];
      c.push(result);
      byCanonicalTitle.set(canonKey, c);
    }
  }

  // Best year per canonical title+kind: pick the most common numeric year so
  // that a year-less "Unabomber" from site A inherits 2022 from site B/C/D.
  const inferredYear = new Map(); // canonKey → best year
  for (const [key, rows] of byCanonicalTitle) {
    const yearCounts = new Map();
    for (const r of rows) {
      if (!hasYear(r)) continue;
      const y = String(r.year);
      yearCounts.set(y, (yearCounts.get(y) || 0) + 1);
    }
    if (!yearCounts.size) continue;
    const best = [...yearCounts.entries()].sort((a, b) => b[1] - a[1] || Number(b[0]) - Number(a[0]))[0][0];
    inferredYear.set(key, Number(best));
  }

  return results.map((result) => {
    const title = posterTitleKey(result.title);
    const canon = canonicalTitleKey(result.title);
    const kind = String(result.kind || '').toLowerCase();
    const exactKey = `${title}|${result.year || ''}|${kind}`;
    const canonKey = `${canon}|${kind}`;
    const matches = (byExactTitle.get(exactKey) || []).slice().sort((a, b) => sourceRank(b.sourceId) - sourceRank(a.sourceId));
    const enriched = { ...result };

    // Propagate missing year from same-title+kind consensus.
    if (!hasYear(enriched)) {
      const consensusYear = inferredYear.get(canonKey);
      if (consensusYear) enriched.year = consensusYear;
    }

    if (!matches.length) return enriched;
    for (const field of fields) {
      if (hasValue(result, field)) continue;
      const value = matches.find((candidate) => hasValue(candidate, field))?.[field];
      if (value == null) continue;
      enriched[field] = field === 'genres' ? [...value] : value;
    }
    return enriched;
  });
}

/**
 * Sort results so that the same movie/series appears as a contiguous block
 * regardless of which source returned first. Group order:
 *   1. Kind (series before movies when the user has no filter, or vice-versa?
 *      We put movies first, then series — matches most user expectations).
 *   2. Canonical title (case/diacritic/punctuation-insensitive).
 *   3. Year (ascending — older remakes first, newest last).
 *   4. Source preference (Overlook → MovieBox → others) — so the "best"
 *      metadata/poster is always the first row the frontend picks as primary.
 *   5. Original position (stable) to keep results within a source predictable.
 */
export function sortResultsForDisplay(results) {
  const sourceRank = (sourceId) => sourceId === 'overlook' ? 0 : sourceId === 'moviebox' ? 1 : 2;
  const kindRank = (k) => String(k || '').toLowerCase() === 'series' ? 1 : 0;
  return [...results].map((r, idx) => ({ r, idx })).sort((a, b) => {
    const ka = kindRank(a.r.kind);
    const kb = kindRank(b.r.kind);
    if (ka !== kb) return ka - kb;
    const ta = canonicalTitleKey(a.r.title);
    const tb = canonicalTitleKey(b.r.title);
    if (ta !== tb) return ta.localeCompare(tb);
    const ya = Number(a.r.year) || 0;
    const yb = Number(b.r.year) || 0;
    if (ya !== yb) return ya - yb;
    const sa = sourceRank(a.r.sourceId);
    const sb = sourceRank(b.r.sourceId);
    if (sa !== sb) return sa - sb;
    return a.idx - b.idx;
  }).map(({ r }) => r);
}

/** Search every enabled source (plus MovieBox). Runs with a small pool to spare the NAS. */
export async function searchAll(query, {
  sources = null, type = null, limitPerSource = 12, includeMoviebox = true,
  signal = null, detailed = false, onSource = null,
} = {}) {
  const all = loadSources().filter((s) => s.enabled);
  const chosen = sources == null ? all : all.filter((s) => sources.includes(s.id));
  log.info('scraper', `searching ${chosen.length} source(s) for "${query}"`, { sources: chosen.map((s) => s.id).join(',') });

  const results = [];
  const providerErrors = [];
  const matchesType = (r) => !type || type === 'both' || r.kind === type;
  let pendingSources = chosen.length + (includeMoviebox ? 1 : 0);
  /** Tell a streaming caller what one provider produced, as soon as it did. */
  const report = (sourceId, sourceName, rows, error = null) => {
    pendingSources -= 1;
    if (typeof onSource !== 'function' || signal?.aborted) return;
    try {
      onSource({ sourceId, sourceName, results: rows.filter(matchesType), error, pending: pendingSources });
    } catch (err) { log.warn('scraper', 'search progress listener failed', { error: errorText(err) }); }
  };
  const jobs = chosen.map((source) => async () => {
    if (isSourceExcluded(source.id)) {
      const h = healthOf(source.id);
      const auto = Boolean(h.autoDisabled);
      // The one-search skip is spent by sitting this search out; the
      // source-check exclusion lasts until a probe succeeds again.
      if (!auto && h.skipNextSearch) patchHealth(source.id, { skipNextSearch: false });
      const why = auto ? 'the periodic source check found no playable stream' : 'it errored on the previous search';
      const skipped = { sourceId: source.id, sourceName: source.name, error: `${source.name} skipped: ${why} (${h.message || 'no details'})`, skipped: true, excluded: true };
      providerErrors.push(skipped);
      report(source.id, source.name, [], skipped);
      return;
    }
    if (isSourceCoolingDown(source.id)) {
      const h = healthOf(source.id);
      const msg = `${source.name} is in cooldown for another ${Math.max(0, Math.round((h.cooldownUntil - Date.now()) / 1000))}s after ${h.failures} consecutive failures (${h.message || 'unknown error'})`;
      log.warn('scraper', `skipping ${source.name} (circuit breaker open)`, { backoffSeconds: h.backoffSeconds });
      const skipped = { sourceId: source.id, sourceName: source.name, error: msg, skipped: true };
      providerErrors.push(skipped);
      report(source.id, source.name, [], skipped);
      return;
    }
    const outcome = await searchSource(source, query, { signal, detailed: true });
    results.push(...outcome.results);
    let failure = null;
    if (outcome.error) {
      failure = {
        sourceId: source.id,
        sourceName: source.name,
        error: outcome.error,
        ...(outcome.diagnostics ? { diagnostics: outcome.diagnostics } : {}),
      };
      providerErrors.push(failure);
    }
    report(source.id, source.name, outcome.results, failure);
  });
  const pool = 3;
  let idx = 0;
  // MovieBox searches alongside the sites instead of after them, so the
  // slowest browser scrape no longer delays its (usually first) answer.
  const movieboxJob = async () => {
    if (isSourceExcluded('moviebox')) {
      const h = healthOf('moviebox');
      const auto = Boolean(h.autoDisabled);
      if (!auto && h.skipNextSearch) patchHealth('moviebox', { skipNextSearch: false });
      const why = auto ? 'the periodic source check found no playable stream' : 'it errored on the previous search';
      const skipped = { sourceId: 'moviebox', sourceName: 'MovieBox', error: `MovieBox skipped: ${why} (${h.message || 'no details'})`, skipped: true, excluded: true };
      providerErrors.push(skipped);
      report('moviebox', 'MovieBox', [], skipped);
      return;
    }
    if (isSourceCoolingDown('moviebox')) {
      const h = healthOf('moviebox');
      const waitSec = Math.max(0, Math.round((h.cooldownUntil - Date.now()) / 1000));
      log.warn('scraper', 'skipping MovieBox (circuit breaker open)', { backoffSeconds: waitSec });
      const skipped = { sourceId: 'moviebox', sourceName: 'MovieBox', error: `MovieBox is in cooldown for another ${waitSec}s after ${h.failures} consecutive failures (${h.message || 'unknown error'})`, skipped: true };
      providerErrors.push(skipped);
      report('moviebox', 'MovieBox', [], skipped);
      return;
    }
    try {
      const rows = await moviebox.search(query, { perPage: limitPerSource, signal });
      noteHealth('moviebox', rows.length > 0, rows.length ? `${rows.length} results` : 'no results');
      const mapped = rows.map((r) => {
        const metadata = normalizeSearchMetadata(r);
        return {
          title: r.title,
          year: r.year || Number(metadata.releaseDate?.slice(0, 4)) || null,
          kind: r.kind,
          poster: r.poster,
          movieboxSubjectId: r.subjectId,
          url: `moviebox://subject/${encodeURIComponent(r.subjectId)}${r.detailPath ? `?dp=${encodeURIComponent(r.detailPath)}` : ''}`,
          sourceId: 'moviebox',
          sourceName: 'MovieBox',
          ...metadata,
        };
      });
      // MovieBox pads title matches with recommendations; keep the matches.
      const related = trimUnrelatedResults(mapped, query);
      if (related.length !== mapped.length) log.info('scraper', `MovieBox: ${mapped.length - related.length} unrelated recommendation(s) dropped`, { query });
      results.push(...related);
      report('moviebox', 'MovieBox', related);
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') throw err;
      const message = errorText(err);
      noteHealth('moviebox', false, message);
      patchHealth('moviebox', { skipNextSearch: true });
      const failure = { sourceId: 'moviebox', sourceName: 'MovieBox', error: message };
      providerErrors.push(failure);
      logError('scraper', 'MovieBox search failed', err);
      report('moviebox', 'MovieBox', [], failure);
    }
  };
  await Promise.all([
    ...Array.from({ length: Math.min(pool, jobs.length) }, async () => {
      while (idx < jobs.length) {
        if (signal?.aborted) throw Object.assign(new Error('search aborted'), { name: 'AbortError' });
        const myIndex = idx++;
        await jobs[myIndex]();
      }
    }),
    ...(includeMoviebox ? [movieboxJob()] : []),
  ]);

  const enriched = fillMissingMetadata(fillMissingPosters(results));
  const filtered = type && type !== 'both' ? enriched.filter((r) => r.kind === type) : enriched;
  const deduped = sortResultsForDisplay(dedupeResults(filtered));
  const withPosters = deduped.filter((r) => Boolean(normalizedPosterUrl(r))).length;
  log.info('scraper', `search total: ${deduped.length} results from ${new Set(deduped.map((r) => r.sourceId)).size} sources`, {
    withPosters, withoutPosters: deduped.length - withPosters,
    providerErrors: providerErrors.length,
  });
  const limitedResults = capMergedResults(deduped, query);
  return detailed ? { results: limitedResults, providerErrors } : limitedResults;
}

/** How many merged rows a search hands to the UI. */
export const MAX_MERGED_RESULTS = 60;

/**
 * Cut the merged list to `MAX_MERGED_RESULTS` without losing the titles the
 * user actually asked for.
 *
 * The list is sorted alphabetically (grouped per title), so a plain
 * `slice(0, 60)` drops whatever sorts last: a provider that pads its answer
 * with unrelated catalogue rows can push the one title the query names past
 * the cap — the movie then "is not found" although a source did return it.
 * Rows are therefore ranked by how much of the query their title covers: the
 * exact match first, then the partial ones (a site's search page may return
 * titles sharing only a word or two), and only then the unrelated rows — each
 * tier in display order, the whole answer still grouped per title.
 */
export function capMergedResults(sorted, query, limit = MAX_MERGED_RESULTS) {
  if (sorted.length <= limit) return sorted;
  const terms = queryTerms(query);
  const scored = sorted.map((result, index) => {
    const coverage = termCoverage(terms, `${result.title || ''} ${result.originalTitle || ''}`);
    return { result, index, coverage };
  });
  const tier = (entry) => (entry.coverage >= 1 ? 0 : coversQuery(terms, entry.result.title || '') ? 1 : 2);
  const ranked = [...scored].sort((a, b) => tier(a) - tier(b) || b.coverage - a.coverage || a.index - b.index);
  const kept = ranked.slice(0, limit);
  if (kept.every((entry) => tier(entry) === 2)) return sorted.slice(0, limit);
  // Back into display order so a title's rows stay adjacent on screen.
  return kept.sort((a, b) => a.index - b.index).map((entry) => entry.result);
}

function dedupeResults(list) {
  const out = [];
  const seen = new Set();
  for (const r of list) {
    const key = `${String(r.title).toLowerCase()}|${r.year || ''}|${r.kind}|${r.sourceId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

/* ---------------- resolve ---------------- */

export function parseMovieBoxTarget(url) {
  const value = String(url || '');
  const match = /^moviebox:\/\/subject\/([^/?#]+)/i.exec(value);
  if (!match) return null;
  const query = value.split('?')[1]?.split('#')[0] || '';
  const params = new URLSearchParams(query);
  let subjectId = match[1];
  try { subjectId = decodeURIComponent(subjectId); } catch { /* keep the raw identifier */ }
  return {
    subjectId,
    season: Number(params.get('se')) || 0,
    episode: Number(params.get('ep')) || 0,
    // `dp` = the web (H5) BFF's detailPath, carried along when the search row
    // has one so playback can fall back to the H5 transport by id alone.
    detailPath: params.get('dp') || null,
  };
}

/**
 * Turn a source URL (or a moviebox:// pseudo URL) into playable candidates.
 * @returns {{ ok:boolean, candidates:object[], meta:object, error?:string, logs:object }}
 */
export async function resolveTarget(input) {
  const {
    url, sourceId = null, title = null, year = null, kind = null, season = 0, episode = 0,
    useBrowser = true, signal = null,
  } = input;
  const timeline = {};
  const candidates = [];
  const notes = [];

  const movieboxTarget = parseMovieBoxTarget(url);
  const selectedSeason = Number(season) || movieboxTarget?.season || 0;
  const selectedEpisode = Number(episode) || movieboxTarget?.episode || 0;
  if (movieboxTarget) {
    const { subjectId } = movieboxTarget;
    const t0 = Date.now();
    let movieboxOk = false;
    try {
      const info = await moviebox.playInfo(subjectId, { se: selectedSeason, ep: selectedEpisode, signal });
      const playCandidates = moviebox.releasesFromPlayInfo(info, { season: selectedSeason, episode: selectedEpisode });
      candidates.push(...playCandidates);
      movieboxOk = playCandidates.length > 0;
      noteHealth('moviebox', playCandidates.length > 0, `${playCandidates.length} candidates`);
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') throw err;
      // Play-info failures are the most common "nothing happens" case: the
      // container may have no internet, or MovieBox rotated its host pool.
      const message = errorText(err);
      notes.push(`MovieBox play-info failed (${message})`);
      noteHealth('moviebox', false, message);
      logError('scraper', 'MovieBox play-info failed', err, { subjectId });
    } finally {
      timeline.moviebox = Date.now() - t0;
    }
    // The mobile API and the web player use different hosts. When the mobile
    // edge is filtered (TLS reset on every api*.aoneroom.com) but the site
    // still answers, the web BFF is the difference between "0 candidates" and
    // a playable stream — try it before declaring the title unplayable.
    if (!movieboxOk) {
      const t1 = Date.now();
      try {
        const h5 = await moviebox.h5StreamsFor({
          subjectId, detailPath: movieboxTarget.detailPath || null,
          season: selectedSeason, episode: selectedEpisode, title, signal,
        });
        if (h5.length) {
          candidates.push(...h5);
          notes.push(`MovieBox web (H5) transport supplied ${h5.length} candidate(s)`);
          noteHealth('moviebox', true, `${h5.length} candidates via the web BFF`);
          log.info('scraper', 'MovieBox web (H5) transport resolved the title', { subjectId, count: h5.length });
        }
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') throw err;
        notes.push(`MovieBox web (H5) transport failed (${errorText(err)})`);
        log.warn('scraper', 'MovieBox web (H5) transport failed', { subjectId, error: errorText(err) });
      } finally {
        timeline.movieboxH5 = Date.now() - t1;
      }
    }
  }

  if (url && !/^https?:/i.test(url) && !String(url).startsWith('moviebox://')) {
    // A direct URL/path that is not a web page (file://, a mounted file, an
    // unusual scheme). Sniffing it in a browser makes no sense — offer it as-is.
    log.info('scraper', 'using the supplied URL directly (not an http(s) page)', { url: truncate(url, 120) });
    candidates.push({
      url,
      sourceId: sourceId || 'direct',
      label: 'direct',
      quality: qualityFromUrl(url),
      headers: {},
      kind: streamKind(url) || 'file',
      via: 'direct',
    });
  }

  if (url && /^https?:/i.test(url)) {
    const source = getSource(sourceId) || matchSourceByUrl(url);
    if (useBrowser) {
      const t0 = Date.now();
      // A broken/absent Chromium (crash, OOM on the NAS, missing binary) is a
      // reason to lose *this* layer, not the whole resolve: MovieBox-by-title
      // and the external extractor do not need a browser and may still work.
      let sniff = { ok: false, media: [], error: null, note: null, finalUrl: url, title: null, networkErrors: [] };
      try {
        sniff = await browser.sniff({
          url,
          session: source?.id || 'default',
          playerPathPrefix: source?.resolve?.playerPathPrefix || null,
          // Pass the patterns we already hold: the sniffer used to look them up
          // through an undefined function and silently ignored every recipe.
          mediaPatterns: source?.mediaPatterns || null,
          timeoutMs: getConfig().scraper.resolveTimeoutMs,
          // Series: the sniffer best-effort clicks the season/episode controls
          // on the detail page before capturing media (logged in episodeSelect).
          season: selectedSeason || 0,
          episode: selectedEpisode || 0,
          signal,
        });
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') throw err;
        const message = errorText(err);
        notes.push(`Headless browser unavailable (${truncate(message, 160)})`);
        logError('scraper', 'headless browser could not run — continuing without the sniffer', err, { url: truncate(url, 120) });
      }
      timeline.browser = Date.now() - t0;
      if (sniff.episodeSelect?.notes?.length) {
        notes.push(`Episode select: ${sniff.episodeSelect.notes.join('; ')}`);
      }
      if (!sniff.ok && (sniff.error || sniff.note)) {
        notes.push(`Browser ${sniff.note || 'scrape failed'}${sniff.error ? ` (${sniff.error})` : ''}`);
      }
      for (const m of sniff.media || []) {
        candidates.push({
          url: m.url,
          sourceId: source?.id || 'browser',
          label: qualityFromUrl(m.url) || 'source',
          quality: qualityFromUrl(m.url),
          headers: {
            ...Object.fromEntries(Object.entries(m.headers || {}).filter(([name]) => {
              const key = name.toLowerCase();
              return !['host', 'connection', 'content-length', 'accept-encoding', 'referer', 'user-agent'].includes(key)
                && !key.startsWith('sec-');
            })),
            Referer: m.referer || url,
            'User-Agent': getConfig().scraper.userAgent,
          },
          kind: ['hls', 'dash'].includes(m.kind) ? m.kind : streamKind(m.url),
          via: m.via,
        });
      }
      if (source) noteHealth(source.id, candidates.length > 0, sniff.error || `${candidates.length} media urls`);
      if (!sniff.ok) log.warn('scraper', 'browser sniff produced no media', {
        url: truncate(url, 120),
        finalUrl: truncate(sniff.finalUrl || '', 160),
        pageTitle: sniff.title,
        note: sniff.note,
        error: sniff.error,
        networkErrors: sniff.networkErrors,
      });
    } else {
      log.info('scraper', 'browser sniff disabled for this request — using the URL directly');
      candidates.push({
        url,
        sourceId: source?.id || 'direct',
        label: qualityFromUrl(url) || 'source',
        quality: qualityFromUrl(url),
        headers: { Referer: url, 'User-Agent': getConfig().scraper.userAgent },
        kind: streamKind(url),
        via: 'direct',
      });
    }
  }

  // MovieBox by title (gives a second, browser-free source for most titles).
  // When the browser already found playable candidates and MovieBox is
  // cooling down (circuit breaker open after repeated TLS failures), skip it
  // — we don't want a 2–3 second dead-host timeout for every resolve.
  const movieboxWorthTrying = !String(url || '').startsWith('moviebox://')
    && title
    && candidates.length === 0   // browser returned nothing → MovieBox might still help
    && !isSourceCoolingDown('moviebox');
  if (movieboxWorthTrying) {
    try {
      const t0 = Date.now();
      const { item, candidates: mb } = await moviebox.findStreamsByTitle(title, {
        year, kind, season: selectedSeason, episode: selectedEpisode, signal,
      });
      timeline.moviebox = Date.now() - t0;
      if (item) {
        for (const c of mb) candidates.push({ ...c, meta: { ...c.meta, movieboxTitle: item.title, poster: item.poster } });
      }
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') throw err;
      const message = errorText(err);
      notes.push(`MovieBox is unreachable (${message})`);
      log.warn('scraper', 'MovieBox title lookup failed (non-fatal)', { error: message });
    }
  } else if (title && !String(url || '').startsWith('moviebox://') && isSourceCoolingDown('moviebox')) {
    const h = healthOf('moviebox');
    log.debug('scraper', 'skipping MovieBox title lookup (circuit breaker open)', { backoffSeconds: h.backoffSeconds });
  }

  // Optional external extractor
  if (external.isConfigured()) {
    const t0 = Date.now();
    const ext = await external.extract({
      url, title, year, kind, season: selectedSeason, episode: selectedEpisode, signal,
    });
    timeline.external = Date.now() - t0;
    candidates.push(...(ext.providers || []));
  }

  // Tag every candidate with the requested S/E so the series picker can group
  // per-episode resolves without guessing. Candidates that already carry
  // their own (MovieBox resource rows) keep it.
  for (const candidate of candidates) {
    if (candidate.season == null) candidate.season = selectedSeason || null;
    if (candidate.episode == null) candidate.episode = selectedEpisode || null;
    candidate.meta = {
      ...(candidate.meta || {}),
      season: candidate.meta?.season ?? candidate.season,
      episode: candidate.meta?.episode ?? candidate.episode,
    };
  }

  const unique = dedupeCandidates(candidates);
  log.info('scraper', `resolve finished: ${unique.length} unique candidate(s)`, {
    timeline, sources: [...new Set(unique.map((c) => c.sourceId))].join(','),
    ...(selectedSeason || selectedEpisode ? { season: selectedSeason, episode: selectedEpisode } : {}),
  });

  let error = unique.length ? null : ['no playable stream found', ...notes].join(' — ');

  // Nothing worked. Instead of leaving the operator with a wall of identical
  // `fetch failed` lines, run the reachability probe once (cached for a minute)
  // and say which layer is broken: general egress, DNS filtering, a TLS
  // interception proxy, or the service itself.
  if (!unique.length && error && !signal?.aborted) {
    const diagnosis = await diagnoseReachability({
      hosts: [...(url && /^https?:/i.test(String(url)) ? [url] : []), ...moviebox.HOST_POOL],
      sourceUrl: url || null,
      signal,
    }).catch(() => null);
    if (diagnosis && !error.includes(diagnosis.verdict)) {
      // The MovieBox lane already embeds the verdict in its own error text; do
      // not repeat the same paragraph twice in the UI.
      error += ` — network check: ${diagnosis.verdict} — ${diagnosis.hint}`;
      log.warn('scraper', 'resolve failed — reachability diagnosis', {
        verdict: diagnosis.verdict, summary: diagnosis.summary,
      });
    }
  }
  return { ok: unique.length > 0, candidates: unique, timeline, notes, error };
}

/**
 * Normalise a candidate URL for deduplication.
 *
 * Streaming sites fire the same manifest request multiple times per page load
 * (e.g. two clicks on the play button + a retry), which gives us duplicate
 * media entries with slightly different tokens/signatures in the query string.
 * Naïve string comparison keeps them all and multiplies ffprobe timeouts.
 *
 * We normalise by:
 *   1. stripping the fragment,
 *   2. dropping the obvious one-time token/signature query params
 *      (Policy/Signature/Key-Pair-Id for CloudFront signed cookies; sig, token,
 *      t, exp, s, cb, _, v for generic CDN signatures),
 *   3. keeping everything else (path + remaining query) — that is what
 *      identifies a unique playlist/mirror.
 */
function candidateKey(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl)); } catch { return String(rawUrl).split('#')[0]; }
  u.hash = '';
  const DROP = /^(policy|signature|key-pair-id|expires|awsaccesskeyid|sig|signature|token|t|exp|cb|_|v|nonce|ts|timestamp|rnd)$/i;
  for (const key of [...u.searchParams.keys()]) {
    if (DROP.test(key)) u.searchParams.delete(key);
  }
  return u.toString();
}

function dedupeCandidates(list) {
  const seen = new Map(); // key → candidate (we keep the one with richer headers/metadata)
  for (const c of list) {
    if (!c?.url) continue;
    const key = candidateKey(c.url);
    const existing = seen.get(key);
    if (!existing) { seen.set(key, c); continue; }
    // Merge: prefer the candidate that actually has Referer/User-Agent headers
    // (some sniffs see the URL before the response-headers are attached).
    const merged = {
      ...existing,
      ...c,
      headers: { ...(existing.headers || {}), ...(c.headers || {}) },
      meta: { ...(existing.meta || {}), ...(c.meta || {}) },
    };
    seen.set(key, merged);
  }
  return [...seen.values()];
}

export function qualityFromUrl(url = '') {
  const m = /(?:^|[^0-9])(2160|1440|1080|720|576|480|360)p?(?:[^0-9]|$)/i.exec(String(url));
  if (m) return `${m[1]}p`;
  return null;
}

/**
 * Probe candidates (ffprobe) and rank them.
 * Candidates that fail to probe are kept but flagged, so the UI can show why.
 */
/**
 * Quick TCP+TLS connectivity check so we can skip ffprobe on hosts that are
 * not reachable from the container (DNS failure, connection refused, TLS
 * reset). Chromium has its own async DNS resolver and sometimes sees hosts
 * (like onlinevisibilitysystem.site in the redflix logs) that Node/ffprobe
 * running on the container's glibc resolver can't look up at that exact
 * moment. A 3-second preflight saves us a 15-20 second ffprobe hang per
 * dead candidate, which is what turned one successful HLS sniff into a
 * 2-minute probe storm.
 */
async function quickConnectProbe(url, { timeoutMs = 5000 } = {}) {
  if (!URL.canParse(url)) return { ok: false, error: 'invalid url' };
  try {
    const res = await request(url, {
      method: 'GET',
      // Range: bytes=0-0 is enough to open a TCP+TLS connection and get a
      // first byte without downloading the manifest body.
      headers: { Range: 'bytes=0-0' },
      timeoutMs,
      retries: 0,
      allowFailure: true,
      // Don't follow redirects off the CDN — we just want to know if it answers.
      redirect: 'manual',
    });
    // Any response that isn't a DNS/TCP/timeout error counts as reachable:
    // CloudFront S3 often returns 403 to a bare byte-range request, but the
    // TCP+TLS connection succeeded. That's enough to say "DNS/TCP works, let
    // ffprobe take its turn".
    const reachable = res.status > 0 || !res.error;
    return { ok: reachable, status: res.status, error: res.error };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

/**
 * Probe candidates (ffprobe) and rank them.
 * Candidates that fail to probe are kept but flagged, so the UI can show why.
 */
/**
 * Merge a master's separate audio renditions into a probe that found video
 * but no sound. Probes the default (else first) rendition of the reference
 * variant — the chosen variant when one is known, else the top variant —
 * and folds its audio tracks in; when that probe fails, the rendition's
 * declared metadata (CODECS/CHANNELS/LANGUAGE) becomes the tracks instead,
 * so the label and the web-preview decision still know there is sound and
 * what it is. Returns the (possibly new) probe info.
 */
async function mergeRenditionAudio(info, variants, variantUrl, headers, timeoutMs, signal) {
  if (!info?.video) return info;
  const byUrl = (url) => variants.find((v) => v.url === url) || null;
  const reference = (variantUrl && byUrl(variantUrl)) || variants[0] || null;
  const renditions = (reference?.audios?.length ? reference.audios : allHlsAudioRenditions(variants));
  if (!renditions.length) return info;
  const preferred = renditions.find((r) => r.default) || renditions[0];
  let tracks = [];
  try {
    const renditionInfo = await probe(preferred.url, { headers, timeoutMs });
    if (signal?.aborted) throw Object.assign(new Error('candidate probing aborted'), { name: 'AbortError' });
    tracks = (Array.isArray(renditionInfo?.audio) ? renditionInfo.audio : []).map((track, index) => ({
      ...track,
      // A rendition's LANGUAGE/CHANNELS tag what its segments rarely repeat.
      language: track.language || (index === 0 ? preferred.language : null),
      channels: track.channels || audioTrackFromRendition(preferred, reference?.codecs)?.channels || null,
    }));
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') throw err;
    tracks = [];
  }
  if (!tracks.length) {
    tracks = renditions
      .map((rendition) => audioTrackFromRendition(rendition, reference?.codecs))
      .filter(Boolean);
  } else if (renditions.length > 1) {
    // Further languages are not probed one by one (each can cost seconds);
    // their declared metadata is enough for the label and the codec
    // decision, and the relay maps every rendition anyway.
    const probedUrls = new Set([preferred.url]);
    for (const rendition of renditions) {
      if (probedUrls.has(rendition.url)) continue;
      const track = audioTrackFromRendition(rendition, reference?.codecs);
      if (track) tracks.push(track);
    }
  }
  if (!tracks.length) return info;
  log.info('scraper', 'HLS master carries separate audio renditions the variant probe missed — merged into the probe', {
    renditions: renditions.length,
    audio: tracks.map((t) => `${t.codec || '?'} ${t.channels || '?'}ch`).join(', '),
  });
  return { ...info, audio: tracks };
}

export async function probeCandidates(candidates, { limit = null, concurrency = 3, signal = null } = {}) {
  const cfg = getConfig();
  const list = limit ? candidates.slice(0, limit) : candidates;
  // Decided before any early return below, so an init segment is never
  // offered as playable just because ffprobe is missing or probing is off.
  for (const cand of list) {
    if (isInitSegmentUrl(cand.url)) {
      cand.probe = null;
      cand.ok = false;
      cand.error = INIT_SEGMENT_ERROR;
    }
  }
  if (!cfg.scraper.probeCandidates) {
    log.warn('scraper', 'candidate probing is disabled in settings — VLC may meet dead mirrors');
    return list.map((c) => ({ ...c, ok: c.ok !== false, unverified: true }));
  }
  const binaries = await checkBinaries();
  if (!binaries.ffprobe.ok) {
    log.warn('scraper', 'ffprobe is not installed — offering candidates unverified', { error: binaries.ffprobe.error });
    return rankCandidates(list.map((c) => ({ ...c, ok: c.ok !== false, unverified: true, probe: c.probe || null })));
  }
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, list.length) }, async () => {
    while (idx < list.length) {
      if (signal?.aborted) throw Object.assign(new Error('candidate probing aborted'), { name: 'AbortError' });
      const myIndex = idx++;
      const cand = list[myIndex];
      const t0 = Date.now();

      // An fMP4 init segment (marked above) is the file header only. Probing it
      // "succeeds" (ffprobe reads the codecs) and then the movie plays as a few KB.
      if (cand.error === INIT_SEGMENT_ERROR && cand.ok === false) {
        cand.probeMs = Date.now() - t0;
        log.warn('scraper', 'candidate is an fMP4 init segment, not the movie — skipped', {
          url: truncate(cand.url, 120), source: cand.sourceId,
        });
        continue;
      }

      // Quick connectivity preflight — if the CDN hostname doesn't resolve or
      // refuses TCP we fail fast instead of letting ffprobe hang for 20s. For
      // HLS we can combine this with the master-playlist fetch we need anyway
      // to expand variants, so we don't waste a round-trip.
      const isHls = streamKind(cand.url) === 'hls';
      let preflightOk = true;
      let variants = [];
      if (isHls) {
        variants = await expandHlsVariants(cand.url, cand.headers || {});
        if (!variants.length) {
          cand.probe = null;
          cand.probeMs = Date.now() - t0;
          cand.ok = false;
          cand.error = 'HLS master playlist unreachable (DNS failure, expired token or geo-block)';
          log.warn('scraper', 'candidate host unreachable — HLS master could not be fetched', {
            url: truncate(cand.url, 120), source: cand.sourceId, ms: cand.probeMs,
          });
          continue;
        }
        cand.variants = variants.map((v) => ({
          ...cand,
          url: v.url,
          variantUrl: v.url,
          masterUrl: cand.url,
          quality: v.height ? `${v.height}p` : cand.quality,
          width: v.width || null,
          height: v.height || null,
          resolution: formatResolution(v),
          bandwidth: v.bandwidth || null,
          codecs: v.codecs || null,
          audios: v.audios || [],
          audioRenditions: v.audios || [],
          label: v.name || formatResolution(v) || 'variant',
        }));
        log.info('scraper', `expanded HLS master into ${variants.length} variant(s)`, { url: truncate(cand.url, 100) });
      } else {
        const reach = await quickConnectProbe(cand.url, { timeoutMs: 4000 });
        if (!reach.ok) {
          preflightOk = false;
          cand.probe = null;
          cand.probeMs = Date.now() - t0;
          cand.ok = false;
          cand.error = `host unreachable (${reach.error || 'no response'}) — DNS/TCP preflight failed`;
          log.warn('scraper', 'candidate host unreachable — skipping ffprobe', {
            url: truncate(cand.url, 120), source: cand.sourceId, error: cand.error,
          });
        }
      }
      if (!preflightOk) continue;

      // HLS manifests don't need a long ffprobe timeout just to detect video
      // (we already fetched the master ourselves above); 8s is enough to open
      // TCP+TLS and read the first segment. Dash/file still gets 20s.
      const probeTimeoutMs = isHls ? 8000 : Math.min(20000, cfg.scraper.resolveTimeoutMs);
      // Probe what the relay will actually open. For a master that is the
      // master URL itself: its HLS demuxer combines the chosen variant with
      // that variant's audio renditions. Probing the top *variant* media
      // playlist instead (the old behaviour) structurally cannot see a
      // separate audio rendition — the probe then reports a silent movie,
      // and every surface built on it (playlist/bouquet audio label, the
      // web-preview codec decision) inherits the silence. A media playlist
      // (expandHlsVariants' [itself] shape) is probed as itself, as before.
      const isMaster = isHls && variants.length > 0 && variants[0].url !== cand.url;
      let info = await probe(cand.url, { headers: cand.headers || {}, timeoutMs: probeTimeoutMs });
      if (signal?.aborted) throw Object.assign(new Error('candidate probing aborted'), { name: 'AbortError' });

      // Some demuxers still open only the video variant of a master. When the
      // master (or the chosen variant) declares audio renditions and the
      // probe found no sound, probe the default audio rendition and merge
      // what it carries into the probe — the rendition is part of this
      // movie, so the stored probe must say so.
      if (isMaster && info?.video && !(Array.isArray(info.audio) && info.audio.length)) {
        info = await mergeRenditionAudio(info, variants, cand.variantUrl || null, cand.headers || {}, probeTimeoutMs, signal);
        if (signal?.aborted) throw Object.assign(new Error('candidate probing aborted'), { name: 'AbortError' });
      }

      // A DASH→HLS bridge can expose the audio AdaptationSet as a rendition
      // with no video. parseHlsMaster sorts resolution-less renditions last, so
      // an audio-only top variant means the master declares no resolutions at
      // all and every rendition has to be asked before the master is condemned.
      // Adopt the first rendition whose probe carries video. When that variant
      // (or the master) has separate audio renditions the master stays the
      // upstream — the adopted variant is recorded as the chosen rendition
      // and the proxy filters the master to it — because the variant's own
      // media playlist would play silently. Only a master with no rendition
      // groups at all collapses to the variant URL, as before.
      let adoptedVideoVariant = null;
      if (isMaster && (!info || !info.video) && variants.length > 1) {
        for (const variant of variants.slice(0, 1 + MAX_VIDEOLESS_FALLBACK_PROBES)) {
          const fallbackInfo = await probe(variant.url, { headers: cand.headers || {}, timeoutMs: probeTimeoutMs });
          if (signal?.aborted) throw Object.assign(new Error('candidate probing aborted'), { name: 'AbortError' });
          if (fallbackInfo?.video) {
            info = fallbackInfo;
            adoptedVideoVariant = variant;
            break;
          }
        }
        if (adoptedVideoVariant) {
          const hasRenditionAudio = (adoptedVideoVariant.audios || []).length > 0
            || allHlsAudioRenditions(variants).length > 0;
          if (hasRenditionAudio) {
            cand.masterUrl = cand.url;
            cand.variantUrl = adoptedVideoVariant.url;
            if (!(Array.isArray(info.audio) && info.audio.length)) {
              info = await mergeRenditionAudio(info, variants, adoptedVideoVariant.url, cand.headers || {}, probeTimeoutMs, signal);
            }
            log.info('scraper', 'top HLS rendition was audio-only; adopted a video-bearing rendition of the master (audio renditions kept)', {
              url: truncate(cand.url, 120), variant: truncate(adoptedVideoVariant.url, 120), source: cand.sourceId,
            });
          } else {
            cand.url = adoptedVideoVariant.url;
            cand.variants = null;
            log.info('scraper', 'top HLS rendition was audio-only; adopted a video-bearing rendition', {
              url: truncate(cand.url, 120), source: cand.sourceId,
            });
          }
        }
      }

      // ffprobe often reports no length for a chunked or header-capable input,
      // and without one the relay restarts a clean EOF and may repeat the film.
      // The manifest knows the length: a VOD HLS playlist (fetched in
      // expandHlsVariants) or a static DASH MPD (read here, only when needed).
      if (info && !(Number(info.durationSec) > 0)) {
        const manifestSec = isHls
          ? variants[0]?.durationSec
          : (streamKind(cand.url) === 'dash' ? await manifestDurationSec(cand.url, cand.headers || {}, 'dash') : null);
        if (manifestSec > 0) {
          info = { ...info, durationSec: manifestSec };
          log.debug('scraper', 'length taken from the manifest (ffprobe reported none)', { url: truncate(cand.url, 120), seconds: manifestSec });
        }
      }

      // Only a plain file can be judged by its size. A DASH manifest or an HLS
      // playlist is small by design, so those kinds are never size-checked.
      const headerOnly = info && streamKind(cand.url) === 'file' ? headerOnlyReason(info) : null;
      // A movie must carry a picture: an audio-only rendition probes "fine"
      // but can only crash the mandatory `-map 0:v:0` at playback.
      const audioOnly = audioOnlyReason(info);
      cand.probe = info;
      // The master's audio renditions ride along on the candidate: the UI
      // needs them to keep the master (not the silent variant) as the
      // upstream, and the store keeps them for the label/preview fallbacks.
      if (isMaster) {
        cand.masterUrl = cand.masterUrl || cand.url;
        const reference = (cand.variantUrl && variants.find((v) => v.url === cand.variantUrl))
          || variants[0] || null;
        const renditions = reference?.audios?.length ? reference.audios : allHlsAudioRenditions(variants);
        if (renditions.length) {
          cand.audios = renditions;
          cand.audioRenditions = renditions;
        }
      }
      cand.probeMs = Date.now() - t0;
      cand.ok = Boolean(info) && !headerOnly && !audioOnly;
      if (info?.video) {
        cand.height = info.video.height || cand.height;
        cand.width = info.video.width || cand.width;
        cand.fps = info.video.fps;
        cand.codec = info.video.codec;
        cand.quality = cand.height ? `${cand.height}p` : cand.quality;
        // Display form with both dimensions (UI, playlist, web player).
        // `quality` stays the "1080p" key grouping and sorting rely on.
        cand.resolution = formatResolution(cand);
      }
      if (!info) {
        cand.error = 'probe failed (dead mirror, expired token, geo-block or unsupported container)';
        log.warn('scraper', 'candidate rejected by probe', { url: truncate(cand.url, 120), source: cand.sourceId, ms: cand.probeMs });
      } else if (headerOnly) {
        cand.error = headerOnly;
        log.warn('scraper', 'candidate rejected: header only, not the movie', {
          url: truncate(cand.url, 120), source: cand.sourceId, sizeBytes: info.sizeBytes, ms: cand.probeMs,
        });
      } else if (audioOnly) {
        cand.error = audioOnly;
        log.warn('scraper', 'candidate rejected: audio-only rendition with no video stream', {
          url: truncate(cand.url, 120), source: cand.sourceId, ms: cand.probeMs,
        });
      } else {
        log.debug('scraper', 'candidate probed ok', { url: truncate(cand.url, 120), source: cand.sourceId, ms: cand.probeMs });
      }
    }
  });
  await Promise.all(workers);

  // The browser sniffer records every playlist the player requests: the
  // master, the video variant it settled on and the audio rendition, as
  // separate candidates. The variant candidate on its own is a silent
  // upstream (its media playlist holds picture only), so repoint any
  // candidate that *is* a variant of a master in the same list at that
  // master — with the variant recorded as the chosen rendition and the
  // master's (merged) probe supplying the sound. Server-side pickers
  // (recovery, the series scheduler) only ever see this list, so this is
  // where their choice stops being able to go silent.
  const masterByVariantUrl = new Map();
  for (const cand of list) {
    if (!Array.isArray(cand.variants)) continue;
    const masterUrl = cand.masterUrl || cand.url;
    for (const variant of cand.variants) {
      if (variant?.url && !masterByVariantUrl.has(variant.url)) {
        masterByVariantUrl.set(variant.url, { master: cand, variant, masterUrl });
      }
    }
  }
  for (const cand of list) {
    const hit = masterByVariantUrl.get(cand.url);
    if (!hit || hit.master === cand || cand.error === INIT_SEGMENT_ERROR) continue;
    // Only repoint at a master that actually probed playable: if the master
    // probe failed while the variant's succeeded, the silent variant is
    // still the better upstream than a dead master.
    if (!hit.master.probe?.video) continue;
    const ownUrl = cand.url;
    cand.variantUrl = ownUrl;
    cand.masterUrl = hit.masterUrl;
    cand.url = hit.masterUrl;
    cand.variants = hit.master.variants;
    if (hit.variant?.audios?.length) {
      cand.audios = hit.variant.audios;
      cand.audioRenditions = hit.variant.audios;
    }
    if (hit.variant?.height) cand.height = hit.variant.height;
    if (hit.variant?.width) cand.width = hit.variant.width;
    if (hit.variant?.height) cand.quality = `${hit.variant.height}p`;
    if (cand.probe && hit.master.probe) {
      cand.probe = {
        ...cand.probe,
        audio: cand.probe.audio?.length ? cand.probe.audio : (hit.master.probe.audio || []),
        subtitles: cand.probe.subtitles?.length ? cand.probe.subtitles : (hit.master.probe.subtitles || []),
        durationSec: cand.probe.durationSec || hit.master.probe.durationSec,
      };
    } else if (!cand.probe && hit.master.probe) {
      cand.probe = hit.master.probe;
    }
    log.info('scraper', 'candidate was a video-only variant of an HLS master in the same list — repointed at the master (audio renditions kept)', {
      variant: truncate(ownUrl, 120), master: truncate(cand.url, 120), source: cand.sourceId,
    });
  }
  return rankCandidates(list);
}

/** Error shown for an fMP4 init segment candidate. */
const INIT_SEGMENT_ERROR = 'fMP4 init segment — only the file header, not the movie';

/**
 * How many further HLS renditions to probe when the top one has no video
 * (a resolution-less master from a DASH→HLS bridge). Bounded: this loop only
 * exists for the malformed-master case and every probe can take up to 8 s.
 */
const MAX_VIDEOLESS_FALLBACK_PROBES = 3;

/** A complete movie is never this small. */
export const MIN_MOVIE_BYTES = 1024 * 1024;

/**
 * Pure: why a probed plain file is not a movie, or null when it may be one.
 * A header-only fMP4 (ftyp + moov, no samples) probes fine for codecs and
 * resolution, yet the CDN serves the whole "movie" as a few KB. A missing size
 * tells us nothing, so it is not rejected here.
 */
export function headerOnlyReason(info) {
  const size = Number(info?.sizeBytes);
  if (!(size > 0) || size >= MIN_MOVIE_BYTES) return null;
  return `file is only ${size} bytes — a header or init segment, not the movie`;
}

/** Best first: playable → higher resolution → higher bitrate → known source. */
export function rankCandidates(list) {
  return [...list].sort((a, b) => {
    if (Boolean(a.ok) !== Boolean(b.ok)) return a.ok ? -1 : 1;
    const ha = a.height || heightFromQuality(a.quality) || 0;
    const hb = b.height || heightFromQuality(b.quality) || 0;
    if (ha !== hb) return hb - ha;
    const ba = a.probe?.video?.bitrate || a.bandwidth || 0;
    const bb = b.probe?.video?.bitrate || b.bandwidth || 0;
    return bb - ba;
  });
}

/** The resolution a title is picked in when nothing else is asked for: Full HD. */
export const PREFERRED_HEIGHT = 1080;

/** A candidate's height from its fields, probe or quality label (0 when unknown). */
export function candidateHeight(candidate) {
  return Number(candidate?.height) || Number(candidate?.probe?.video?.height) || heightFromQuality(candidate?.quality) || 0;
}

/**
 * The candidate to take when the user does not choose one (an automatic
 * repair, a quick preview): **Full HD first, not higher** — the exact
 * `preferHeight` (1080 unless the stream already had another resolution to
 * keep), else the closest resolution *below* it, and a higher one only when
 * nothing at or under it exists. Among equals the higher bitrate wins; an
 * unknown resolution comes after anything that can be judged. Pass only the
 * candidates that may be used (playable ones, usually).
 */
export function preferredCandidate(list = [], { preferHeight = PREFERRED_HEIGHT } = {}) {
  const target = Number(preferHeight) > 0 ? Number(preferHeight) : PREFERRED_HEIGHT;
  const rank = (candidate) => {
    const height = candidateHeight(candidate);
    if (!height) return [3, 0];
    if (height === target) return [0, 0];
    if (height < target) return [1, target - height];
    return [2, height - target];
  };
  const bitrate = (candidate) => Number(candidate?.probe?.video?.bitrate) || Number(candidate?.bandwidth) || 0;
  return [...(list || [])].filter(Boolean).sort((a, b) => {
    const [ta, da] = rank(a);
    const [tb, db] = rank(b);
    return ta - tb || da - db || bitrate(b) - bitrate(a);
  })[0] || null;
}

export function heightFromQuality(q) {
  const m = /(\d{3,4})/.exec(String(q || ''));
  return m ? Number(m[1]) : null;
}

/**
 * Length in seconds from a manifest the candidate points at: a VOD HLS media
 * playlist or a static DASH MPD. Null when unknown (live, unreachable, or no
 * length in it). Never throws — the length is a hint, not a requirement.
 */
export async function manifestDurationSec(url, headers = {}, kind = null) {
  try {
    const res = await request(url, { headers, allowFailure: true, retries: 0, timeoutMs: 12000 });
    if (!res.ok) return null;
    return kind === 'dash' ? parseDashMediaDuration(res.text) : parseHlsMediaDuration(res.text);
  } catch {
    return null;
  }
}

async function expandHlsVariants(url, headers) {
  try {
    const res = await request(url, { headers, allowFailure: true, retries: 0, timeoutMs: 12000 });
    if (!res.ok) return [];
    const variants = parseHlsMaster(res.text, url);
    if (!variants.length) {
      // A media playlist (segment list, no variant list) is a single variant of
      // itself, which is how a disguised 1080p `playlist.jpg` arrives.
      if (/#EXTINF/.test(String(res.text || ''))) {
        return [{
          url, bandwidth: 0, width: null, height: null, codecs: null, name: null, frameRate: null,
          durationSec: parseHlsMediaDuration(res.text),
        }];
      }
      return [];
    }
    // A master: the top variant is the one probed, so its length is read too.
    variants[0].durationSec = await manifestDurationSec(variants[0].url, headers, 'hls');
    return variants;
  } catch (err) {
    log.warn('scraper', 'could not read HLS master playlist', { error: String(err?.message || err) });
    return [];
  }
}

/** small helper: 'a.b.c' path lookup that tolerates missing levels */
function pickPath(obj, dotted) {
  if (!dotted || !obj) return null;
  return String(dotted).split('.').reduce((acc, key) => (acc == null ? acc : acc[key]), obj);
}

/* test-only exports (also useful for diagnostics in /api/health) */
export { candidateKey, dedupeCandidates, quickConnectProbe };

export default { loadSources, listSources, getSource, searchAll, searchSource, resolveTarget, probeCandidates, rankCandidates, preferredCandidate };
