/**
 * vu-movie — TVDB (thetvdb.com) series state.
 *
 * Two things the app needs from TVDB that the other metadata providers do
 * not answer reliably:
 *
 *  1. **Is a series still running?** — TVDB's per-series `status` is the
 *     authority ("Continuing" / "Ended" / "Upcoming"), which decides the
 *     season-completion message on the Enigma2 box and the "series
 *     continues / ended" part of the EPG status line.
 *  2. **The complete season/episode list** — the full episode roster per
 *     season, used to tell "this season is finished" from "this season has
 *     episodes we have not seen yet".
 *
 * TVDB API v4 (`api4.thetvdb.com`) needs a bearer token, obtained once with
 * the API key (`POST /v4/auth`). The token is kept in module memory only —
 * a restart re-authenticates, there is no token in the config file.
 *
 * Every call degrades to `{ found: false, error }` instead of throwing: a
 * missing key, a 401/429 or a network failure must never break a bouquet
 * push or a scheduled check — the app then simply runs without the
 * continues/ended fact and says so in the status text.
 */

import { getConfig } from '../core/config.js';
import { log } from '../core/log.js';

const API_BASE = 'https://api4.thetvdb.com/v4';

/** A successful TVDB answer stays valid for an hour (status changes rarely). */
export const STATUS_TTL_MS = 60 * 60 * 1000;

const state = {
  token: null,
  tokenExpiresAt: 0,
  /** seriesId → { at, info } */
  cache: new Map(),
};

export function configured() {
  return Boolean(String(getConfig().metadata?.tvdbApiKey || '').trim());
}

function apiKey() {
  return String(getConfig().metadata?.tvdbApiKey || '').trim();
}

/** Invalidate the cached series info (after the key changes, from tests). */
export function resetCache() {
  state.cache.clear();
  state.token = null;
  state.tokenExpiresAt = 0;
}

async function authToken({ signal = null } = {}) {
  const key = apiKey();
  if (!key) return null;
  const now = Date.now();
  if (state.token && now < state.tokenExpiresAt - 60_000) return state.token;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  timer.unref?.();
  const signalBoth = signal
    ? AbortSignal.any([signal, controller.signal])
    : controller.signal;
  try {
    const res = await fetch(`${API_BASE}/auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apikey: key }),
      signal: signalBoth,
    });
    if (!res.ok) throw new Error(`TVDB auth failed with HTTP ${res.status}`);
    const body = await res.json();
    if (!body?.token) throw new Error('TVDB auth returned no token');
    state.token = body.token;
    state.tokenExpiresAt = now + Math.max(60_000, Number(body.expires) ? Number(body.expires) * 1000 : 3600_000);
    return state.token;
  } finally {
    clearTimeout(timer);
  }
}

async function tvdbGet(path, { signal = null } = {}) {
  const token = await authToken({ signal });
  if (!token) return null;
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}`, accept: 'application/json' },
    signal: signal || AbortSignal.timeout(20_000),
  });
  if (res.status === 401 || res.status === 403) {
    state.token = null;
    state.tokenExpiresAt = 0;
    throw new Error(`TVDB rejected the request (HTTP ${res.status}) — check the TVDB API key`);
  }
  if (res.status === 429) throw new Error('TVDB rate limit hit — the check runs again on the next schedule');
  if (!res.ok) throw new Error(`TVDB ${path} failed with HTTP ${res.status}`);
  return res.json();
}

/** `Continuing` / `Ended` / `Upcoming` → a boolean pair for the status text. */
export function parseStatus(raw) {
  const status = String(raw || '').trim();
  if (!status) return { status: null, ended: null, continued: null };
  const lower = status.toLowerCase();
  const ended = lower === 'ended';
  const continued = lower === 'continuing';
  return { status, ended, continued: continued || null };
}

/**
 * Find a series on TVDB and read its state + full season/episode roster.
 *
 * Resolution order: TMDB id (the ids the app already carries) → IMDb id →
 * title search. Returns:
 *
 *   { found, source, seriesId, name, status, ended, continued,
 *     seasonCount, seasons: [{ season, episodeCount }] }
 *
 * `found: false` with `error` when the key is missing or nothing matched.
 */
export async function seriesState({ tmdbId = null, imdbId = null, title = '', year = null, signal = null, useCache = true } = {}) {
  if (!configured()) return { found: false, error: 'no TVDB API key (Settings → Metadata)' };
  const cacheKey = `${tmdbId ? `tmdb:${tmdbId}` : ''}|${imdbId ? `imdb:${imdbId}` : ''}|${title ? `title:${title}` : ''}|${year || ''}`;
  if (useCache) {
    const hit = state.cache.get(cacheKey);
    if (hit && Date.now() - hit.at < STATUS_TTL_MS) return hit.value;
  }

  let seriesId = null;
  let source = null;
  const errors = [];
  if (tmdbId) {
    try {
      const body = await tvdbGet(`/search/series?tmdb_id=${encodeURIComponent(String(tmdbId))}`, { signal });
      const hit = (body?.data || []).find((entry) => entry?.id) || null;
      if (hit?.id) { seriesId = String(hit.id); source = 'tmdb'; }
      else errors.push('no TVDB series with that TMDB id');
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') throw err;
      errors.push(String(err?.message || err));
    }
  }
  if (seriesId === null && imdbId) {
    try {
      const body = await tvdbGet(`/search/series?imdb_id=${encodeURIComponent(String(imdbId))}`, { signal });
      const hit = (body?.data || []).find((entry) => entry?.id) || null;
      if (hit?.id) { seriesId = String(hit.id); source = 'imdb'; }
      else errors.push('no TVDB series with that IMDb id');
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') throw err;
      errors.push(String(err?.message || err));
    }
  }
  if (seriesId === null && title) {
    try {
      const params = new URLSearchParams({ name: String(title) });
      if (year) params.set('year', String(year));
      const body = await tvdbGet(`/search/series?${params}`, { signal });
      const hits = body?.data || [];
      // Prefer the exact name match; the first hit is the best TVDB has.
      const wanted = String(title).trim().toLowerCase();
      const hit = hits.find((entry) => String(entry?.name || '').trim().toLowerCase() === wanted) || hits[0] || null;
      if (hit?.id) { seriesId = String(hit.id); source = 'title'; }
      else errors.push(`no TVDB series match for "${title}"`);
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') throw err;
      errors.push(String(err?.message || err));
    }
  }
  if (!seriesId) {
    return { found: false, error: errors[0] || 'no TVDB match' };
  }

  try {
    const detail = await tvdbGet(`/series/${seriesId}`, { signal });
    const data = detail?.data || {};
    const parsed = parseStatus(data.status);
    // The complete roster: every episode, paginated. A season counts once
    // per its episodes; seasons with no episodes (a placeholder) are kept
    // with count 0 so "N seasons" matches TVDB's own numbering.
    let episodes = [];
    try {
      episodes = await fetchAllEpisodes(seriesId, signal);
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') throw err;
      errors.push(String(err?.message || err));
    }
    const bySeason = new Map();
    for (const episode of episodes) {
      const season = Number(episode.seasonNumber);
      if (!season) continue;
      if (!bySeason.has(season)) bySeason.set(season, { season, episodeCount: 0 });
      bySeason.get(season).episodeCount += 1;
    }
    const seasons = [...bySeason.values()].sort((a, b) => a.season - b.season);
    const result = {
      found: true,
      source,
      seriesId,
      name: String(data.name || ''),
      status: parsed.status,
      ended: parsed.ended,
      continued: parsed.continued,
      seasonCount: seasons.length,
      seasons,
      errors,
    };
    if (useCache) state.cache.set(cacheKey, { at: Date.now(), value: result });
    return result;
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') throw err;
    return { found: false, error: String(err?.message || err), seriesId };
  }
}

/** Page through /v4/series/{id}/episodes until the end (200 per page). */
async function fetchAllEpisodes(seriesId, signal) {
  const out = [];
  for (let page = 1; page <= 50; page += 1) {
    const body = await tvdbGet(`/series/${seriesId}/episodes?limit=200&page=${page}`, { signal });
    const data = body?.data?.episodes || [];
    out.push(...data);
    if (data.length < 200 || (body?.meta && Number(body.meta.totalPages) <= page)) break;
  }
  return out;
}

/**
 * The one-line series status for the EPG/bouquet description:
 *
 *   continues  → "series continues"
 *   ended      → "series ended"
 *   unknown    → "" (nothing — no TVDB key, or no match)
 */
export function continuesLabel(state) {
  if (!state || !state.found) return '';
  if (state.ended === true) return 'series ended';
  if (state.ended === false || state.continued === true) return 'series continues';
  return '';
}

export default { configured, seriesState, parseStatus, continuesLabel, resetCache };
