/**
 * Watched → out of the playlist, by itself.
 *
 * A movie (or an episode) that has been **seen** — its play head reached
 * `playlist.watchedPercent` (75 %) of the length — leaves the playlist once
 * it is **no longer playing** (Settings → Playlist → *Remove watched items*,
 * `PLAYLIST_AUTO_REMOVE_WATCHED`, on by default). The stream itself stays in
 * the library; the title goes into the removal history with reason
 * `watched`, so the Watched tab shows it and Search/Discover tag it as seen.
 *
 * How it works
 *   The relay records a play when a session ends (history.recordPlay) and
 *   history.events emits 'play' with the title's viewing summary. When that
 *   summary says *seen*, this module waits a short grace period
 *   (`playlist.autoRemoveWatchedDelaySec`, 60 s) — a box that zaps away and
 *   straight back, or an ffmpeg restart, must not lose the item under the
 *   viewer — and then removes the item if the stream has no live relay
 *   session and is still seen. A play that arrives during the grace period
 *   restarts it. Every episode is its own item, so a season loses only the
 *   episode that was watched; the rest stays.
 */
import { getConfig } from '../core/config.js';
import { errorText, log } from '../core/log.js';
import * as history from './history.js';
import * as playlist from './index.js';
import * as seasonProgress from './season-progress.js';
import * as relay from '../streams/relay.js';

export const DEFAULT_DELAY_SEC = 60;

const state = {
  started: false,
  timers: new Map(),       // streamId → { timer, at, title }
  last: null,              // { at, streamId, title, ok, error }
  counters: { removed: 0, skipped: 0, failures: 0 },
};

let delayOverrideMs = null;
let isPlaying = (streamId) => Boolean(relay.getSession(streamId));

/** Test hook: shorter grace period, fake "still playing" answer. */
export function _configure({ delayMs = null, playing = null } = {}) {
  delayOverrideMs = delayMs;
  isPlaying = playing || ((streamId) => Boolean(relay.getSession(streamId)));
}

export function settings() {
  const cfg = getConfig().playlist || {};
  const delay = Number(cfg.autoRemoveWatchedDelaySec);
  return {
    enabled: cfg.autoRemoveWatched !== false,
    delaySec: Number.isFinite(delay) && delay >= 0 ? Math.min(3600, delay) : DEFAULT_DELAY_SEC,
    watchedPercent: history.watchedPercent(),
  };
}

/** Listen for finished plays; idempotent. Returns whether the option is on right now. */
export function start() {
  if (!state.started) {
    state.started = true;
    history.events.on('play', onPlay);
  }
  return settings().enabled;
}

export function stop() {
  if (state.started) history.events.off('play', onPlay);
  state.started = false;
  for (const entry of state.timers.values()) clearTimeout(entry.timer);
  state.timers.clear();
}

function onPlay({ play, summary } = {}) {
  if (!play?.streamId || !summary?.seen) return;
  schedule(play.streamId, play.title || '');
}

/** Remove this stream's item after the grace period (a new play restarts the wait). */
export function schedule(streamId, title = '') {
  if (!settings().enabled) { state.counters.skipped += 1; return false; }
  const id = String(streamId);
  const existing = state.timers.get(id);
  if (existing) clearTimeout(existing.timer);
  const delay = delayOverrideMs ?? settings().delaySec * 1000;
  const timer = setTimeout(() => { state.timers.delete(id); run(id, title).catch(() => {}); }, delay);
  if (typeof timer.unref === 'function') timer.unref();
  state.timers.set(id, { timer, at: new Date().toISOString(), title });
  return true;
}

async function run(streamId, title) {
  if (!settings().enabled) return null;
  if (isPlaying(streamId)) {
    // Still (or again) on screen: look again after another grace period.
    schedule(streamId, title);
    return null;
  }
  try {
    const entry = (await playlist.entries()).find((candidate) => candidate.streamId === streamId);
    if (!entry) { state.counters.skipped += 1; return null; }
    if (!entry.watch?.seen) { state.counters.skipped += 1; return null; }
    const label = `${entry.stream.title}${entry.stream.year ? ` (${entry.stream.year})` : ''}`;
    const result = await playlist.removeItem(streamId, { reason: 'watched' });
    state.counters.removed += result.removed ? 1 : 0;
    state.last = { at: new Date().toISOString(), streamId, title: label, ok: true, percent: entry.watch.percent, error: null };
    log.info('playlist', `"${label}" watched (${entry.watch.percent}%) — removed from the playlist`, { streamId });
    // A watched episode leaving the Playlist may complete its season: the next
    // season is then loaded in the series' own quality (or, when the series
    // is over, the receiver is told). Fire-and-forget — the removal itself
    // must not wait on the network.
    if (getConfig().playlist.autoNextSeason !== false && entry.group) {
      seasonProgress.checkSeasonComplete({
        show: entry.group.show, season: entry.group.season,
        year: entry.stream.year || null,
        tmdbId: entry.stream.tmdbId || entry.stream.payload?.meta?.tmdbId || null,
        reason: 'watched-removal',
      }).catch((err) => log.warn('playlist', `season progression after "${label}" failed`, { error: errorText(err) }));
    }
    return state.last;
  } catch (err) {
    state.counters.failures += 1;
    state.last = { at: new Date().toISOString(), streamId, title, ok: false, error: errorText(err) };
    log.warn('playlist', `could not remove the watched item ${title || streamId}`, { error: errorText(err) });
    return state.last;
  }
}

/** For the Settings card and GET /api/playlist/autoremove. */
export function status() {
  return {
    ...settings(),
    pending: [...state.timers.entries()].map(([streamId, entry]) => ({ streamId, title: entry.title, at: entry.at })),
    last: state.last,
    counters: { ...state.counters },
  };
}

/** Test hook: run every pending removal now (one pass; a still-playing one is re-scheduled, not re-run). */
export async function _settle() {
  const pending = [...state.timers.entries()];
  state.timers.clear();
  for (const [streamId, entry] of pending) {
    clearTimeout(entry.timer);
    await run(streamId, entry.title).catch(() => {});
  }
}
