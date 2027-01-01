/**
 * vu-movie — periodic source check.
 *
 * Every `scraper.sourceCheckIntervalMinutes` (Settings → Scraper, default
 * 15 min) **every** source — enabled or disabled, MovieBox included — is
 * tested once with a query every catalogue answers. The verdict is NOT "does
 * the search list come back": a site can answer its search page (or a JSON
 * catalogue API) and still hand out nothing playable — dead embeds, a player
 * that no longer loads, every mirror 403. So a source counts as good only
 * when a search result actually resolves to a candidate stream that passes
 * the probe (ffprobe sees video, for HLS after expanding the master). See
 * `verifySource` in registry.js for the exact criteria.
 *
 * A verified stream → the source is enabled (a disabled one is switched back
 * on in config); no playable stream → the source is disabled (an enabled one
 * is switched off in config and leaves Search until a later check proves it
 * again). Both verdicts are persisted, one config rewrite per sweep: the
 * Search tab reads `enabled` from the registry, so a source that failed the
 * check must show up there as off, not merely be skipped. Sources in
 * circuit-breaker cooldown are the only ones skipped by a sweep.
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
/**
 * A single source test may take this long before it counts as failed. It
 * covers the search, opening the first result and probing its candidates
 * (the browser layer alone can take 20 s on a slow site).
 */
export const SOURCE_CHECK_TIMEOUT_MS = 120_000;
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

/**
 * Test one source. "ok" means the source handed out a playable stream — a
 * search result that resolved to a candidate which passed the probe — not
 * merely that its search page answered (`registry.verifySource`).
 */
async function probeOne(sourceId) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SOURCE_CHECK_TIMEOUT_MS);
  timeout.unref?.();
  try {
    const outcome = await registry.verifySource(sourceId, SOURCE_CHECK_QUERY, { signal: controller.signal });
    return {
      ok: outcome.ok === true,
      results: outcome.results || 0,
      candidates: outcome.candidates || 0,
      playable: outcome.playable || 0,
      error: outcome.error || null,
    };
  } catch (err) {
    // verifySource rethrows aborts without noting health — record the
    // timeout here so the dashboard shows the failure either way.
    if (err?.name === 'AbortError') {
      registry.noteSourceError(sourceId, 'source check timed out');
      return { ok: false, results: 0, candidates: 0, playable: 0, error: 'source check timed out' };
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Run one sweep over every source (enabled or disabled, plus MovieBox), or
 * probe a single source when `sourceId` is given. A playable stream enables,
 * no playable stream disables. Sources in circuit-breaker cooldown are left
 * alone during a sweep — probing them would defeat the breaker.
 */
export async function checkNow({ sourceId = null, sourceIds = null } = {}) {
  if (running) return { skipped: true, reason: 'a source check is already running' };
  running = true;
  const startedAt = Date.now();
  const result = {
    checked: [], disabled: [], reenabled: [], coolingDown: [], failed: [],
    details: {}, durationMs: 0,
  };
  try {
    // An explicit id (or list of ids) is a manual test: only those sources,
    // and a circuit-breaker cooldown does not stop it (the operator asked).
    const listed = Array.isArray(sourceIds) ? sourceIds.map((id) => String(id || '').trim()).filter(Boolean) : [];
    const manual = Boolean(sourceId) || listed.length > 0;
    let targets;
    // Enablement as the sweep found it: a playable stream enables (below), no
    // playable stream disables. Disabled sources are probed too — that is how
    // they come back.
    const enabledBefore = new Set();
    if (listed.length) {
      targets = [...new Set(listed)];
    } else if (sourceId) {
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
    const toDisable = [];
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
      result.details[id] = outcome;
      if (outcome.ok) {
        // noteHealth already cleared any exclusion; a config-disabled
        // source additionally gets switched back on in config (batched
        // after the pool, one rewrite per sweep).
        if (wasDisabled) toEnable.push(id);
        if (wasAutoDisabled || wasDisabled) {
          result.reenabled.push(id);
          log.info('scraper', `source check: ${id} delivered a playable stream again (${outcome.playable || 0} of ${outcome.candidates || 0} candidate(s)) — back in Search`);
        }
      } else {
        result.failed.push({ sourceId: id, error: outcome.error || 'no playable stream' });
        if (wasDisabled) {
          log.warn('scraper', `source check: ${id} still delivers no playable stream — stays disabled`, { error: outcome.error || undefined });
        } else {
          registry.setSourceAutoDisabled(id, true);
          // MovieBox is not a registry recipe: it has no config entry to flip.
          if (id !== 'moviebox') toDisable.push(id);
          if (!wasAutoDisabled) result.disabled.push(id);
          log.warn('scraper', `source check: ${id} delivered no playable stream — out of Search until it does`, { error: outcome.error || undefined });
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
    if (toEnable.length || toDisable.length) {
      // Both verdicts land in one config rewrite: the sources that answered are
      // switched back on, the ones that delivered nothing are switched off —
      // that is what the Search tab shows as enabled/disabled.
      const enabledAfter = new Set(enabledBefore);
      for (const id of toEnable) enabledAfter.add(id);
      for (const id of toDisable) enabledAfter.delete(id);
      registry.setSourcesEnabled([...enabledAfter]);
      if (toEnable.length) log.info('scraper', `source check: re-enabled in config: ${toEnable.join(',')}`);
      if (toDisable.length) log.info('scraper', `source check: disabled in config: ${toDisable.join(',')}`);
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
