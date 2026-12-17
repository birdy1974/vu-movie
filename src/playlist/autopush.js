/**
 * Automatic bouquet push: when the playlist changes, the Enigma2 receiver gets
 * the updated bouquet without anyone pressing **push** (Settings → Enigma2 →
 * *Auto push*, `ENIGMA2_AUTO_PUSH`).
 *
 * How it works
 *   playlist/index.js emits `history.events` 'changed' after every persisted
 *   change that alters what the receiver sees (an item added, removed,
 *   re-ordered, enabled/disabled, another template or subtitle choice, a
 *   deleted stream dropping out). This module listens, waits a few seconds
 *   so a burst of edits (re-ordering five items, ticking three boxes) becomes
 *   one push, then runs the same publication as the button — bouquet + EPG,
 *   serialised with manual pushes. A change that arrives while a push is
 *   running schedules one more push after it, so the box always ends on the
 *   latest list.
 *
 * The links in the bouquet need the LAN base URL. Settings → Application →
 * Base URL when set; otherwise the URL the browser last used to talk to
 * vu-movie (remembered by the API), and at boot — before any request — the
 * first LAN address of this host with the listening port.
 */
import os from 'node:os';
import { getConfig } from '../core/config.js';
import { errorText, log } from '../core/log.js';
import * as history from './history.js';
import * as playlist from './index.js';
import { publishPlaylist } from './publish.js';

/** Seconds a burst of changes is collected before the push (0 = immediately). */
export const DEFAULT_DELAY_SEC = 5;

const state = {
  started: false,
  timer: null,
  running: null,          // the promise of the push in flight
  rerun: false,           // a change came in during a push
  pendingReasons: [],
  lastBaseUrl: '',
  last: null,             // { at, ok, reason, entries, error, via, epg }
  pending: null,          // { at, reasons } while a push is scheduled
  counters: { pushes: 0, failures: 0, skipped: 0 },
};

let publish = publishPlaylist;
let delayOverrideMs = null;

/** Test hook: replace the publication and the debounce. */
export function _configure({ publish: fn = publishPlaylist, delayMs = null } = {}) {
  publish = fn;
  delayOverrideMs = delayMs;
}

export function settings() {
  const cfg = getConfig().enigma2 || {};
  const delay = Number(cfg.autoPushDelaySec);
  return {
    enabled: cfg.autoPush === true,
    delaySec: Number.isFinite(delay) && delay >= 0 ? Math.min(600, delay) : DEFAULT_DELAY_SEC,
  };
}

/** The API tells us which URL the browser used; the bouquet links follow it. */
export function rememberBaseUrl(baseUrl) {
  const value = String(baseUrl || '').replace(/\/$/, '');
  if (/^https?:\/\//i.test(value)) state.lastBaseUrl = value;
}

/** First non-internal IPv4 address of this host — the LAN address a receiver can reach. */
function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const entry of list || []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address;
    }
  }
  return null;
}

/** The base URL a background push uses (see the module note). */
export function baseUrlForPush() {
  const configured = String(getConfig().app?.baseUrl || '').replace(/\/$/, '');
  if (configured) return configured;
  if (state.lastBaseUrl) return state.lastBaseUrl;
  const ip = lanAddress();
  return ip ? `http://${ip}:${getConfig().app?.port || 8080}` : '';
}

/** Listen for playlist changes; idempotent. Returns whether the option is on right now. */
export function start() {
  if (!state.started) {
    state.started = true;
    history.events.on('changed', onChanged);
  }
  return settings().enabled;
}

export function stop() {
  if (state.started) history.events.off('changed', onChanged);
  state.started = false;
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  state.pending = null;
  state.pendingReasons = [];
}

function onChanged(event = {}) {
  schedule(event.reason || 'changed');
}

/**
 * Push after the debounce; several calls collapse into one push. Also what the
 * API uses when a stream was created or deleted outside the playlist routes.
 */
export function schedule(reason = 'changed') {
  if (!settings().enabled) { state.counters.skipped += 1; return false; }
  state.pendingReasons.push(reason);
  if (state.running) { state.rerun = true; return true; }
  const delay = delayOverrideMs ?? settings().delaySec * 1000;
  state.pending = { at: new Date().toISOString(), reasons: [...new Set(state.pendingReasons)] };
  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(() => { state.timer = null; run().catch(() => {}); }, delay);
  if (typeof state.timer.unref === 'function') state.timer.unref();
  return true;
}

/** Push now (no debounce); the returned promise settles with the summary. */
export function pushNow(reason = 'manual') {
  state.pendingReasons.push(reason);
  if (state.timer) { clearTimeout(state.timer); state.timer = null; }
  if (state.running) { state.rerun = true; return state.running.then(() => state.running || state.last); }
  return run();
}

async function run() {
  const reasons = [...new Set(state.pendingReasons)];
  state.pendingReasons = [];
  state.pending = null;
  const reason = reasons.join('+') || 'changed';
  const baseUrl = baseUrlForPush();
  const started = new Date().toISOString();
  const attempt = (async () => {
    if (!baseUrl) {
      const error = 'no base URL for the bouquet links — set Settings → Application → Base URL';
      state.last = { at: started, ok: false, reason, error, entries: 0, via: null, epg: null };
      state.counters.failures += 1;
      log.warn('enigma2', `automatic bouquet push skipped: ${error}`);
      return state.last;
    }
    try {
      // A stream created or deleted outside the playlist routes reaches the
      // list through sync(); do it here so the push sees the latest state.
      await playlist.sync();
      const { built, result, epg } = await publish(baseUrl, { reason: `auto:${reason}` });
      state.last = {
        at: started, ok: result.ok === true, reason, entries: built?.count ?? result.bouquet?.entries ?? 0,
        via: result.transport?.via || result.transport || null, error: result.ok ? null : (result.error || 'push failed'),
        epg: epg ? { state: epg.state, message: epg.message } : null,
      };
      if (result.ok) {
        state.counters.pushes += 1;
        log.info('enigma2', `bouquet auto-pushed (${reason})`, { entries: state.last.entries, via: state.last.via });
      } else {
        state.counters.failures += 1;
        log.warn('enigma2', `automatic bouquet push failed (${reason}) — check Settings → Enigma2`, { error: state.last.error });
      }
    } catch (err) {
      state.counters.failures += 1;
      state.last = { at: started, ok: false, reason, error: errorText(err), entries: 0, via: null, epg: null };
      log.warn('enigma2', `automatic bouquet push failed (${reason})`, { error: errorText(err) });
    }
    return state.last;
  })();
  state.running = attempt;
  try {
    return await attempt;
  } finally {
    state.running = null;
    if (state.rerun) {
      state.rerun = false;
      // Changes arrived mid-push: once more, after the usual pause.
      const delay = delayOverrideMs ?? settings().delaySec * 1000;
      state.pending = { at: new Date().toISOString(), reasons: [...new Set(state.pendingReasons)] };
      state.timer = setTimeout(() => { state.timer = null; run().catch(() => {}); }, delay);
      if (typeof state.timer.unref === 'function') state.timer.unref();
    }
  }
}

/** For the Settings card and GET /api/playlist/autopush. */
export function status() {
  const { enabled, delaySec } = settings();
  return {
    enabled, delaySec, baseUrl: baseUrlForPush() || null,
    running: Boolean(state.running), pending: state.pending, last: state.last, counters: { ...state.counters },
  };
}

/** Test hook: wait for the scheduled/running push to finish. */
export async function _settle() {
  while (state.timer || state.running) {
    if (state.timer) { clearTimeout(state.timer); state.timer = null; await run().catch(() => {}); }
    if (state.running) await state.running.catch(() => {});
  }
  return state.last;
}

export function _reset() {
  stop();
  state.running = null; state.rerun = false; state.last = null; state.lastBaseUrl = '';
  state.counters = { pushes: 0, failures: 0, skipped: 0 };
  publish = publishPlaylist; delayOverrideMs = null;
}
