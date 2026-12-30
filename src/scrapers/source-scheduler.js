/**
 * vu-movie — periodic source check.
 *
 * Every `scraper.sourceCheckIntervalMinutes` (Settings → Scraper, default
 * 15 min) **every** source — enabled or disabled, MovieBox included — is
 * searched once with a query every catalogue answers. The result decides:
 * results → the source is enabled (a disabled one is switched back on in
 * config); no results → the source is disabled (an enabled one leaves
 * Search until a later check revives it). Sources in circuit-breaker
 * cooldown are the only ones skipped by a sweep.
 *
 * The exclusion itself lives in the registry's health bookkeeping
 * (`autoDisabled`); `searchAll` skips such sources and reports why. A search
 * that succeeds through any other path (the manual per-source test) clears
 * the exclusion too, because `noteHealth` resets it on success.
 */

import { errorText, log } from '../core/log.js';
import { getConfig } from '../core/config.js';
import * as registry from './registry.js';

/** One-word query every film catalogue has results for. */
export const SOURCE_CHECK_QUERY = 'the';
/** A single probe may take this long before it counts as failed. */
export const SOURCE_CHECK_TIMEOUT_MS = 60_000;
const MIN_INTERVAL_MS = 60_000;

let timer = null;
let running = false;
/** Test hook: pin the sweep to explicit ids instead of the registry list. */
let targetsOverride = null;
export function _setTargetsForTest(ids) {
  targetsOverride = Array.isArray(ids) ? [...ids] : null;
}
const state = { nextRunAt: null, lastRunAt: null, lastResult: null };

export function settings() {
  const cfg = getConfig().scraper || {};
  return {
    intervalMinutes: Math.max(0, Number(cfg.sourceCheckIntervalMinutes) || 0),
    probeQuery: SOURCE_CHECK_QUERY,
  };
}

/** Probe one source; "ok" means the search came back with at least one result. */
async function probeOne(sourceId) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SOURCE_CHECK_TIMEOUT_MS);
  timeout.unref?.();
  try {
    if (sourceId === 'moviebox') {
      const outcome = await registry.probeMovieBox(SOURCE_CHECK_QUERY, { signal: controller.signal });
      return { ok: outcome.results > 0, results: outcome.results, error: outcome.error };
    }
    const source = registry.getSource(sourceId);
    if (!source) return { ok: false, results: 0, error: 'unknown source' };
    const outcome = await registry.searchSource(source, SOURCE_CHECK_QUERY, {
      signal: controller.signal, detailed: true,
    });
    return { ok: outcome.results.length > 0, results: outcome.results.length, error: outcome.error };
  } catch (err) {
    // searchSource rethrows aborts without noting health — record the
    // timeout here so the dashboard shows the failure either way.
    if (err?.name === 'AbortError') {
      registry.noteSourceError(sourceId, 'source check timed out');
      return { ok: false, results: 0, error: 'source check timed out' };
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Run one sweep over every source (enabled or disabled, plus MovieBox), or
 * probe a single source when `sourceId` is given. Results enable, no
 * results disable. Sources in circuit-breaker cooldown are left alone
 * during a sweep — probing them would defeat the breaker.
 */
export async function checkNow({ sourceId = null } = {}) {
  if (running) return { skipped: true, reason: 'a source check is already running' };
  running = true;
  const startedAt = Date.now();
  const result = {
    checked: [], disabled: [], reenabled: [], coolingDown: [], failed: [],
    durationMs: 0,
  };
  try {
    const manual = Boolean(sourceId);
    let targets;
    // Enablement as the sweep found it: a result enables (below), no result
    // disables. Disabled sources are probed too — that is how they come back.
    const enabledBefore = new Set();
    if (manual) {
      targets = [sourceId];
    } else if (targetsOverride) {
      targets = [...targetsOverride];
    } else {
      targets = registry.listSources().map((s) => s.id);
      targets.push('moviebox');
    }
    for (const s of registry.listSources()) {
      if (s.enabled) enabledBefore.add(s.id);
    }
    const toEnable = [];
    const probe = async (id) => {
      if (!manual && registry.isSourceCoolingDown(id)) {
        result.coolingDown.push(id);
        return;
      }
      const wasAutoDisabled = Boolean(registry.healthOf(id).autoDisabled);
      const wasDisabled = id !== 'moviebox' && !enabledBefore.has(id) && Boolean(registry.getSource(id));
      let outcome;
      try {
        outcome = await probeOne(id);
      } catch (err) {
        outcome = { ok: false, results: 0, error: errorText(err) };
        registry.noteSourceError(id, outcome.error);
      }
      result.checked.push(id);
      if (outcome.ok) {
        // noteHealth already cleared any exclusion; a config-disabled
        // source additionally gets switched back on in config (batched
        // after the pool, one rewrite per sweep).
        if (wasDisabled) toEnable.push(id);
        if (wasAutoDisabled || wasDisabled) {
          result.reenabled.push(id);
          log.info('scraper', `source check: ${id} answers again (${outcome.results} results) — back in Search`);
        }
      } else {
        result.failed.push({ sourceId: id, error: outcome.error || 'no results' });
        if (wasDisabled) {
          log.warn('scraper', `source check: ${id} still gives no results — stays disabled`, { error: outcome.error || undefined });
        } else {
          registry.setSourceAutoDisabled(id, true);
          if (!wasAutoDisabled) result.disabled.push(id);
          log.warn('scraper', `source check: ${id} gave no results — out of Search until it answers again`, { error: outcome.error || undefined });
        }
      }
    };
    const pool = 3;
    let idx = 0;
    await Promise.all(Array.from({ length: Math.min(pool, targets.length) }, async () => {
      while (idx < targets.length) {
        const id = targets[idx++];
        await probe(id);
      }
    }));
    if (toEnable.length) {
      // Disabled sources that answered are switched back on in config.
      registry.setSourcesEnabled([...enabledBefore, ...toEnable]);
      log.info('scraper', `source check: re-enabled in config: ${toEnable.join(',')}`);
    }
    result.durationMs = Date.now() - startedAt;
    state.lastRunAt = new Date().toISOString();
    state.lastResult = {
      checked: result.checked.length,
      disabled: result.disabled,
      reenabled: result.reenabled,
      coolingDown: result.coolingDown,
      durationMs: result.durationMs,
      at: state.lastRunAt,
    };
    log.info('scraper', 'source check sweep finished', {
      checked: result.checked.length,
      disabled: result.disabled.join(',') || 'none',
      reenabled: result.reenabled.join(',') || 'none',
      coolingDown: result.coolingDown.join(',') || 'none',
      durationMs: result.durationMs,
    });
    return result;
  } finally {
    running = false;
  }
}

/** Start (or restart after a Settings save) the periodic source check. */
export function start() {
  stop();
  const { intervalMinutes } = settings();
  if (!(intervalMinutes > 0)) return false;
  const ms = Math.max(MIN_INTERVAL_MS, intervalMinutes * 60_000);
  state.nextRunAt = new Date(Date.now() + ms).toISOString();
  timer = setInterval(() => {
    checkNow().catch((err) => log.warn('scraper', 'source check sweep failed', { error: errorText(err) }));
    state.nextRunAt = new Date(Date.now() + ms).toISOString();
  }, ms);
  timer.unref?.();
  return true;
}

export function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  state.nextRunAt = null;
}

/** Re-read the interval after a Settings save. */
export const reconfigure = () => start();

export function status() {
  const { intervalMinutes } = settings();
  return {
    enabled: intervalMinutes > 0,
    intervalMinutes,
    probeQuery: SOURCE_CHECK_QUERY,
    running,
    nextRunAt: state.nextRunAt,
    lastRunAt: state.lastRunAt,
    lastResult: state.lastResult,
  };
}

export default { settings, start, stop, reconfigure, checkNow, status };
