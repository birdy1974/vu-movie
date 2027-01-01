/**
 * vu-movie — media helpers: hardware detection, probing and the ffmpeg command builder.
 *
 * This file is the technical heart of the project and it is intentionally
 * dependency-free and side-effect-light so it can be unit-tested (test/media.test.js)
 * without a NAS, ffmpeg or a GPU.
 *
 * Hardware notes for the target box (Synology DS918+ — Intel Celeron J3455,
 * Apollo Lake, Intel HD Graphics 500):
 *   - decode: H.264, HEVC 8/10-bit, VP9, VC-1, MPEG-2   (all fine)
 *   - encode: **H.264 only** via VAAPI. HEVC/VP9 encoding does not exist on this
 *     silicon, so "H.265 output" is CPU-only and unusably slow for live streams.
 *   - one live 1080p H.264 encode at a time; the requested target is 8 Mbit/s.
 *
 * The ffmpeg argument list mirrors the command from the requirements, with the
 * corrections documented in docs/MOCKUP.md §5 (framerate handling + fallbacks).
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { log, logError, truncate } from './log.js';
import { getConfig } from './config.js';
import { runtimeFacts, explainMissingFfmpeg } from './runtime.js';

export const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
export const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';
export const HW_CACHE_FILE = process.env.HWACCEL_CACHE
  || path.join(process.env.CONFIG_FILE ? path.dirname(process.env.CONFIG_FILE) : '/config', 'hwaccel.json');

/** Where Debian keeps the VA-API driver modules (iHD_drv_video.so / i965_drv_video.so). */
export const LIBVA_DRIVERS_PATH = process.env.LIBVA_DRIVERS_PATH || '/usr/lib/x86_64-linux-gnu/dri';

/* ------------------------------------------------------------------ tunables */

/**
 * `ffmpeg -version` normally answers in well under a second — but on a NAS that
 * is still booting (cold page cache for ~100 shared libraries, Docker importing
 * the image, Postgres migrating, a busy volume) it can take considerably longer.
 * That is why:
 *   - the ceiling is generous (FFMPEG_PROBE_TIMEOUT_MS, 30 s by default), and
 *   - a timeout is NEVER reported as "ffmpeg is missing", and
 *   - a failed check is retried in the background instead of being cached for a
 *     week (the old behaviour: see docs/SYNO.md → troubleshooting).
 */
const BIN_TIMEOUT_MS = Math.max(2_000, Number(process.env.FFMPEG_PROBE_TIMEOUT_MS || 30_000));
const BIN_RETRIES = Math.max(0, Number(process.env.FFMPEG_PROBE_RETRIES ?? 1));
/** How long to wait before re-checking a *failed* binary probe (self-healing). */
const BIN_RECHECK_MS = Math.max(10_000, Number(process.env.FFMPEG_RECHECK_MS || 60_000));
const VAINFO_TIMEOUT_MS = Math.max(2_000, Number(process.env.VAINFO_TIMEOUT_MS || 15_000));
const SELFTEST_TIMEOUT_MS = Math.max(5_000, Number(process.env.VAAPI_SELFTEST_TIMEOUT_MS || 30_000));
/** A working VAAPI pipeline is worth caching for a week … */
const HW_POSITIVE_TTL_MS = 7 * 24 * 3600 * 1000;
/** … a negative one only for minutes, so a fixed driver/permission is picked up. */
const HW_NEGATIVE_TTL_MS = Math.max(60_000, Number(process.env.HWACCEL_RETRY_MS || 5 * 60 * 1000));

/** Candidate locations, best first — a wrong FFMPEG_PATH must not brick the app. */
const FFMPEG_CANDIDATES = [...new Set([
  process.env.FFMPEG_PATH, '/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg',
].filter(Boolean))];
const FFPROBE_CANDIDATES = [...new Set([
  process.env.FFPROBE_PATH, '/usr/bin/ffprobe', '/usr/local/bin/ffprobe', 'ffprobe',
].filter(Boolean))];

/** Path the app will actually spawn (updated by checkBinaries()). */
let resolvedFfmpeg = FFMPEG;
let resolvedFfprobe = FFPROBE;
export function ffmpegPath() { return resolvedFfmpeg; }
export function ffprobePath() { return resolvedFfprobe; }

/* ------------------------------------------------------------------ *
 * process helpers — every probe is asynchronous: a slow disk may delay the
 * hardware self-test, it must never freeze the HTTP server or the healthcheck.
 * ------------------------------------------------------------------ */

/**
 * Spawn a command, wait for it, never throw and never block the event loop.
 * The result says *why* it failed: ENOENT (missing), EACCES (permission), a
 * timeout (slow/busy disk) or a non-zero exit — those are very different bugs.
 */
export function runCommand(command, args = [], { timeoutMs = 30_000, env = null } = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const base = {
      command, args, ok: false, timedOut: false, code: null, signal: null,
      stdout: '', stderr: '', error: null, elapsedMs: 0, timeoutMs,
    };

    let child;
    try {
      child = spawn(command, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: env ? { ...process.env, ...env } : process.env,
        // Own process group so a timeout can kill the whole tree (see below).
        detached: true,
      });
    } catch (err) {
      resolve({ ...base, error: err, elapsedMs: Date.now() - startedAt });
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let done = false;
    let timer = null;
    const finish = (patch) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve({
        ...base, ...patch, timedOut, stdout, stderr,
        ok: !timedOut && !patch.error && patch.code === 0,
        elapsedMs: Date.now() - startedAt,
      });
    };

    timer = setTimeout(() => {
      timedOut = true;
      // Kill the whole process group and answer right away: a wrapper script
      // (`sh -c …`) can otherwise leave a grandchild holding the stdio pipes
      // open, which delays the 'close' event by however long that grandchild
      // lives — the bug that made a 2 s probe look like a 5 s one.
      try { process.kill(-child.pid, 'SIGKILL'); } catch {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
      finish({ code: null, signal: 'SIGKILL' });
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (d) => { stdout += d; });
    child.stderr?.on('data', (d) => { stderr += d; });
    child.on('error', (error) => finish({ error }));
    child.on('close', (code, signal) => finish({ code, signal }));
  });
}

/** Pure: turn a runCommand() result into an actionable, human-readable reason. */
export function classifyBinaryFailure(result = {}) {
  const {
    command = 'command', error = null, timedOut = false, code = null, stderr = '', timeoutMs = 0,
  } = result;
  if (timedOut) {
    return {
      kind: 'timeout',
      message: `${command} did not answer within ${Math.round(timeoutMs / 1000)} s and was killed — `
        + 'this is a TIMEOUT, not a missing binary (cold/busy disk or an overloaded NAS)',
    };
  }
  if (error?.code === 'ENOENT') return { kind: 'missing', message: `${command} was not found inside the container (ENOENT)` };
  if (error?.code === 'EACCES') return { kind: 'permission', message: `${command} is not executable (EACCES) — check its file mode` };
  if (error) return { kind: 'spawn', message: `${command} could not be started: ${error.message}` };
  const tail = String(stderr).trim().split('\n').slice(-2).join(' | ');
  return { kind: 'exit', message: `${command} exited with ${code}${tail ? `: ${truncate(tail, 200)}` : ''}` };
}

/**
 * The VA-API drivers to try, in order. Pure, so it can be unit-tested.
 *
 * `LIBVA_DRIVER_NAME` from the environment always wins (explicit configuration
 * is respected), iHD is preferred when installed — it is the modern driver — and
 * i965 is the fallback that usually *does* work on Apollo Lake / DS918+ where
 * iHD fails to initialise against Synology's older kernel.
 */
export function libvaDriverCandidates({ env = process.env, driPath = LIBVA_DRIVERS_PATH, exists = fs.existsSync } = {}) {
  const named = String(env.LIBVA_DRIVER_NAME || '').trim();
  const out = [];
  for (const driver of [named, 'iHD', 'i965']) {
    if (!driver || out.includes(driver)) continue;
    if (driver === named || exists(path.join(driPath, `${driver}_drv_video.so`))) out.push(driver);
  }
  return out;
}

/** Environment for an ffmpeg process, pinned to the driver that was proven to work. */
export function ffmpegEnv(hw = null, { env = process.env, driPath = LIBVA_DRIVERS_PATH, exists = fs.existsSync } = {}) {
  const out = { ...env };
  if (hw?.libvaDriver) out.LIBVA_DRIVER_NAME = hw.libvaDriver;
  if (!out.LIBVA_DRIVERS_PATH && exists(driPath)) out.LIBVA_DRIVERS_PATH = driPath;
  return out;
}

/**
 * Pure: may a cached capability file be reused?
 * The important rules (they are what broke on the DS918+):
 *   - a cache entry written while ffmpeg could not be probed is NEVER reused;
 *   - negative results expire in minutes, positive ones in a week;
 *   - a change of device (present/missing) always invalidates.
 */
export function cacheUsable(cached, {
  device, devicePresent, now = Date.now(),
  positiveTtlMs = HW_POSITIVE_TTL_MS, negativeTtlMs = HW_NEGATIVE_TTL_MS,
} = {}) {
  if (!cached || !cached.checkedAt) return { usable: false, why: 'no cached timestamp' };
  const age = now - Date.parse(cached.checkedAt);
  if (!Number.isFinite(age) || age < 0) return { usable: false, why: 'unreadable timestamp' };
  if (cached.device !== device) return { usable: false, why: `cached for a different device (${cached.device})` };
  if (!cached.binaries?.ffmpeg?.ok) return { usable: false, why: 'previous check could not run ffmpeg — never trust that' };
  if (Boolean(cached.devicePresent) !== Boolean(devicePresent)) return { usable: false, why: 'the /dev/dri situation changed' };
  if (age > (cached.available ? positiveTtlMs : negativeTtlMs)) {
    const hours = (age / 3600_000).toFixed(1);
    return { usable: false, why: `${cached.available ? 'positive' : 'negative'} result is ${hours} h old` };
  }
  return { usable: true, why: 'still valid' };
}

/* ------------------------------------------------------------------ *
 * binary / hardware detection
 * ------------------------------------------------------------------ */

let binariesPromise = null;
let binariesValue = null;
let binariesRecheckTimer = null;

/**
 * Are ffmpeg/ffprobe actually present and usable?
 *
 * Asynchronous on purpose: a cold NAS volume can make `ffmpeg -version` take
 * seconds, and the old synchronous version blocked the event loop — which also
 * meant the container answered no healthcheck while it waited.
 *
 * @returns {Promise<{ffmpeg: object, ffprobe: object, checkedAt: string}>}
 */
export function checkBinaries({ force = false } = {}) {
  if (force) {
    clearTimeout(binariesRecheckTimer);
    binariesRecheckTimer = null;
    binariesPromise = null;
  }
  if (!binariesPromise) binariesPromise = checkBinariesNow();
  return binariesPromise;
}

/** Last completed binary check (or null while the very first one is running). */
export function binariesStatus() {
  return binariesValue;
}

async function checkBinariesNow() {
  const ffmpeg = await probeBinary('ffmpeg', FFMPEG_CANDIDATES);
  const ffprobe = await probeBinary('ffprobe', FFPROBE_CANDIDATES);
  if (ffmpeg.ok) resolvedFfmpeg = ffmpeg.path;
  if (ffprobe.ok) resolvedFfprobe = ffprobe.path;

  binariesValue = { ffmpeg, ffprobe, checkedAt: new Date().toISOString() };

  if (ffmpeg.ok) {
    log.info('hwaccel', `ffmpeg: ${ffmpeg.version}`, { path: ffmpeg.path, ms: ffmpeg.elapsedMs });
  } else if (ffmpeg.kind === 'timeout') {
    log.error('hwaccel', 'ffmpeg did not answer in time — this is a TIMEOUT, not a missing binary', {
      timeoutMs: BIN_TIMEOUT_MS, attempts: ffmpeg.attempts, retryInMs: BIN_RECHECK_MS,
    });
  } else if (ffmpeg.kind === 'missing') {
    // Every candidate path was ENOENT. The image cannot be built without
    // ffmpeg, so say where this process really runs instead of only "missing".
    const facts = runtimeFacts();
    log.error('hwaccel', 'ffmpeg is not usable — scanning works, but NOTHING can be streamed or transcoded', {
      error: ffmpeg.error,
      why: explainMissingFfmpeg(facts),
      runtime: { inContainer: facts.inContainer, vuMovieImage: facts.looksLikeVuMovieImage, FFMPEG_PATH: facts.ffmpegPathEnv, PATH: facts.pathDirs.join(':') },
      attempts: ffmpeg.attempts,
    });
  } else {
    log.error('hwaccel', 'ffmpeg is not usable — scanning works, but NOTHING can be streamed or transcoded', {
      error: ffmpeg.error, attempts: ffmpeg.attempts,
    });
  }
  if (!ffprobe.ok) log.warn('hwaccel', 'ffprobe not available — stream probing is limited', { error: ffprobe.error });

  if (!ffmpeg.ok) scheduleBinaryRecheck();
  return binariesValue;
}

/**
 * Pure: which of several failed attempts explains the situation best?
 * Ordered by how much it tells us — a timeout (a real, action-able condition)
 * beats "this path does not exist", which is what the other candidates in the
 * list will report anyway when the configured path is the only real one.
 */
export function pickPrimaryFailure(attempts = []) {
  const priority = ['timeout', 'permission', 'exit', 'spawn', 'missing'];
  return [...attempts].sort((a, b) => priority.indexOf(a.kind) - priority.indexOf(b.kind))[0] || {};
}

/**
 * Try every candidate path for a binary. A candidate that does not exist fails
 * instantly (ENOENT); a timeout is the only slow failure and gets one retry
 * before the next candidate is tried.
 */
async function probeBinary(label, candidates) {
  const attempts = [];
  for (const [index, candidate] of candidates.entries()) {
    const tries = index === 0 ? BIN_RETRIES + 1 : 1;
    for (let attempt = 1; attempt <= tries; attempt += 1) {
      const res = await runCommand(candidate, ['-version'], { timeoutMs: BIN_TIMEOUT_MS });
      if (res.ok) {
        return {
          ok: true, path: candidate, kind: 'ok', attempts,
          version: String(res.stdout).split('\n')[0].trim() || `${label} (no version banner)`,
          elapsedMs: res.elapsedMs,
        };
      }
      const failure = classifyBinaryFailure(res);
      attempts.push({ candidate, attempt, kind: failure.kind, message: failure.message, elapsedMs: res.elapsedMs });
      // A missing / non-executable path cannot start working on a retry → next.
      if (failure.kind === 'missing' || failure.kind === 'permission') break;
    }
  }
  const primary = pickPrimaryFailure(attempts);
  return {
    ok: false,
    kind: primary.kind || 'missing',
    error: primary.message || `${label} not found (tried ${candidates.join(', ')})`,
    attempts,
    elapsedMs: attempts.reduce((sum, a) => sum + (a.elapsedMs || 0), 0),
  };
}

/**
 * A failed ffmpeg probe must never be sticky: it is retried in the background
 * and, when ffmpeg finally answers, hardware detection runs again — without a
 * container restart and without the user clicking anything.
 */
function scheduleBinaryRecheck() {
  clearTimeout(binariesRecheckTimer);
  binariesRecheckTimer = setTimeout(async () => {
    binariesRecheckTimer = null;
    binariesPromise = null;
    try {
      const fresh = await checkBinaries({ force: true });
      if (fresh.ffmpeg.ok) {
        log.info('hwaccel', 'ffmpeg answered on the retry — re-running the hardware detection');
        startDetection(true).catch((err) => logError('hwaccel', 're-detection failed', err));
      }
    } catch (err) {
      logError('hwaccel', 'background ffmpeg re-check failed', err);
    }
  }, BIN_RECHECK_MS);
  binariesRecheckTimer.unref?.();
}

/** Parse `vainfo` output (pure — unit-tested). */
export function parseVainfoOutput(output) {
  const text = String(output || '');
  const profiles = text.split('\n').filter((l) => l.includes('VAProfile'));
  const encode = profiles.filter((l) => l.includes('Enc'));
  return {
    driverVersion: (text.match(/Driver version:\s*(.+)/) || [])[1]?.trim() || 'unknown',
    /** "VAProfileH264High : VAEntrypointEncSlice" → H.264 encoding is possible. */
    h264Encode: /VAProfileH264\w*\s*:\s*VAEntrypoint\w*Enc\w*/.test(text),
    /** HD Graphics 500: decode-only → this stays false and we log that clearly. */
    hevcEncode: /VAProfileHEVC\w*\s*:\s*VAEntrypoint\w*Enc\w*/.test(text),
    h264Decode: /VAProfileH264\w*\s*:\s*VAEntrypointVLD/.test(text),
    hevcDecode: /VAProfileHEVC\w*\s*:\s*VAEntrypointVLD/.test(text),
    encodeProfiles: encode.map((l) => l.trim()),
  };
}

/**
 * Run vainfo with one specific driver. vainfo is only used for *reporting* —
 * the encode self-test below is what decides — so a vainfo failure is recorded
 * and never fatal.
 */
async function runVainfo(device, driver = null) {
  const res = await runCommand('vainfo', ['-d', device], {
    timeoutMs: VAINFO_TIMEOUT_MS,
    env: driver ? { LIBVA_DRIVER_NAME: driver, LIBVA_DRIVERS_PATH } : null,
  });
  const parsed = parseVainfoOutput(res.stdout);
  if (res.ok) return { ok: true, driverName: driver, output: res.stdout, ...parsed };
  const reason = res.timedOut
    ? `vainfo did not answer within ${Math.round(VAINFO_TIMEOUT_MS / 1000)} s`
    : (String(res.stderr).trim().split('\n').slice(-2).join(' | ')
      || String(res.error?.message || `exit ${res.code}`));
  return { ok: false, driverName: driver, output: `${res.stdout}${res.stderr}`, error: reason, ...parsed };
}

/**
 * Self-test the vaapi pipelines. This runs a 2 second encode of a generated test
 * pattern and records WHICH framerate variant works, because the `fps` filter
 * cannot run on VAAPI surfaces on every ffmpeg build:
 *   variant 1 = scale_vaapi=…,fps=N            (exactly the command from the spec)
 *   variant 2 = scale_vaapi=… + -fps_mode cfr -r N   (modern ffmpeg)
 *   variant 3 = scale_vaapi=… + -r N                 (legacy syntax)
 */
async function selfTestVariant(device, variant, driver = null) {
  const filter = variant === 1
    ? 'format=nv12,hwupload,scale_vaapi=w=640:h=360:format=nv12,fps=25'
    : 'format=nv12,hwupload,scale_vaapi=w=640:h=360:format=nv12';
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-init_hw_device', `vaapi=intel:${device}`,
    '-filter_hw_device', 'intel',
    '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25',
    '-t', '2', '-vf', filter,
    '-c:v', 'h264_vaapi', '-b:v', '1000k',
  ];
  if (variant === 1) args.push('-r', '25');
  if (variant === 2) args.push('-fps_mode', 'cfr', '-r', '25');
  if (variant === 3) args.push('-r', '25');
  args.push('-f', 'null', '-');

  const res = await runCommand(ffmpegPath(), args, {
    timeoutMs: SELFTEST_TIMEOUT_MS,
    env: driver ? { LIBVA_DRIVER_NAME: driver, LIBVA_DRIVERS_PATH } : null,
  });
  const stderr = String(res.stderr || '').trim();
  return {
    variant,
    driver,
    ok: res.ok,
    ms: res.elapsedMs,
    error: res.ok
      ? ''
      : (res.timedOut
        ? `timed out after ${Math.round(SELFTEST_TIMEOUT_MS / 1000)} s`
        : (stderr.split('\n').slice(-3).join(' | ') || String(res.error?.message || `exit ${res.code}`))),
  };
}

/** Read the cached capability file; returns null when it is missing or broken. */
function readHwCache() {
  try {
    if (!fs.existsSync(HW_CACHE_FILE)) return null;
    return JSON.parse(fs.readFileSync(HW_CACHE_FILE, 'utf8'));
  } catch (err) {
    log.warn('hwaccel', 'hardware cache unreadable — re-detecting', { error: String(err?.message || err) });
    return null;
  }
}

/**
 * Detect the hardware capability of the machine we run on.
 *
 * Two things this function must get right (they are what broke on the DS918+):
 *   1. a *timeout* while probing ffmpeg is never treated as "ffmpeg missing";
 *   2. every installed VA-API driver is tried (iHD then i965), because iHD fails
 *      to initialise on Apollo Lake with Synology's kernel — the driver that
 *      actually encoded the test pattern is remembered and passed to ffmpeg.
 *
 * Result is cached on disk so the NAS does not re-test on every restart; pass
 * {force:true} to re-run (the Settings page "re-test hardware" button does).
 */
export async function detectHardware({ force = false } = {}) {
  const cfg = getConfig();
  const device = cfg.transcode.device;
  const devicePresent = fs.existsSync(device);

  if (!force) {
    const cached = readHwCache();
    if (cached) {
      const verdict = cacheUsable(cached, { device, devicePresent });
      if (verdict.usable) {
        log.debug('hwaccel', 'using cached hardware capability', {
          checkedAt: cached.checkedAt, available: cached.available, driver: cached.libvaDriver || null,
        });
        return cached;
      }
      log.info('hwaccel', `cached hardware capability ignored — ${verdict.why}`);
    }
  }

  const binaries = await checkBinaries({ force });
  const result = {
    device,
    devicePresent,
    binaries,
    available: false,
    reason: '',
    driver: '',
    driverName: null,
    libvaDriver: null,
    encoder: null,
    h264Encode: false,
    hevcEncode: false,
    h264Decode: false,
    hevcDecode: false,
    fpsVariant: null,
    attempts: [],
    checkedAt: new Date().toISOString(),
    errors: [],
  };

  if (!cfg.transcode.hardware) {
    result.reason = 'hardware acceleration disabled in settings';
    log.warn('hwaccel', result.reason);
  } else if (!binaries.ffmpeg.ok) {
    // The binary check already logged the *real* reason (timeout vs missing) and
    // scheduled a retry, so this stays deliberately vague.
    result.reason = binaries.ffmpeg.kind === 'timeout'
      ? 'ffmpeg did not answer in time (a timeout, not a missing binary) — retrying in the background'
      : `ffmpeg is not usable in the container (${binaries.ffmpeg.error})`;
    log.warn('hwaccel', 'hardware transcoding needs ffmpeg — software path unavailable too until ffmpeg answers', {
      kind: binaries.ffmpeg.kind, attempts: binaries.ffmpeg.attempts,
    });
  } else if (!result.devicePresent) {
    result.reason = `${device} not present — pass /dev/dri into the container (docker-compose devices:)`;
    let driEntries = [];
    try { driEntries = fs.readdirSync('/dev/dri'); } catch { /* no /dev/dri at all */ }
    log.error('hwaccel', result.reason.trim(), {
      device,
      driEntries,
      hint: driEntries.length
        ? 'the host has /dev/dri but not that entry — set VAAPI_DEVICE to one of the entries above'
        : 'the host itself has no /dev/dri — check on the NAS: ls -l /dev/dri (the Intel GPU driver must be loaded)',
    });
  } else {
    const drivers = libvaDriverCandidates();
    if (!drivers.length) {
      log.warn('hwaccel', `no VA-API driver module found in ${LIBVA_DRIVERS_PATH} — letting libva choose`);
      drivers.push(null);
    }
    log.debug('hwaccel', `trying VA-API drivers: ${drivers.map((d) => d || 'libva default').join(' → ')}`);

    let chosen = null;
    for (const driver of drivers) {
      const label = driver || 'libva default';
      const vainfo = await runVainfo(device, driver);
      const attempt = {
        driver: label,
        vainfo: vainfo.ok,
        vainfoError: vainfo.ok ? null : truncate(vainfo.error, 240),
        driverVersion: vainfo.driverVersion,
        fpsVariant: null,
      };

      if (vainfo.ok) {
        log.info('hwaccel', `vaapi (${label}): ${vainfo.driverVersion}`, {
          h264Decode: vainfo.h264Decode, hevcDecode: vainfo.hevcDecode,
          h264Encode: vainfo.h264Encode, hevcEncode: vainfo.hevcEncode,
        });
      } else {
        log.warn('hwaccel', `vainfo failed with ${label} — trying the encoder anyway`, { error: attempt.vainfoError });
        result.errors.push(`vainfo (${label}): ${attempt.vainfoError}`);
      }

      // Pick a framerate variant (only relevant when a fps conversion is requested).
      for (const variant of [1, 2, 3]) {
        const test = await selfTestVariant(device, variant, driver);
        if (test.ok) {
          chosen = { driver, vainfo, variant, ms: test.ms };
          break;
        }
        result.errors.push(`variant ${variant} (${label}): ${truncate(test.error, 240)}`);
        log.warn('hwaccel', `vaapi self-test variant ${variant} failed with ${label}`, { error: truncate(test.error, 200) });
      }
      result.attempts.push(attempt);

      if (chosen) {
        attempt.fpsVariant = chosen.variant;
        break;
      }
      if (drivers.length > 1) {
        log.warn('hwaccel', `${label} cannot encode on this box — trying the next driver`);
      }
    }

    if (chosen) {
      result.available = true;
      result.encoder = 'h264_vaapi';
      result.fpsVariant = chosen.variant;
      result.driverName = chosen.driver;
      result.libvaDriver = chosen.driver;
      result.driver = chosen.vainfo.driverVersion;
      result.h264Encode = chosen.vainfo.h264Encode;
      result.hevcEncode = chosen.vainfo.hevcEncode;
      result.h264Decode = chosen.vainfo.h264Decode;
      result.hevcDecode = chosen.vainfo.hevcDecode;
      log.info('hwaccel', `vaapi self-test ok (variant ${chosen.variant}${chosen.driver ? `, LIBVA_DRIVER_NAME=${chosen.driver}` : ''})`, {
        variantMeaning: chosen.variant === 1
          ? 'fps filter inside the vaapi filter chain'
          : chosen.variant === 2 ? '-fps_mode cfr + -r' : 'legacy -r',
        ms: chosen.ms,
      });
      if (!result.hevcEncode) {
        log.warn('hwaccel', 'HEVC *encoding* is not supported by this GPU (Apollo Lake encodes H.264 only) — H.265 output would be CPU-only');
      }
    } else {
      result.reason = 'no vaapi encode pipeline worked — using software encoding';
      log.error('hwaccel', result.reason, { drivers: result.attempts.map((a) => a.driver), errors: result.errors.slice(-3) });
    }
  }

  try {
    fs.mkdirSync(path.dirname(HW_CACHE_FILE), { recursive: true });
    const payload = {
      ...result,
      /** Written for the humans reading /config/hwaccel.json. */
      note: result.available
        ? `working pipeline: LIBVA_DRIVER_NAME=${result.libvaDriver || '(libva default)'}, fps variant ${result.fpsVariant}`
        : `negative result — re-checked automatically (positive results are cached for 7 days, negative ones for ${Math.round(HW_NEGATIVE_TTL_MS / 60000)} min)`,
    };
    fs.writeFileSync(HW_CACHE_FILE, JSON.stringify(payload, null, 2));
    log.debug('hwaccel', `capability cached in ${HW_CACHE_FILE}`, {
      available: result.available, driver: result.libvaDriver, fpsVariant: result.fpsVariant,
    });
  } catch (err) {
    log.warn('hwaccel', 'could not cache hardware capability', { error: String(err?.message || err) });
  }
  return result;
}

/**
 * Hardware detection state.
 *
 * Detection runs in the background: a full run can take a few seconds (three
 * vaapi self-test encodes) and it must never delay the HTTP server, the
 * healthcheck or a playback request. Callers `await hardware()`; the settings
 * page forces a fresh run.
 */
let hwPromise = null;
let hwValue = null;
let hwStartedAt = 0;

function pendingHardware(reason) {
  return {
    pending: true,
    device: getConfig().transcode.device,
    devicePresent: null,
    binaries: binariesStatus(),
    available: false,
    reason: reason || 'hardware detection is still running — software encoding in the meantime',
    driver: '', driverName: null, libvaDriver: null, encoder: null,
    h264Encode: false, hevcEncode: false, h264Decode: false, hevcDecode: false,
    fpsVariant: null, attempts: [], errors: [],
    checkedAt: new Date(hwStartedAt || Date.now()).toISOString(),
  };
}

/**
 * Start (or reuse) a detection run.
 * @param {boolean} force  run the self-test again instead of using the cache
 * @param {number}  waitMs give up waiting after this many ms and return the
 *                         current state instead — a stream must not hang just
 *                         because the GPU is slow to answer; the next session
 *                         picks up the real result.
 */
export function hardware({ force = false, waitMs = 0 } = {}) {
  if (!hwPromise || force) hwPromise = startDetection(force);
  if (!waitMs) return hwPromise;
  return Promise.race([hwPromise, delay(waitMs).then(() => hardwareStatus())]);
}

/** The settled result — or a `pending` placeholder, never a hang. */
export function hardwareStatus() {
  if (hwValue) return hwValue;
  return pendingHardware(hwStartedAt ? undefined : 'hardware detection has not run yet');
}

/** True while a detection run has neither resolved nor failed. */
export function hardwarePending() {
  return hwStartedAt > 0 && !hwValue;
}

function startDetection(force) {
  hwValue = null;
  hwStartedAt = Date.now();
  return detectHardware({ force })
    .then((result) => { hwValue = result; return result; })
    .catch((err) => {
      logError('hwaccel', 'hardware detection failed', err);
      hwValue = { ...pendingHardware(), pending: false, reason: `hardware detection failed: ${err?.message || err}` };
      return hwValue;
    });
}

const delay = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });

/**
 * Full diagnostic report for the "ffmpeg does not work" class of problems.
 * Every probe is timed, so the answer needs no guessing: which binary answered
 * (and how long it took), what the exited container can see, which VA-API
 * driver actually encodes. Used by GET /api/diagnostics/ffmpeg.
 */
export async function diagnoseFfmpeg({ device = null } = {}) {
  const target = device || getConfig().transcode.device;
  const startedAt = Date.now();
  const binaries = await checkBinaries({ force: true }); // also clears a failed state
  const report = {
    ok: Boolean(binaries.ffmpeg.ok),
    ffmpeg: binaries.ffmpeg,
    ffprobe: binaries.ffprobe,
    searched: { ffmpeg: FFMPEG_CANDIDATES, ffprobe: FFPROBE_CANDIDATES },
    config: {
      FFMPEG_PATH: process.env.FFMPEG_PATH || null,
      device: target,
      LIBVA_DRIVER_NAME: process.env.LIBVA_DRIVER_NAME || null,
      LIBVA_DRIVERS_PATH,
      hardwareEnabled: getConfig().transcode.hardware,
      probeTimeoutMs: BIN_TIMEOUT_MS,
    },
    devicePresent: fs.existsSync(target),
    driEntries: (() => { try { return fs.readdirSync('/dev/dri'); } catch { return []; } })(),
    drivers: [],
    elapsedMs: 0,
    // Where this process runs — the first thing to look at when ffmpeg is
    // missing, because the image itself always has it.
    runtime: runtimeFacts(),
  };

  if (report.ok && report.devicePresent) {
    const drivers = libvaDriverCandidates();
    if (!drivers.length) drivers.push(null); // let libva pick its own default
    for (const driver of drivers) {
      const vainfo = await runVainfo(target, driver);
      const smoke = await selfTestVariant(target, 2, driver);
      report.drivers.push({
        driver: driver || 'libva default',
        vainfo: { ok: vainfo.ok, version: vainfo.driverVersion, error: vainfo.error || null },
        encode: { ok: smoke.ok, ms: smoke.ms ?? null, error: smoke.error || null },
        h264Encode: vainfo.h264Encode,
        hevcEncode: vainfo.hevcEncode,
      });
    }
  }

  report.hardwareOk = report.drivers.some((d) => d.encode.ok);
  report.elapsedMs = Date.now() - startedAt;
  report.hint = report.ok
    ? (report.hardwareOk
      ? 'ffmpeg works and at least one VA-API driver encodes — hardware transcoding is usable'
      : (report.devicePresent
        ? 'ffmpeg works, but no VA-API driver could encode: check /dev/dri permissions and LIBVA_DRIVER_NAME (i965 is the usual fix on Apollo Lake)'
        : `ffmpeg works, but ${target} is not in the container — pass /dev/dri through (docker-compose devices:)`))
    : (binaries.ffmpeg.kind === 'timeout'
      ? `ffmpeg exists but did not answer within ${Math.round(BIN_TIMEOUT_MS / 1000)} s — the NAS is slow right now, the app retries automatically`
      : binaries.ffmpeg.kind === 'missing'
        ? `${binaries.ffmpeg.error} — ${explainMissingFfmpeg(report.runtime)}`
        : String(binaries.ffmpeg.error || 'ffmpeg is not available'));
  return report;
}

/* ------------------------------------------------------------------ *
 * source classification + probing
 * ------------------------------------------------------------------ */

/**
 * An HLS playlist served under a non-media name (`…/1080p/playlist.jpg`). Some
 * CDNs disguise their manifests this way; ffmpeg still reads them as HLS, but
 * its HLS demuxer refuses the matching `.jpg` segments unless told otherwise.
 */
const DISGUISED_MANIFEST_RE = /\/(?:playlist|master|manifest)\.(?:jpe?g|png|gif|webp|bmp|txt|css|js|bin|dat)$/i;

/** fMP4 initialisation segment (`init.mp4`, `init_720.mp4`, `init-1080p.m4s`): header only, never a movie. */
const INIT_SEGMENT_RE = /(?:^|\/)init(?:[-_.][^/]*)?\.(?:mp4|m4s|m4a|m4v|cmfv|cmfa)$/i;

/** True when the URL (query and fragment ignored) names a disguised HLS playlist. */
export function isDisguisedManifestUrl(url) {
  return DISGUISED_MANIFEST_RE.test(String(url || '').split(/[?#]/)[0]);
}

/** True when the URL names an fMP4 init segment — a header that cannot play on its own. */
export function isInitSegmentUrl(url) {
  return INIT_SEGMENT_RE.test(String(url || '').split(/[?#]/)[0]);
}

/**
 * Manifest kind hidden inside a wrapper/proxy query parameter. The field's
 * DASH→HLS bridge looks like `https://worker/?url=https%3A%2F%2Fcdn%2Fv3.m3u8&Policy=…`:
 * its own path has no extension, so the URL must be unwrapped one level to see
 * the real manifest. Null when no nested http(s) URL names a manifest.
 */
export function nestedManifestKind(rawUrl) {
  let parsed;
  try { parsed = new URL(String(rawUrl || '')); } catch { return null; }
  for (const value of parsed.searchParams.values()) {
    if (!/^https?:\/\//i.test(value)) continue;
    const path = value.split('?')[0].toLowerCase();
    if (path.endsWith('.m3u8') || path.includes('.m3u8') || isDisguisedManifestUrl(path)) return 'hls';
    if (path.endsWith('.mpd')) return 'dash';
  }
  return null;
}

/** 'hls' | 'dash' | 'file' — determines how ffmpeg is fed. */
export function streamKind(url) {
  const clean = String(url || '').split('?')[0].toLowerCase();
  if (clean.endsWith('.m3u8') || clean.includes('.m3u8')) return 'hls';
  if (isDisguisedManifestUrl(clean)) return 'hls';
  if (clean.endsWith('.mpd')) return 'dash';
  return nestedManifestKind(url) || 'file';
}

/**
 * What a buffer really is, read from its magic bytes.
 *
 * Used for the direct/seekable link, which passes the CDN's file through
 * untouched: the response used to be typed with whatever the CDN claimed, and
 * a player believes that label. `application/octet-stream` is the common case
 * (VLC then falls back to the extension, so it usually survives), but a
 * Matroska file announced as `video/mp2t` is fatal — the very mis-detection
 * this file's other helpers exist to prevent.
 *
 * Only containers we are confident about are recognised; anything else returns
 * null so the caller keeps the declared type instead of guessing.
 *
 * @param {Buffer} buf first bytes of the file
 * @returns {string|null} a Content-Type, or null when the bytes are unknown
 */
export function sniffMediaType(buf) {
  if (!buf || buf.length < 8) return null;
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/x-matroska';
  if (buf.subarray(4, 8).toString('latin1') === 'ftyp') return 'video/mp4';
  // MPEG-TS: 188-byte packets, so the sync byte repeats at 0 and 188. The
  // second check needs that many bytes; with a shorter buffer the first one
  // has to be enough.
  if (buf[0] === 0x47 && (buf.length < 189 || buf[188] === 0x47)) return 'video/mp2t';
  if (buf.subarray(0, 7).toString('latin1') === '#EXTM3U') return 'application/vnd.apple.mpegurl';
  return null;
}

/**
 * Headers must be a name→value map. A bare list of names — the shape
 * /find/resolve used to hand the UI — carries no values and would otherwise
 * become `0: Referer` / `1: User-Agent` ffmpeg arguments, so it is ignored.
 */
export function headerObject(headers) {
  return headers && typeof headers === 'object' && !Array.isArray(headers) ? headers : {};
}

/** ffmpeg expects all extra headers in one CRLF separated string. */
export function headerArgs(headers = {}) {
  const lines = Object.entries(headerObject(headers))
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}: ${v}`);
  return lines.length ? ['-headers', lines.join('\r\n') + '\r\n'] : [];
}

const URL_TEMPLATE_TOKENS = new Set(['<url>', '{{url}}']);
const OUTPUT_TEMPLATE_TOKENS = new Set(['<output>', '{{output}}']);
const TEMPLATE_CONTAINERS = new Set(['mpegts', 'matroska', 'hls']);

/**
 * Split a command template into argv without invoking a shell. Single/double
 * quotes and backslash escapes are understood; variable expansion, command
 * substitution, globs, redirects and shell operators are deliberately inert.
 */
export function parseFfmpegTemplateTokens(command) {
  const text = String(command ?? '');
  if (text.length > 24000) throw new Error('FFmpeg template is too long (maximum 24,000 characters)');
  const words = [];
  let word = '';
  let started = false;
  let quote = '';

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quote === "'") {
      if (char === "'") quote = '';
      else word += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') { quote = ''; continue; }
      if (char === '\\' && i + 1 < text.length) {
        const next = text[i + 1];
        if (next === '\n') { i += 1; continue; }
        if ('"\\$`'.includes(next)) { word += next; i += 1; continue; }
      }
      word += char;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) { words.push(word); word = ''; started = false; }
    } else if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (char === '\\') {
      if (i + 1 >= text.length) throw new Error('FFmpeg template ends with an unfinished backslash escape');
      if (text[i + 1] === '\n') { i += 1; continue; }
      word += text[i + 1];
      i += 1;
      started = true;
    } else {
      word += char;
      started = true;
    }
  }
  if (quote) throw new Error('FFmpeg template has an unclosed quote');
  if (started) words.push(word);
  return words;
}

function ffmpegTemplateArgs(command) {
  const tokens = parseFfmpegTemplateTokens(command);
  if (tokens.length && /^(?:.*\/)?ffmpeg(?:\.exe)?$/i.test(tokens[0])) tokens.shift();
  else if (tokens.length && !tokens[0].startsWith('-')) {
    throw new Error('Template must start with ffmpeg or an FFmpeg option (shell commands are not supported)');
  }
  return tokens;
}

function lastOptionValue(tokens, flag) {
  const index = tokens.lastIndexOf(flag);
  return index >= 0 ? tokens[index + 1] : null;
}

/** Validate a complete, reusable FFmpeg command template before saving/running it. */
export function validateFfmpegTemplate(command, { container = '' } = {}) {
  const errors = [];
  let args = [];
  try { args = ffmpegTemplateArgs(command); }
  catch (error) { return { ok: false, errors: [error.message], container: null }; }
  if (!args.length) return { ok: false, errors: ['FFmpeg template is empty'], container: null };

  const urlIndexes = args.flatMap((arg, index) => URL_TEMPLATE_TOKENS.has(arg) ? [index] : []);
  if (urlIndexes.length !== 1) errors.push('Use exactly one <url> placeholder as the value of -i');
  const urlIndex = urlIndexes[0] ?? -1;
  if (urlIndex < 1 || args[urlIndex - 1] !== '-i') errors.push('The <url> placeholder must immediately follow -i');

  const outputIndexes = args.flatMap((arg, index) => OUTPUT_TEMPLATE_TOKENS.has(arg) ? [index] : []);
  if (outputIndexes.length > 1) errors.push('Use at most one <output> placeholder');
  const usesOutput = outputIndexes.length === 1;
  const target = args.at(-1);
  if (usesOutput && outputIndexes[0] !== args.length - 1) errors.push('<output> must be the final command argument');
  if (!usesOutput && !['pipe:1', '-'].includes(target)) errors.push('The output must be pipe:1, -, or a final <output> placeholder');

  const format = lastOptionValue(args, '-f');
  if (!format || format.startsWith('-')) errors.push('Set an output format with -f (mpegts, matroska, or hls)');
  else if (!TEMPLATE_CONTAINERS.has(format)) errors.push(`Unsupported outgoing container "${format}"`);
  if (container && format && format !== container) errors.push(`The command uses -f ${format}, but the selected container is ${container}`);
  if (format === 'hls' && !usesOutput) errors.push('HLS templates must end with <output> so segments go to the relay directory');
  if (container === 'hls' && !usesOutput) errors.push('HLS templates must use the final <output> placeholder');

  for (const flag of ['-i', '-f', '-headers', '-user_agent', '-referer']) {
    const index = args.indexOf(flag);
    if (index >= 0 && (!args[index + 1] || args[index + 1].startsWith('-')) && flag !== '-i') {
      errors.push(`${flag} needs a value`);
    }
  }
  return { ok: errors.length === 0, errors, container: format || null };
}

function mergeTemplateHeaders(existing, sourceHeaders) {
  const linesByName = new Map();
  const unparsed = [];
  const addLine = (line, prefer = true) => {
    const text = String(line || '').trimEnd();
    if (!text) return;
    const colon = text.indexOf(':');
    if (colon < 1) { unparsed.push(text); return; }
    const name = text.slice(0, colon).trim();
    if (!name) { unparsed.push(text); return; }
    const key = name.toLowerCase();
    if (prefer || !linesByName.has(key)) linesByName.set(key, text);
  };
  for (const [name, value] of Object.entries(headerObject(sourceHeaders))) {
    if (value !== undefined && value !== null && value !== '') addLine(`${name}: ${value}`, false);
  }
  for (const line of String(existing || '').split(/\r?\n/)) addLine(line, true);
  const result = [...linesByName.values(), ...unparsed].join('\r\n');
  return result ? `${result}\r\n` : '';
}

/**
 * Should this live session read its input at 1x (`-re`)?
 *
 * A relayed stream is watched by real-time players, so ffmpeg must not read a
 * local source (the chunked upstream proxy, a downloaded file) as fast as the
 * disk allows: that floods the client socket and the relay's queue for it, and
 * the picture stalls a few seconds in. `transcode.realtime` is the global
 * switch, `profile.realtime` an optional per-stream override. A template that
 * spells out `-re`/`-readrate`/`-nore` always wins — never inject a second one.
 */
export function realtimePacing(profile = {}) {
  const value = profile?.realtime ?? getConfig().transcode.realtime;
  if (value === false || value === 0) return false;
  return !['false', '0', 'no', 'off'].includes(String(value ?? '').trim().toLowerCase());
}

/**
 * Subtitle encoders that take *bitmap* frames only. A text track (the .srt an
 * item carries) cannot be fed to them: ffmpeg rejects the whole command with
 * "Subtitle encoding currently only possible from text to text or bitmap to
 * bitmap", so the builder must not let a template's DVB/PGS setting swallow the
 * sidecar. See templateSubtitleCodecOf() and the sidecar block below.
 */
const BITMAP_SUBTITLE_CODECS = new Set(['dvbsub', 'dvdsub', 'dvb_teletext', 'hdmv_pgs_subtitle', 'xsub']);

/**
 * Subtitle codecs the Matroska muxer can carry with stream copy (its
 * S_TEXT/S_* codec tag table). Notably absent: MP4's `mov_text` (tx3g —
 * ffmpeg codec id 94213) and the other text formats only the MP4/WebVTT world
 * knows. Copying one of those into Matroska makes ffmpeg refuse the whole
 * file before a single byte is written — "[matroska] Subtitle codec 94213 is
 * not supported" → "Could not write header" — so a `-c:s copy` command needs
 * per-stream re-encode overrides for every track NOT listed here.
 */
export const MATROSKA_SUBTITLE_CODECS = new Set([
  'subrip', 'srt', 'text', 'ssa', 'ass',
  'dvd_subtitle', 'dvb_subtitle', 'hdmv_pgs_subtitle', 'hdmv_text_subtitle',
]);

/**
 * Source subtitle codecs that ARE bitmaps: they can be fed to the DVB bitmap
 * encoder an MPEG-TS/HLS output needs (bitmap-to-bitmap is legal). Everything
 * else (srt, mov_text, ass, …) is text and cannot become a DVB bitmap, so
 * those tracks must not be mapped into an MPEG-TS/HLS encode.
 */
export const BITMAP_SOURCE_SUBTITLE_CODECS = new Set([
  'dvd_subtitle', 'dvb_subtitle', 'hdmv_pgs_subtitle', 'xsub',
]);

/**
 * The authoritative subtitle track list of a probe — or null when the probe
 * cannot vouch for it. A probe that never parsed the stream list (`video`
 * stayed null: ffprobe missing, the fetch cut short, the CDN refusing) can
 * still carry `subtitles: []`, which must NOT be read as "definitely no
 * subtitle tracks": the builder would then drop maps and overrides that the
 * optimistic fallback still provides. `video` being present is the cheap
 * proof that ffprobe actually walked the streams.
 */
export function probeSubtitleList(probe) {
  if (!probe || !probe.video) return null;
  return Array.isArray(probe.subtitles) ? probe.subtitles : [];
}

/**
 * The subtitle codec a template asks for — the value of the last `-c:s[:n]` /
 * `-codec:s` / `-scodec` option in its argv, lower-cased. Empty when the
 * template names no subtitle codec at all (then the muxer default applies).
 */
function templateSubtitleCodecOf(args = []) {
  let codec = '';
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index] || '');
    if (arg === '-scodec' || /^-(?:c|codec):s(?::[0-9]+)?$/.test(arg)) {
      const value = String(args[index + 1] || '').trim().toLowerCase();
      if (value) codec = value;
    }
  }
  return codec;
}

/**
 * The subtitle codec a command pins for EVERY subtitle stream: the last
 * generic `-c:s` / `-codec:s` / `-scodec`, or — when there is none — the last
 * catch-all `-c` / `-codec` (`-c copy` copies subtitles too). Per-stream
 * options (`-c:s:0` …) do not count: they pin one stream only, the generic
 * value still decides the rest.
 */
export function genericSubtitleCodecOf(args = []) {
  let catchAll = '';
  let subtitleSpecific = '';
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index] || '');
    const value = String(args[index + 1] || '').trim().toLowerCase();
    if (!value || value.startsWith('-')) continue;
    if (arg === '-scodec' || /^-(?:c|codec):s$/.test(arg)) subtitleSpecific = value;
    else if (arg === '-c' || arg === '-codec') catchAll = value;
  }
  return subtitleSpecific || catchAll;
}

/**
 * Which subtitle streams of input 0 reach the output, in output order.
 * Reads the `-map` rows: `0:s` maps every source subtitle stream, `0:s:N` one
 * specific stream, a bare `0` every stream of the input. Negative maps, other
 * inputs (`1:…`) and video/audio maps are ignored.
 */
export function mappedSourceSubtitleStreams(args = [], trackCount = 0) {
  const indexes = [];
  const all = () => { for (let k = 0; k < trackCount; k += 1) indexes.push(k); };
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index] || '');
    let spec = null;
    if (arg === '-map') spec = String(args[index + 1] || '');
    else {
      const m = /^-map=(.+)$/.exec(arg);
      if (m) spec = m[1];
    }
    if (spec === null) continue;
    spec = spec.trim().replace(/\?$/, '');
    if (!spec || spec.startsWith('-')) continue;
    if (spec === '0' || spec === '0:s') { all(); continue; }
    const m = /^0:s:(\d+)$/.exec(spec);
    if (m && Number(m[1]) < trackCount) indexes.push(Number(m[1]));
  }
  return indexes;
}

/**
 * Can the sidecar be muxed AFTER the source's subtitle tracks, and at which
 * output subtitle index? That needs the number of source subtitle streams in
 * the output, which is computable only when every subtitle-contributing `-map`
 * row is a form mappedSourceSubtitleStreams() understands (`0`, `0:s`, `0:s?`,
 * `0:s:N`) and blanket rows (`0`, `0:s`, `0:s?`) appear only when the probe
 * vouches for the track count. A row like `0:s:m:language=eng` contributes
 * subtitles the analysis cannot count — then the sidecar stays first (stream 0)
 * rather than tagging a source track by mistake.
 */
function sourceSubtitleMapAnalysis(args, probeSubtitles) {
  let blanket = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index] || '');
    let spec = null;
    if (arg === '-map') spec = String(args[index + 1] || '');
    else {
      const m = /^-map=(.+)$/.exec(arg);
      if (m) spec = m[1];
    }
    if (spec === null) continue;
    spec = spec.trim().replace(/\?$/, '');
    if (!spec || spec.startsWith('-')) continue;
    if (spec === '0' || spec === '0:s') { blanket = true; continue; }
    if (/^0:s:\d+$/.test(spec)) continue;
    if (/^0:s:/.test(spec)) return { reliable: false, count: 0 }; // e.g. 0:s:m:language=eng
    // other rows (0:v…, 0:a…, 0:d?…, 1:…) contribute no source subtitles
  }
  if (blanket && !Array.isArray(probeSubtitles)) return { reliable: false, count: 0 };
  const count = mappedSourceSubtitleStreams(args, Array.isArray(probeSubtitles) ? probeSubtitles.length : 0).length;
  return { reliable: true, count };
}

/**
 * The upstream proxy's loopback HLS playlist route (`/up/<secret>/h`). The
 * objects inside the rewritten playlists use the sibling `/hls/u/<id>` shape,
 * but ffmpeg is handed the playlist route itself as its input URL.
 */
const LOOPBACK_HLS_URL_RE = /\/up\/[\w-]+\/h(?:\?|$)/;

/**
 * Whether a URL alone marks an input as HLS: a real .m3u8, a `?url=` bridge
 * whose nested manifest is HLS, a disguised playlist, or the relay's
 * extensionless loopback proxy route.
 */
function isHlsUrl(url) {
  const clean = String(url || '');
  return LOOPBACK_HLS_URL_RE.test(clean) || streamKind(clean) === 'hls';
}

/**
 * Whether ffmpeg will demux this input as HLS. `source.kind` is the reliable
 * signal (every internal caller passes it), but the proxy's loopback input URL
 * has no .m3u8 extension — it ends in `/up/<secret>/h` — so classify that route
 * explicitly, and fall back to URL sniffing (incl. ?url= bridge playlists) for
 * callers that only have a URL.
 */
function isHlsInput(source) {
  if (source?.kind === 'hls') return true;
  return isHlsUrl(source?.url);
}

/**
 * Render a template to an argv list. Source URLs and private request headers are
 * inserted as individual argv values, never interpolated into shell text.
 */
export function buildFfmpegTemplateArgs({ template, source, profile = {}, mode = 'live', output = { target: 'pipe:1' }, ffmpegVersion } = {}) {
  const container = output.container || profile.container || 'mpegts';
  const validation = validateFfmpegTemplate(template, { container });
  if (!validation.ok) {
    const error = new Error(validation.errors.join('; '));
    error.status = 422;
    error.details = validation.errors;
    throw error;
  }
  if (!source?.url) {
    const error = new Error('FFmpeg template needs a resolved source URL');
    error.status = 422;
    throw error;
  }

  const tokens = ffmpegTemplateArgs(template);
  const urlMarker = tokens.findIndex((arg) => URL_TEMPLATE_TOKENS.has(arg));
  const target = output.target || 'pipe:1';
  const args = tokens.map((arg) => URL_TEMPLATE_TOKENS.has(arg) ? String(source.url)
    : OUTPUT_TEMPLATE_TOKENS.has(arg) ? String(target) : arg);
  let inputIndex = urlMarker - 1;
  const isHttp = /^https?:/i.test(String(source.url));
  const prefix = [];
  const hasOption = (flag) => args.includes(flag);
  const addInputOption = (flag, value = null, when = true) => {
    if (!when || hasOption(flag)) return;
    prefix.push(flag);
    if (value !== null) prefix.push(value);
  };

  addInputOption('-hide_banner');
  addInputOption('-nostdin');
  addInputOption('-loglevel', process.env.FFMPEG_LOGLEVEL || 'warning');
  // The HLS demuxer owns playlist reloads and reads every playlist/segment
  // response as a finite body that must end cleanly. -reconnect_at_eof (together
  // with -reconnect_streamed) makes the HTTP layer reconnect at that normal EOF,
  // so the demuxer never sees the end of the playlist and re-fetches the same
  // m3u8 in a tight loop instead of opening one segment. HLS keeps the other
  // reconnect flags: -reconnect alone only fires on premature cuts, never on a
  // complete response.
  const hlsInput = isHlsInput(source);
  if (isHttp) {
    addInputOption('-fflags', '+genpts+discardcorrupt');
    addInputOption('-err_detect', 'ignore_err');
    addInputOption('-reconnect', '1');
    addInputOption('-reconnect_at_eof', '1', !hlsInput);
    addInputOption('-reconnect_streamed', '1');
    addInputOption('-reconnect_delay_max', '5');
    addInputOption('-rw_timeout', '10000000');
    // The proxy rewrites every HLS object to an extensionless /up/<secret>/hls/u/<id>
    // URL; ffmpeg 5.1's HLS demuxer rejects those in test_segment() unless its
    // extension enforcement is switched off. The option exists ONLY on 5.1.x and
    // is a fatal unknown option on 4.x/6.x, so the version check is mandatory
    // (see hlsExtensionPickyArgs).
    addInputOption('-extension_picky', '0',
      hlsInput && ffmpegSupportsHlsExtensionPicky(ffmpegVersion));
    if (mode === 'live') {
      addInputOption('-analyzeduration', '1000000');
      addInputOption('-probesize', '1000000');
      addInputOption('-live_start_index', '-3', hlsInput);
      // Live playback is paced to the source's native rate. Without it the
      // relay pushes the movie at many times real time into a player that can
      // only drain 1x, and that player's queue in the relay grows without end.
      const paced = hasOption('-re') || hasOption('-readrate') || hasOption('-nore');
      addInputOption('-re', null, realtimePacing(profile) && !paced);
    }

    const headers = headerObject(source.headers);
    const headerIndex = args.findIndex((arg, index) => arg === '-headers' && index < inputIndex);
    const explicitUserAgent = args.slice(0, inputIndex).includes('-user_agent');
    const explicitReferer = args.slice(0, inputIndex).includes('-referer');
    const automaticHeaders = { ...headers };
    if (explicitUserAgent) {
      for (const key of Object.keys(automaticHeaders)) if (key.toLowerCase() === 'user-agent') delete automaticHeaders[key];
    }
    if (explicitReferer) {
      for (const key of Object.keys(automaticHeaders)) if (key.toLowerCase() === 'referer') delete automaticHeaders[key];
    }
    if (headerIndex >= 0 && headerIndex + 1 < inputIndex) {
      args[headerIndex + 1] = mergeTemplateHeaders(args[headerIndex + 1], automaticHeaders);
    } else {
      prefix.push(...headerArgs(automaticHeaders));
    }
    const existingHeadersText = headerIndex >= 0 ? String(args[headerIndex + 1] || '') : '';
    const hasUserAgentHeader = /(?:^|\r?\n)\s*user-agent\s*:/i.test(existingHeadersText)
      || Object.keys(automaticHeaders).some((key) => key.toLowerCase() === 'user-agent' && automaticHeaders[key]);
    if (!explicitUserAgent && !hasUserAgentHeader) {
      const userAgent = Object.entries(headers).find(([key]) => key.toLowerCase() === 'user-agent')?.[1]
        || getConfig().scraper.userAgent;
      prefix.push('-user_agent', String(userAgent));
    }
  }
  args.splice(inputIndex, 0, ...prefix);

  // --- the subtitle attached to this playlist item --------------------------
  // A template is written by hand in the editor and knows nothing about the
  // .srt the operator attached per item, so the subtitle used to be dropped
  // here: the Matroska (and .ts.enigma2) output carried video + audio only and
  // the box had nothing to show. Insert the sidecar as an input and map it as
  // a subtitle stream — AFTER the template's own subtitle maps, so it reads as
  // the operator's extra track, whenever the output's subtitle count is
  // computable; before them (stream 0) when it is not.
  const sidecarSubtitlePath = profile.subtitles === 'soft' && profile.subtitlePath && fs.existsSync(profile.subtitlePath)
    ? profile.subtitlePath
    : null;
  const templateProbeSubtitles = Array.isArray(source?.subtitles) ? source.subtitles : null;
  let sidecarMapped = false;
  let sidecarAfterSources = false;
  let sidecarSubtitleIndex = 0;
  if (sidecarSubtitlePath) {
    // Any map that reads input 1 (`-map 1`, `-map 1:s:0?`, `-map 1,0`) means
    // the template already owns a second input — inserting ours would shift it.
    const mapsSecondInput = args.some((arg, index) => (arg === '-map' && /^1(?::|,|$)/.test(String(args[index + 1] || '')))
      || /^-map[= ]1(?::|,|$)/.test(arg));
    // A template that says -sn drops subtitles on purpose: the operator's
    // command wins, but the session log says so (see subtitleSessionNotes)
    // instead of silently ignoring the attachment.
    const dropsSubs = args.some((arg) => arg === '-sn');
    if (!mapsSecondInput && !dropsSubs && container === 'matroska') {
      // The URL token sits right behind the '-i' that precedes it; everything
      // the prefix added in front of it is already part of `args`.
      const urlTokenIndex = inputIndex + prefix.length + 1;
      // A template that maps nothing at all relies on ffmpeg picking the
      // source's video and audio automatically — and *one* `-map` row switches
      // that off completely. Mapping only the sidecar therefore produced a
      // subtitle-only file (video and audio gone: the player shows nothing), so
      // a template without its own -map rows gets the main streams mapped next
      // to the sidecar. A template that maps its own streams is left exactly as
      // it is: only the sidecar row is added to them.
      const mapsOwnStreams = args.some((arg) => arg === '-map' || /^-map[=:]/.test(arg));
      const analysis = mapsOwnStreams ? sourceSubtitleMapAnalysis(args, templateProbeSubtitles) : { reliable: true, count: 0 };
      sidecarAfterSources = mapsOwnStreams && analysis.reliable;
      sidecarSubtitleIndex = mapsOwnStreams ? analysis.count : 0;
      sidecarMapped = true;
      if (!mapsOwnStreams) {
        args.splice(urlTokenIndex + 1, 0, '-i', String(sidecarSubtitlePath),
          '-map', '0:v:0', '-map', '0:a?', '-map', '1:s:0?');
      } else {
        args.splice(urlTokenIndex + 1, 0, '-i', String(sidecarSubtitlePath));
        if (sidecarAfterSources) {
          // Append the sidecar map behind the template's last -map row: the
          // order of the -map rows is the output track order.
          let lastMap = -1;
          for (let i = 0; i < args.length; i += 1) {
            if (args[i] === '-map') lastMap = i;
            else if (/^-map=/.test(String(args[i] || ''))) lastMap = i;
          }
          const after = args[lastMap] === '-map' ? lastMap + 2 : lastMap + 1;
          args.splice(after, 0, '-map', '1:s:0?');
        } else {
          // The sidecar stays first: right behind the URL token, in front of
          // the template's own maps, so it is subtitle stream 0.
          args.splice(urlTokenIndex + 1, 0, '-map', '1:s:0?');
        }
      }
      const outputIndex = args.length - 1;
      const subtitleOutput = [];
      // The sidecar is a text track. A template that codes subtitles to a bitmap
      // format (DVB, PGS) makes ffmpeg refuse the whole command — "Subtitle
      // encoding currently only possible from text to text or bitmap to bitmap"
      // — so the sidecar keeps a text codec unless the template pins one that
      // text can be written in (copy, subrip, ass, …).
      const templateSubtitleCodec = templateSubtitleCodecOf(args);
      if (!templateSubtitleCodec || BITMAP_SUBTITLE_CODECS.has(templateSubtitleCodec)) {
        subtitleOutput.push(`-c:s:${sidecarSubtitleIndex}`, 'srt');
      }
      if (!args.some((arg) => arg.startsWith('-disposition'))) {
        // The attached subtitle is THE default track: copied source tracks keep
        // the default flag they carried in the source, which leaves two default
        // tracks and players pick one — often a partial source track instead of
        // the attachment. Clear the flag on every subtitle stream, then flag
        // the sidecar at its own index.
        subtitleOutput.push('-disposition:s', '-default', `-disposition:s:${sidecarSubtitleIndex}`, 'default');
      }
      const language = String(profile.subtitleLanguage || '').trim();
      if (language && !args.some((arg) => arg.startsWith('-metadata:s:s'))) {
        subtitleOutput.push(`-metadata:s:s:${sidecarSubtitleIndex}`, `language=${language}`);
      }
      if (subtitleOutput.length) args.splice(outputIndex, 0, ...subtitleOutput);
    }
  }

  // --- source subtitle tracks the Matroska muxer cannot copy --------------
  // `-c:s copy` (or a catch-all `-c copy`) passes every mapped subtitle
  // stream through unchanged — except that Matroska has no packet format for
  // some of them. MP4 sources carrying mov_text (tx3g, codec id 94213) tracks
  // are the ones that hit this in the wild: the muxer refuses the whole file
  // ("Subtitle codec 94213 is not supported" → "Could not write header")
  // before a single byte is written, and the relay burned its whole restart
  // budget on a failure no restart can fix. When the probe knows the source's
  // subtitle codecs, every track the muxer cannot carry gets a per-stream
  // re-encode to srt instead (text→text is legal); every track it CAN carry
  // stays on copy, so ASS styling and PGS bitmaps are untouched.
  if (container === 'matroska' && templateProbeSubtitles?.length && genericSubtitleCodecOf(args) === 'copy') {
    let mapped = mappedSourceSubtitleStreams(args, templateProbeSubtitles.length);
    // No -map rows at all: ffmpeg's automatic stream selection takes at most
    // ONE subtitle stream (the first) — with copy, the same restriction hits
    // that one, so treat it as subtitle output stream 0.
    if (!mapped.length && !sidecarMapped && !args.includes('-sn')
      && !args.some((arg) => arg === '-map' || /^-map[=:]/.test(String(arg)))) {
      mapped = [0];
    }
    const inserts = [];
    // Source tracks keep their output positions: 0… when the sidecar is muxed
    // last, 1… when it is muxed first.
    let outPos = sidecarMapped && !sidecarAfterSources ? 1 : 0;
    for (const srcIndex of mapped) {
      const codec = String(templateProbeSubtitles[srcIndex]?.codec || '').toLowerCase();
      // An explicit per-stream setting by the operator always wins.
      if (codec && !MATROSKA_SUBTITLE_CODECS.has(codec) && !args.includes(`-c:s:${outPos}`)) {
        inserts.push(`-c:s:${outPos}`, 'srt');
      }
      outPos += 1;
    }
    if (inserts.length) args.splice(args.length - 1, 0, ...inserts);
  }

  // --- never drop audio silently ----------------------------------------
  // A hand-written template that curates its own `-map` rows (say `-map 0:v:0`
  // plus the operator's subtitle map) used to lose audio whenever the author
  // forgot to also write `-map 0:a?`: the muxed output then carried video +
  // subtitle but no audio track, and the receiver played in silence — the
  // symptom reads as "still no audio / sound" while the picture is fine. The
  // guided builder always maps `-map 0:a?`, so the template path gets the same
  // safety: when the template selects video but no audio and has not opted out
  // (`-an`), audio is mapped automatically. A map of the whole input
  // (`-map 0`, `-map 0:1`, `-map 0,1`) is assumed to already include audio and
  // is left alone, as is any template that maps audio explicitly (incl. from a
  // second input).
  {
    const hasAn = args.includes('-an');
    let mapsVideo = false;
    let mapsAudio = false;
    let mapsWholeInput0 = false;
    for (let i = 0; i < args.length; i += 1) {
      let spec = null;
      if (args[i] === '-map') spec = String(args[i + 1] || '');
      else if (/^-map[=:]/.test(args[i])) spec = args[i].replace(/^-map[=:]/, '');
      if (spec === null) continue;
      const s = spec.trim();
      if (/^0:a/i.test(s)) mapsAudio = true;
      else if (/^0:v/i.test(s)) mapsVideo = true;
      else if (/^0(:[0-9]+)?$/i.test(s) || /^0,/i.test(s) || /,0(,|$)/i.test(s)) mapsWholeInput0 = true;
    }
    if (mapsVideo && !mapsAudio && !mapsWholeInput0 && !hasAn) {
      // Splice ahead of the output target (always the last argv) so the map is
      // not orphaned after it — the same slot the subtitle/header logic uses.
      args.splice(args.length - 1, 0, '-map', '0:a?');
    }
  }

  if (mode === 'live') {
    const outputIndex = args.length - 1;
    const progress = [];
    if (!args.includes('-progress')) progress.push('-progress', 'pipe:2');
    if (!args.includes('-nostats')) progress.push('-nostats');
    args.splice(outputIndex, 0, ...progress);
  }
  return args;
}

export function buildFfprobeArgs(url, { headers = {}, timeoutMs = 20000, ffmpegVersion } = {}) {
  const h = headerObject(headers);
  return [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format', '-show_streams',
    '-rw_timeout', String(timeoutMs * 1000),
    '-user_agent', h['User-Agent'] || getConfig().scraper.userAgent,
    ...headerArgs(h),
    ...hlsExtensionPickyArgs(url, ffmpegVersion),
    url,
  ];
}

/**
 * major/minor from an `ffmpeg -version` banner
 * (`ffmpeg version 5.1.9-0+deb12u1 Copyright …` → { major: 5, minor: 1 });
 * null for anything that does not start with a numbered release banner.
 */
export function parseFfmpegVersion(banner) {
  const match = String(banner || '').match(/^ffmpeg version (\d+)\.(\d+)(?:\.(\d+))?/);
  return match ? { major: Number(match[1]), minor: Number(match[2]) } : null;
}

/** Banner of the ffmpeg binary the app will actually spawn, once probed. */
function currentFfmpegBanner() {
  const ffmpeg = binariesStatus()?.ffmpeg;
  return ffmpeg?.ok ? ffmpeg.version : null;
}

/**
 * Whether this ffmpeg build's HLS demuxer carries the 5.1-era extension
 * enforcement (`extension_picky` + `allowed_segment_extensions`). Both
 * options existed ONLY in the 5.1.x line: they are absent in 5.0 and earlier
 * and were removed again in 6.0 (verified against the
 * n5.0/n5.1.9/n6.1.2/n7.0.2 source and 4.2.2/7.0.2 binaries, where either
 * option exits with "Unrecognized option" before the input is opened). They
 * must therefore never be sent to other builds. An unparseable banner fails
 * closed (omit): the deployed 5.1.9 Debian banner is always parseable, while
 * the unparseable cases are static/nightly builds that do not have them.
 */
export function ffmpegSupportsHlsExtensionPicky(banner = currentFfmpegBanner()) {
  const version = parseFfmpegVersion(banner);
  return Boolean(version && version.major === 5 && version.minor >= 1);
}

/**
 * Input option that lets an ffmpeg 5.1.x HLS demuxer open extensionless
 * segment URLs. The upstream proxy rewrites every playlist object — variants,
 * segments, keys, init sections — to `/up/<secret>/hls/u/<id>` names without a
 * file extension. 5.1's test_segment() runs TWO extension checks while a
 * playlist is opened:
 *
 *   1. the segment URL must be in `allowed_segment_extensions`;
 *   2. once the first segment has been probed, the URL extension must also
 *      match the *probed format's own* extensions (an fMP4 segment probes as
 *      mov/mp4, so an extensionless URL fails with "detected format mov,mp4…
 *      mismatches allowed extensions").
 *
 * `-allowed_segment_extensions ALL` only disarms check 1; check 2 still
 * rejected every proxied fMP4 segment. `-extension_picky 0` is the master
 * switch at the top of test_segment() and disarms both. Disguised `.jpg`
 * playlists hit the same code, which is why every HLS input (not only the
 * loopback proxy route) is covered. Returns [] for non-HLS inputs and for
 * ffmpeg builds without the option (4.x, 6.x, 7.x), where the checks do not
 * exist either.
 */
export function hlsExtensionPickyArgs(url, banner = currentFfmpegBanner()) {
  if (!isHlsUrl(url) || !ffmpegSupportsHlsExtensionPicky(banner)) return [];
  return ['-extension_picky', '0'];
}

export function parseFps(value) {
  if (!value) return null;
  const [num, den] = String(value).split('/').map(Number);
  if (!den) return num || null;
  const fps = num / den;
  return Number.isFinite(fps) ? Math.round(fps * 1000) / 1000 : null;
}

/** Normalise the raw ffprobe JSON into what the UI and the profile builder need. */
export function parseProbeJson(json) {
  if (!json) return null;
  const streams = Array.isArray(json.streams) ? json.streams : [];
  const video = streams.find((s) => s.codec_type === 'video');
  const audios = streams.filter((s) => s.codec_type === 'audio');
  const subs = streams.filter((s) => s.codec_type === 'subtitle');
  const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
  return {
    container: json.format?.format_name || null,
    durationSec: num(json.format?.duration),
    sizeBytes: num(json.format?.size),
    bitrate: num(json.format?.bit_rate),
    video: video ? {
      codec: video.codec_name,
      profile: video.profile || null,
      width: num(video.width),
      height: num(video.height),
      fps: parseFps(video.r_frame_rate || video.avg_frame_rate),
      // frames ÷ duration — the rate to compare subtitle timings against
      // (r_frame_rate is the nominal base and reads 1000/90000 on VFR input).
      avgFps: parseFps(video.avg_frame_rate),
      pixFmt: video.pix_fmt || null,
      bitrate: num(video.bit_rate),
      hdr: /bt2020|smpte2084|arib-std-b67/i.test(String(video.color_transfer || '')),
      interlaced: /interlaced/i.test(String(video.field_order || '')),
    } : null,
    audio: audios.map((a) => ({
      index: a.index,
      codec: a.codec_name,
      channels: num(a.channels),
      channelLayout: a.channel_layout || null,
      bitrate: num(a.bit_rate),
      language: a.tags?.language || null,
      title: a.tags?.title || null,
    })),
    subtitles: subs.map((s) => ({ index: s.index, codec: s.codec_name, language: s.tags?.language || null })),
    raw: json,
  };
}

/**
 * Pure: why a successfully probed input is not a playable movie, or null when
 * it may be one. ffprobe "succeeds" on an audio-only HLS rendition — a
 * DASH→HLS bridge that exposes the audio AdaptationSet as its only variant —
 * and reports audio (or subtitle) tracks with no video stream. Every builder
 * maps `0:v:0` mandatorily, so such an input can only die at playback with
 * `Stream map '0:v:0' matches no streams`. Rejecting it at probe time lets
 * ranking, the playlist check and stream recovery treat it as unplayable, so
 * auto-repair reaches a mirror that actually carries the picture.
 *
 * A probe that found neither video nor audio is left alone: an ambiguous or
 * partial probe is not proof of an audio-only rendition, and probing being
 * unable to decide must keep failing open like any other probe miss.
 */
export function audioOnlyReason(info) {
  if (!info || info.video) return null;
  const tracks = (Array.isArray(info.audio) ? info.audio.length : 0)
    + (Array.isArray(info.subtitles) ? info.subtitles.length : 0);
  return tracks > 0 ? 'probe found no video stream — an audio-only rendition, not the movie' : null;
}

/** Run ffprobe; returns null (and logs why) on failure instead of throwing. */
export async function probe(url, { headers = {}, timeoutMs = 20000 } = {}) {
  const binaries = await checkBinaries();
  if (!binaries.ffprobe.ok) return null;
  const args = buildFfprobeArgs(url, { headers, timeoutMs });
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(ffprobePath(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      log.warn('resolver', `ffprobe timed out after ${timeoutMs} ms`, { url: truncate(url, 120) });
      child.kill('SIGKILL');
    }, timeoutMs + 2000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (error) => {
      clearTimeout(timer);
      logError('resolver', 'ffprobe could not be started', error);
      resolve(null);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const ms = Date.now() - started;
      if (code !== 0) {
        log.warn('resolver', 'ffprobe failed for candidate', {
          code, ms, url: truncate(url, 140), stderr: truncate(err.trim().split('\n').slice(-2).join(' | '), 200),
        });
        return resolve(null);
      }
      try {
        const info = parseProbeJson(JSON.parse(out));
        log.debug('resolver', 'probe ok', {
          url: truncate(url, 90), ms,
          video: info.video ? `${info.video.codec} ${info.video.width}x${info.video.height}@${info.video.fps}` : 'none',
          audio: info.audio.length, subs: info.subtitles.length,
        });
        resolve(info);
      } catch (error) {
        logError('resolver', 'could not parse ffprobe output', error, { url: truncate(url, 120) });
        resolve(null);
      }
    });
  });
}

/** HLS attribute list (`KEY="value",KEY=value`) → plain object. */
function parseHlsAttrs(line) {
  const attrs = {};
  const colon = line.indexOf(':');
  const body = colon >= 0 ? line.slice(colon + 1) : line;
  for (const m of body.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) {
    attrs[m[1]] = m[2].replace(/^"|"$/g, '');
  }
  return attrs;
}

function resolveHlsUri(uri, baseUrl) {
  try { return new URL(uri, baseUrl).toString(); } catch { return uri; }
}

/**
 * Parse an HLS master playlist into variant streams (pure, unit-tested).
 *
 * A master can carry the sound as **separate renditions** — `#EXT-X-MEDIA`
 * lines for an audio group, referenced from a variant's `AUDIO=` attribute —
 * instead of muxing audio into the video segments. Those renditions used to
 * be dropped here entirely: the variant became "the stream", its media
 * playlist carried picture only, and every downstream surface (the probe's
 * audio list, the playlist/bouquet label, the web-preview decision and the
 * relay's own input) honestly reported a silent title (field failure:
 * Cinezo-family masters). Each variant now carries the renditions of its
 * groups (`audios`, `subtitles`), and the audio group's plain metadata
 * (name/language/channels/codecs) survives even when nobody probes the
 * rendition itself.
 */
export function parseHlsMaster(text, baseUrl = '') {
  const lines = String(text || '').split(/\r?\n/);
  const media = [];
  const variants = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseHlsAttrs(line);
      if (!attrs.URI) continue;
      media.push({
        type: (attrs.TYPE || '').toUpperCase() || null,
        groupId: attrs['GROUP-ID'] || null,
        name: attrs.NAME || null,
        language: attrs.LANGUAGE || null,
        url: resolveHlsUri(attrs.URI, baseUrl),
        default: /^(yes|true|1)$/i.test(attrs.DEFAULT || ''),
        autoselect: /^(yes|true|1)$/i.test(attrs.AUTOSELECT || ''),
        channels: attrs.CHANNELS || null,
        codecs: attrs.CODECS || null,
      });
      continue;
    }
    if (!line.startsWith('#EXT-X-STREAM-INF')) continue;
    const attrs = parseHlsAttrs(line);
    const uri = (lines[i + 1] || '').trim();
    if (!uri || uri.startsWith('#')) continue;
    const [w, h] = String(attrs.RESOLUTION || '').split('x').map(Number);
    variants.push({
      url: resolveHlsUri(uri, baseUrl),
      bandwidth: Number(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH'] || 0),
      width: w || null,
      height: h || null,
      codecs: attrs.CODECS || null,
      name: attrs.NAME || null,
      frameRate: attrs['FRAME-RATE'] ? Number(attrs['FRAME-RATE']) : null,
      audioGroup: attrs.AUDIO || null,
      subtitleGroup: attrs.SUBTITLES || null,
      videoGroup: attrs.VIDEO || null,
      audios: [],
      subtitles: [],
    });
  }
  for (const variant of variants) {
    // A variant with no AUDIO= attribute can still sit next to an audio
    // group (some bridges omit the attribute): that group's renditions are
    // the master's sound, so they belong to every variant that names no group.
    variant.audios = media.filter((m) => m.type === 'AUDIO'
      && (variant.audioGroup ? m.groupId === variant.audioGroup : !variant.audioGroup));
    variant.subtitles = media.filter((m) => m.type === 'SUBTITLES'
      && (variant.subtitleGroup ? m.groupId === variant.subtitleGroup : !variant.subtitleGroup));
  }
  return variants.sort((a, b) => (b.height || 0) - (a.height || 0));
}

/**
 * Keep only one variant of a master playlist — plus the `#EXT-X-MEDIA`
 * renditions (audio/subtitle groups) that variant references. Pure.
 *
 * This is how a stream keeps the exact quality the operator picked without
 * losing its sound: the stored upstream stays the *master* (the only URL
 * that knows the audio renditions), and the upstream proxy rewrites the
 * master down to the chosen variant before ffmpeg ever sees it. Returns
 * null when the text is not a master or the variant is not in it, so the
 * caller falls back to the untouched playlist.
 */
export function filterHlsMasterToVariant(text, baseUrl = '', variantUrl = '') {
  const wanted = String(variantUrl || '');
  if (!wanted || !/#EXT-X-STREAM-INF/.test(String(text || ''))) return null;
  const parsed = parseHlsMaster(text, baseUrl);
  const pathOf = (value) => { try { return new URL(value).pathname; } catch { return String(value || '').split(/[?#]/)[0]; } };
  const chosen = parsed.find((v) => v.url === wanted)
    || parsed.find((v) => pathOf(v.url) === pathOf(wanted));
  if (!chosen) return null;
  const keepGroups = new Set([chosen.audioGroup, chosen.subtitleGroup, chosen.videoGroup].filter(Boolean));
  // A rendition is kept when its group is named by the chosen variant —
  // EXCEPT the two cases parseHlsMaster() already treats as "the master's
  // sound/captions belong to every variant because the variant names no such
  // group": a variant with no AUDIO= attribute keeps every audio rendition
  // (and one with no SUBTITLES= keeps every subtitle rendition). Dropping
  // those lines here made the relay's filtered master silent: a variant that
  // names only SUBTITLES= (or any other group) lost the AUDIO renditions the
  // stored probe had counted as its sound, `-map 0:a?` mapped nothing and the
  // title played picture-only. Field failure: Redflix-family series episodes
  // ("Trinity") — the source stream had sound, the app's did not.
  const keepRendition = (type, groupId) => {
    if (type === 'AUDIO') return chosen.audioGroup ? groupId === chosen.audioGroup : true;
    if (type === 'SUBTITLES') return chosen.subtitleGroup ? groupId === chosen.subtitleGroup : true;
    if (type === 'CLOSED-CAPTIONS') return true;
    if (!keepGroups.size) return true;
    return Boolean(groupId) && keepGroups.has(groupId);
  };
  const lines = String(text).split(/\r?\n/);
  const out = [];
  let keepNextUri = false;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const line = raw.trim();
    if (line.startsWith('#EXT-X-STREAM-INF')) {
      const uri = (lines[i + 1] || '').trim();
      const resolved = uri && !uri.startsWith('#') ? resolveHlsUri(uri, baseUrl) : '';
      keepNextUri = resolved === chosen.url || pathOf(resolved) === pathOf(chosen.url);
      if (keepNextUri) out.push(raw);
      continue;
    }
    if (line.startsWith('#EXT-X-I-FRAME-STREAM-INF')) continue;
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseHlsAttrs(line);
      const type = (attrs.TYPE || '').toUpperCase();
      // Unreferenced renditions of the *other* groups go; the chosen
      // variant's groups stay, and when the variant names no group at all
      // every rendition stays (the bridge-master shape above).
      if (!keepRendition(type, attrs['GROUP-ID'])) continue;
      out.push(raw);
      continue;
    }
    if (!line) {
      // A blank line never consumes the URI slot of a STREAM-INF above it.
      out.push(raw);
      continue;
    }
    if (!line.startsWith('#')) {
      if (keepNextUri) out.push(raw);
      keepNextUri = false;
      continue;
    }
    keepNextUri = false;
    out.push(raw);
  }
  return out.join('\n');
}

/**
 * The channel count an HLS `CHANNELS` value (or a layout string) means:
 * "2" → 2, "5.1" → 6, "7.1" → 8, "6" → 6.
 */
export function hlsChannelCount(value) {
  const text = String(value || '').trim();
  if (text === '5.1') return 6;
  if (text === '7.1') return 8;
  const count = Number(text);
  return Number.isFinite(count) && count > 0 ? count : null;
}

/**
 * The audio codec an HLS CODECS string names ("avc1…,mp4a.40.2" → "aac",
 * "…,ac-3" → "ac3"). Null when the string names no audio codec we know.
 */
export function hlsAudioCodec(codecs, typeHint = '') {
  const tokens = String(codecs || '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
  const audio = tokens.find((t) => /^(mp4a|ac-3|ec-3|mp3|opus|flac|vorbis|dts)/.test(t))
    || (typeHint === 'AUDIO' ? tokens[0] : null);
  if (!audio) return null;
  if (audio.startsWith('mp4a')) return 'aac';
  if (audio.startsWith('ac-3')) return 'ac3';
  if (audio.startsWith('ec-3')) return 'eac3';
  return audio.split('.')[0];
}

/**
 * One audio track, described the way a probe describes it, from an
 * `#EXT-X-MEDIA` rendition's declared metadata — the fallback for when the
 * rendition itself was never (or could not be) probed. Codec comes from the
 * rendition's or the variant's CODECS, channels from CHANNELS, language
 * from LANGUAGE.
 */
export function audioTrackFromRendition(rendition, codecsHint = '') {
  if (!rendition) return null;
  const codec = hlsAudioCodec(rendition.codecs, rendition.type) || hlsAudioCodec(codecsHint);
  const channels = hlsChannelCount(rendition.channels);
  const language = rendition.language || null;
  if (!codec && channels == null && !language && !rendition.name) return null;
  return {
    codec,
    channels,
    channelLayout: rendition.channels || null,
    language,
    title: rendition.name || null,
  };
}

/** Every distinct audio rendition of a master's variants, in first-seen order. */
export function allHlsAudioRenditions(variants = []) {
  const seen = new Set();
  const out = [];
  for (const variant of variants || []) {
    for (const rendition of variant?.audios || []) {
      if (!rendition?.url || seen.has(rendition.url)) continue;
      seen.add(rendition.url);
      out.push(rendition);
    }
  }
  return out;
}

/**
 * The display form of a resolution: "1920×1080" when both dimensions are
 * known, else the vertical shorthand "1080p", else null. `quality` (the
 * "1080p" string) stays the canonical key for grouping/sorting, but a
 * vertical-only indication hides whether a "1080p" is 1920×1080, a narrow
 * 1440×1080 or a scope-cropped 1920×800 — so everywhere a resolution is
 * *shown* it goes through this (the browser twin is fmtResolution in
 * public/core.js; keep the two in agreement).
 *
 * Accepts a candidate, a probe, a probe's `video`, or a plain
 * `{ width, height, quality }` — the shapes callers actually hold.
 */
export function formatResolution(source) {
  const video = source?.probe?.video || source?.video || source || {};
  const width = Number(video.width) || Number(source?.width) || 0;
  const height = Number(video.height) || Number(source?.height) || 0;
  if (width > 0 && height > 0) return `${width}×${height}`;
  if (typeof source?.resolution === 'string' && source.resolution.includes('×')) return source.resolution;
  if (height > 0) return `${height}p`;
  const quality = String(source?.quality || '').trim();
  return quality || null;
}

/**
 * Length of a VOD HLS media playlist: the sum of its #EXTINF durations. Only a
 * playlist that ends with #EXT-X-ENDLIST is complete — a live window is not a
 * length, so it yields null. A master playlist has no segments and yields null.
 */
export function parseHlsMediaDuration(text) {
  const body = String(text || '');
  if (!/^#EXT-X-ENDLIST/m.test(body)) return null;
  let total = 0;
  let segments = 0;
  for (const m of body.matchAll(/^#EXTINF:\s*([0-9]+(?:\.[0-9]+)?)/gm)) {
    total += Number(m[1]);
    segments += 1;
  }
  return segments > 0 && total > 0 ? Math.round(total * 100) / 100 : null;
}

/** ISO-8601 duration (`PT1H30M15.5S`, `P1DT2H`) to seconds, or null. */
export function parseIsoDuration(value) {
  const m = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(String(value || '').trim());
  if (!m) return null;
  const num = (i) => Number(m[i] || 0);
  const total = num(1) * 86400 + num(2) * 3600 + num(3) * 60 + num(4);
  return total > 0 ? Math.round(total * 100) / 100 : null;
}

/**
 * Length of a static DASH MPD from its `mediaPresentationDuration`. A dynamic
 * (live) MPD has no fixed length and yields null.
 */
export function parseDashMediaDuration(text) {
  const tag = /<MPD\b[^>]*>/i.exec(String(text || ''))?.[0] || '';
  if (!tag || /\btype\s*=\s*["']dynamic["']/i.test(tag)) return null;
  const attr = /\bmediaPresentationDuration\s*=\s*["']([^"']+)["']/i.exec(tag);
  return attr ? parseIsoDuration(attr[1]) : null;
}

/* ------------------------------------------------------------------ *
 * profile + ffmpeg command construction
 * ------------------------------------------------------------------ */

/** Target dimensions per resolution + aspect. Keeps h even (H.264 requirement). */
export function targetDimensions({ resolution = 1080, aspect = 'source', sourceWidth, sourceHeight }) {
  const h = ({ 480: 480, 720: 720, 1080: 1080 })[Number(resolution)] || 1080;
  if (aspect === 'source' && sourceWidth && sourceHeight) {
    const ratio = sourceWidth / sourceHeight;
    const w = Math.round((h * ratio) / 2) * 2;
    return { w: Math.max(2, w), h };
  }
  const ratio = aspect === '43' ? 4 / 3 : 16 / 9;
  return { w: Math.round((h * ratio) / 2) * 2, h };
}

export function normaliseProfile(input = {}, probeInfo = null) {
  const cfg = getConfig().transcode;
  const p = {
    mode: input.mode || cfg.mode,                       // auto | copy | vaapi | x264
    alwaysTranscode: input.alwaysTranscode ?? cfg.alwaysTranscode,
    resolution: Number(input.resolution || cfg.resolution),
    aspect: input.aspect || cfg.aspect,                 // source | 169 | 43
    videoBitrate: Number(input.videoBitrate || cfg.videoBitrate),
    audioBitrate: Number(input.audioBitrate || cfg.audioBitrate),
    audioChannels: Number(input.audioChannels || cfg.audioChannels),
    audioCodec: input.audioCodec || 'aac',
    fps: input.fps || cfg.fps,                          // source | 25 | 30
    container: input.container || cfg.container,        // mpegts | matroska
    subtitles: input.subtitles || 'soft',               // none | soft | burn
    subtitlePath: input.subtitlePath || null,
    subtitleLanguage: input.subtitleLanguage || 'nld',
    // Provenance of the attached file (provider hit, measurements, when) —
    // see playlist.subtitleSourceOf(); null when none or attached before it existed.
    subtitleSource: input.subtitlePath && input.subtitleSource && typeof input.subtitleSource === 'object' ? input.subtitleSource : null,
    deinterlace: Boolean(input.deinterlace),
    hardware: input.hardware ?? true,
    // Per-stream override of the global 1x live pacing (transcode.realtime).
    // `undefined` → follow the global setting; `false` → stream at full speed.
    realtime: input.realtime ?? cfg.realtime,
    scaleMethod: input.scaleMethod || 'auto',
    ffmpegTemplate: typeof input.ffmpegTemplate === 'string' ? input.ffmpegTemplate : '',
    ffmpegTemplateId: typeof input.ffmpegTemplateId === 'string' ? input.ffmpegTemplateId : '',
    ffmpegTemplateName: typeof input.ffmpegTemplateName === 'string' ? input.ffmpegTemplateName : '',
  };

  // Per-output template id map. The relay looks up the right template per
  // request URL: vlcTs / vlcMkv / m3u8 / m3u / enigma2 / direct / download.
  // Empty / unknown values are pruned so a UI bug cannot keep a stale id
  // around after a template is removed from the library.
  if (input.outputTemplates && typeof input.outputTemplates === 'object' && !Array.isArray(input.outputTemplates)) {
    const outputTemplates = {};
    for (const [output, value] of Object.entries(input.outputTemplates)) {
      if (typeof value === 'string' && value.trim()) outputTemplates[output] = value.trim();
    }
    p.outputTemplates = outputTemplates;
  }

  // Decide whether an encode is needed at all.
  const v = probeInfo?.video;
  const needsDownscale = v?.height ? v.height > p.resolution : false;
  const unsupportedCodec = v?.codec ? !['h264', 'avc1'].includes(String(v.codec).toLowerCase()) : false;
  const forced = p.mode === 'copy' ? false : (p.alwaysTranscode || p.mode === 'vaapi' || p.mode === 'x264');
  const burnIn = p.subtitles === 'burn';
  const softMux = p.subtitles === 'soft';

  p.transcode = p.mode !== 'copy' && (forced || needsDownscale || unsupportedCodec || burnIn);
  p.softMux = softMux;
  p.reasons = [];
  if (p.mode === 'copy') p.reasons.push('profile explicitly set to copy/remux');
  else if (p.alwaysTranscode) p.reasons.push('always-transcode enabled');
  else if (p.mode === 'vaapi' || p.mode === 'x264') p.reasons.push(`encoder forced (${p.mode})`);
  else if (needsDownscale) p.reasons.push(`source is ${v.height}p > target ${p.resolution}p`);
  else if (unsupportedCodec) p.reasons.push(`source codec ${v.codec} is not directly playable on VLC/Enigma2`);
  if (burnIn) p.reasons.push('subtitles are burned in');
  if (!p.transcode) p.reasons.push('source already matches the target (stream copy / remux)');

  p.encoder = p.transcode
    ? (p.mode === 'x264' ? 'libx264' : p.mode === 'h265' ? 'libx265' : (p.hardware ? 'vaapi' : 'libx264'))
    : 'copy';
  p.dimensions = targetDimensions({
    resolution: p.resolution, aspect: p.aspect,
    sourceWidth: v?.width, sourceHeight: v?.height,
  });
  return p;
}

/**
 * Build the ffmpeg argument vector.
 *
 * @param {object} o
 * @param {{url:string, headers?:object, kind?:string, bsf?:string}} o.source
 * @param {object} o.profile   — see normaliseProfile()
 * @param {object} o.hw        — result of hardware()
 * @param {'live'|'file'} o.mode
 * @param {{target:string, container?:string}} o.output
 */
export function buildFfmpegArgs({ source, profile, hw = {}, mode = 'live', output = { target: 'pipe:1' }, ffmpegVersion } = {}) {
  const p = profile || {};
  const container = output.container || p.container || 'mpegts';
  if (mode === 'live' && String(p.ffmpegTemplate || '').trim()) {
    return buildFfmpegTemplateArgs({
      template: p.ffmpegTemplate, source, profile: p, mode,
      output: { ...output, container }, ffmpegVersion,
    });
  }
  const args = ['-hide_banner', '-nostdin', '-loglevel', process.env.FFMPEG_LOGLEVEL || 'warning'];
  const isHttp = /^https?:/i.test(source.url || '');
  const kind = source.kind || streamKind(source.url);
  // See buildFfmpegTemplateArgs: -reconnect_at_eof loops the HLS demuxer, so
  // HLS inputs (including the loopback proxy URL /up/<secret>/h) must not get it.
  const hlsInput = isHlsInput(source);

  // An encoder this box cannot actually run must never reach the command line:
  // a profile that asks for vaapi where the GPU self-test failed used to emit
  // `-c:v h264_vaapi` *without* `-init_hw_device` (only the hwaccel block checks
  // hw.available), i.e. a command ffmpeg is guaranteed to reject. Fall back to
  // the software encoder, shaped by transcode.encoderFallback below.
  const encoder = p.transcode && p.encoder === 'vaapi' && !hw?.available ? 'libx264' : p.encoder;
  // "soft" + an existing file is not enough: a text sidecar can only live in a
  // container that carries text tracks (see the mapping block below).
  const sidecarSubtitlePath = p.subtitles === 'soft' && p.subtitlePath && fs.existsSync(p.subtitlePath)
    ? p.subtitlePath
    : null;
  const sidecarFitsContainer = Boolean(sidecarSubtitlePath) && container === 'matroska';

  // --- input resilience (keep the supplied command's option order) ---
  if (isHttp) {
    args.push('-reconnect', '1');
    // HLS playlists/segments are finite bodies that must end cleanly so the
    // HLS demuxer can parse them; reconnecting at that EOF spins it forever.
    if (!hlsInput) args.push('-reconnect_at_eof', '1');
    args.push(
      '-reconnect_streamed', '1',
      '-reconnect_delay_max', '5',
    );
  }
  args.push('-fflags', '+genpts+discardcorrupt', '-err_detect', 'ignore_err');

  // --- hardware decode ---
  const useVaapi = p.transcode && encoder === 'vaapi';
  const burnIn = p.subtitles === 'burn' && p.subtitlePath;
  if (useVaapi) {
    args.push(
      '-init_hw_device', `vaapi=intel:${hw.device || getConfig().transcode.device}`,
      '-hwaccel', 'vaapi',
      '-hwaccel_device', 'intel',
    );
    // burn-in needs system-memory frames for the subtitles filter (hwdownload),
    // so in that case we deliberately do NOT keep frames in GPU memory.
    if (!burnIn) args.push('-hwaccel_output_format', 'vaapi');
    else args.push('-filter_hw_device', 'intel');
  }

  if (isHttp) {
    args.push('-rw_timeout', '10000000');
    const sourceHeaders = headerObject(source.headers);
    args.push('-user_agent', sourceHeaders['User-Agent'] || getConfig().scraper.userAgent);
    args.push(...headerArgs(sourceHeaders));
  }
  // Live playback is paced to the source's native rate (`-re`): the relay's
  // clients are real-time players, so reading the loopback proxy as fast as it
  // can be served simply floods the client socket and the queue kept for it.
  // `mode: 'file'` (downloads,
  // template tests) deliberately stays unpaced.
  if (mode === 'live' && realtimePacing(p)) args.push('-re');
  // Live playback: a 1 MB probe window starts the picture sooner and stops
  // ffmpeg scanning deep into a long VOD manifest (flag from the field-tested
  // command the DUO2 test ran with).
  if (mode === 'live') args.push('-analyzeduration', '1000000', '-probesize', '1000000');
  if (mode === 'live' && hlsInput) args.push('-live_start_index', '-3');
  // Extensionless /up/<secret>/hls/u/<id> segment URLs (and disguised .jpg
  // playlists) need 5.1's extension enforcement switched off — the option is
  // unknown to 4.x/6.x, where ffmpeg would exit before opening the input.
  if (hlsInput && ffmpegSupportsHlsExtensionPicky(ffmpegVersion)) {
    args.push('-extension_picky', '0');
  }

  args.push('-i', source.url);
  if (sidecarFitsContainer) args.push('-i', sidecarSubtitlePath);

  // --- video filter chain ---
  const vf = [];
  if (p.deinterlace) vf.push('yadif');
  const { w, h } = p.dimensions || { w: 1920, h: 1080 };
  const needScale = Boolean(p.transcode) && (p.mode !== 'copy');
  if (needScale && encoder === 'vaapi' && !burnIn) {
    vf.push(`scale_vaapi=w=${w}:h=${h}:format=nv12`);
  } else if (needScale) {
    vf.push(`scale=w=${w}:h=${h}`);
  }
  // A requested output rate requires a video encode; leave stream-copy sources untouched.
  const wantsFps = Boolean(p.transcode && p.fps && p.fps !== 'source');
  // The fps filter can only run on VAAPI surfaces when the build supports it
  // (variant 1 in the self-test). Otherwise the conversion happens on output
  // via -fps_mode/-r, which is why it is NOT added to the filter chain here.
  const fpsInChain = wantsFps && (encoder !== 'vaapi' || burnIn || hw?.fpsVariant === 1);
  if (fpsInChain) vf.push(`fps=${p.fps}`);
  // The confirmed-working VAAPI command ends the scale chain with setsar=1, so
  // an odd source SAR cannot letterbox or shift the picture on VLC/the VU+.
  if (needScale && encoder === 'vaapi' && !burnIn) vf.push('setsar=1');
  if (burnIn) {
    vf.push(`subtitles=filename=${escapeFilterPath(p.subtitlePath)}`);
    if (encoder === 'vaapi') vf.push('format=nv12', 'hwupload');
    else vf.push('format=yuv420p');
  } else if (p.transcode && encoder === 'libx264') {
    vf.push('format=yuv420p');
  }
  const filterString = vf.filter(Boolean).join(',');
  if (filterString) args.push('-vf', filterString);

  // --- stream mapping ---
  // `0:a?` maps every audio track (not just the first), so a title with
  // multiple audio streams keeps all of them; the `?` keeps it optional.
  args.push('-map', '0:v:0', '-map', '0:a?');
  // A text sidecar only fits a container that can hold text tracks. MPEG-TS/HLS
  // need bitmap (DVB) subtitles, and ffmpeg refuses to convert text to bitmap
  // ("Subtitle encoding currently only possible from text to text or bitmap to
  // bitmap"), which used to kill the whole ffmpeg process as soon as a movie had
  // an .srt attached while the stream was set to MPEG-TS. Map it only where it
  // can actually be carried; subtitleSessionNotes() tells the operator why not.
  const probeSubtitles = Array.isArray(source.subtitles) ? source.subtitles : null;
  // The sidecar is muxed AFTER the source's own subtitle tracks: it is the
  // operator's extra track, and a player that shows "the first subtitle track"
  // should find a source track there, not the attachment. That needs the
  // sidecar's subtitle-stream index — the number of source subtitle tracks in
  // the output — which is known only when the probe vouches for the list.
  // Without it the sidecar stays first (stream 0) rather than tagging a source
  // track by mistake.
  const sidecarAfterSources = sidecarFitsContainer && Array.isArray(probeSubtitles);
  if (p.softMux) {
    if (sidecarFitsContainer && !sidecarAfterSources) args.push('-map', '1:s:0?');
    // MPEG-TS/HLS only carry DVB bitmaps: mapping a text track (srt, mov_text,
    // ass, …) next to `-c:s dvbsub` makes ffmpeg refuse the whole command, so
    // a probed source only maps its bitmap tracks there. Without probe info the
    // optimistic `-map 0:s?` stays — better to try than to drop tracks blind.
    if (container === 'matroska' || !probeSubtitles?.length) {
      args.push('-map', '0:s?');
    } else {
      probeSubtitles.forEach((track, index) => {
        if (BITMAP_SOURCE_SUBTITLE_CODECS.has(String(track?.codec || '').toLowerCase())) {
          args.push('-map', `0:s:${index}?`);
        }
      });
    }
    if (sidecarAfterSources) args.push('-map', '1:s:0?');
  }
  args.push('-dn');
  if (!p.softMux) args.push('-sn');

  // --- video codec ---
  if (!p.transcode) {
    args.push('-c:v', 'copy');
    if (source.bsf) args.push('-bsf:v', source.bsf);
    else if (container === 'mpegts' && (kind === 'file' || source.bsf === undefined) && /mp4|mov|m4v/i.test(String(source.container || ''))) {
      args.push('-bsf:v', 'h264_mp4toannexb');
    }
  } else if (encoder === 'vaapi') {
    const vb = Number(p.videoBitrate || getConfig().transcode.videoBitrate || 8000);
    args.push(
      '-c:v', 'h264_vaapi',
      '-b:v', `${vb}k`,
      // VBR ladder from the confirmed-working command: 1.5× peak, bufsize = the
      // target bitrate (low latency, so zapping does not wait for a big VBV).
      '-maxrate', `${Math.round(vb * 1.5)}k`,
      '-bufsize', `${vb}k`,
      '-profile:v', 'high',
      '-level', '4.1',
      '-g', String(Math.round(Number(p.fps && p.fps !== 'source' ? p.fps : 25) * 2)),
      ...(wantsFps ? ['-r', String(p.fps)] : []),
      '-rc_mode', 'VBR',
      '-async_depth', '4',
    );
  } else if (encoder === 'libx264') {
    const vb = Number(p.videoBitrate || getConfig().transcode.videoBitrate || 8000);
    // transcode.encoderFallback (Settings → Transcode, ENCODER_FALLBACK) is the
    // software fallback *command*; it was declared, shown in the UI and read by
    // nothing — the preset/crf were hard-coded here. Split it into ffmpeg args;
    // a value that lost its codec name falls back to the documented default.
    const fallbackArgs = String(getConfig().transcode.encoderFallback || '').trim().split(/\s+/).filter(Boolean);
    const codecArgs = fallbackArgs.length >= 2 ? fallbackArgs : ['libx264', '-preset', 'veryfast', '-crf', '22'];
    args.push(
      '-c:v', ...codecArgs,
      '-maxrate', `${Math.round(vb * 1.2)}k`, '-bufsize', `${Math.round(vb * 1.8)}k`,
      '-profile:v', 'high', '-level', '4.1', '-pix_fmt', 'yuv420p',
      '-g', String(Math.round(Number(p.fps && p.fps !== 'source' ? p.fps : 25) * 2)),
    );
  } else if (encoder === 'libx265') {
    // CPU only — Apollo Lake has no HEVC encoder. Kept for downloads, not live use.
    args.push('-c:v', 'libx265', '-preset', 'ultrafast', '-crf', '24', '-tag:v', 'hvc1');
  }

  // --- framerate conversion (only when not already done in the filter chain) ---
  if (wantsFps && !fpsInChain) {
    const variant = encoder === 'vaapi' ? hw?.fpsVariant : null;
    if (encoder === 'vaapi') {
      // The VAAPI profile already carries the requested output -r immediately
      // after -g (as in the supplied command); only older builds need fallback
      // timestamp handling when their fps filter self-test failed.
      if (variant !== 3) args.push('-fps_mode', 'cfr');
    } else {
      args.push('-fps_mode', 'cfr', '-r', String(p.fps));
    }
  }

  // --- audio ---
  if (p.transcode) {
    args.push('-c:a', p.audioCodec || 'aac');
    if ((p.audioCodec || 'aac') !== 'copy') {
      args.push(
        '-b:a', `${p.audioBitrate || getConfig().transcode.audioBitrate || 192}k`,
        '-ac', String(p.audioChannels || getConfig().transcode.audioChannels || 6),
        '-ar', '48000',
      );
    }
  } else {
    args.push('-c:a', 'copy');
  }

  // --- subtitles (soft mux) ---
  if (p.softMux) {
    if (container === 'matroska') {
      // Copy keeps everything the Matroska muxer can carry exactly as it is —
      // ASS styling, PGS bitmaps, SRT text. The tracks it CANNOT carry get a
      // per-stream re-encode instead: MP4 sources ship mov_text (tx3g) tracks,
      // and a blanket copy of those makes the muxer refuse the whole file
      // ("Subtitle codec 94213 is not supported" → "Could not write header").
      // The old blanket `-c:s srt` had the mirror failure: encoding a bitmap
      // source (PGS/VobSub) to text is impossible. The attached sidecar is
      // text, so it is tagged as srt — at its own stream index (the source
      // track count when it is muxed last, 0 when it is first).
      if (sidecarFitsContainer) {
        args.push('-c:s', 'copy');
        const sidecarIndex = sidecarAfterSources ? probeSubtitles.length : 0;
        // The attached subtitle is THE default track. A copied source track
        // keeps the default flag it carried in the source, which leaves two
        // default tracks and players pick one — often a partial source track
        // (forced signs) instead of the attachment, so the attached subtitle
        // effectively does not show. Clear the flag on every subtitle stream,
        // then flag the sidecar. The VU+ jumps into the movie without a menu:
        // exteplayer3 picks "none" and shows a picture without subtitles even
        // though the track is present, so the default flag is what makes it
        // show without pressing anything.
        args.push('-disposition:s', '-default');
        args.push(`-c:s:${sidecarIndex}`, 'srt');
        args.push(`-disposition:s:${sidecarIndex}`, 'default');
        const language = String(p.subtitleLanguage || '').trim();
        if (language) args.push(`-metadata:s:s:${sidecarIndex}`, `language=${language}`);
      } else {
        args.push('-c:s', 'copy');
      }
      // Source tracks keep their output positions: 0… when the sidecar is muxed
      // last, 1… when it is muxed first.
      const offset = sidecarFitsContainer && !sidecarAfterSources ? 1 : 0;
      (probeSubtitles || []).forEach((track, index) => {
        const codec = String(track?.codec || '').toLowerCase();
        if (codec && !MATROSKA_SUBTITLE_CODECS.has(codec)) {
          args.push(`-c:s:${index + offset}`, 'srt');
        }
      });
    } else {
      // MPEG-TS/HLS carry DVB subtitles — this is what Enigma2 understands.
      args.push('-c:s', 'dvbsub');
    }
  }

  // --- container / output ---
  if (container === 'hls') {
    // Segmented output: the same single ffmpeg process writes an endless live
    // playlist + segments. Clients get a seekable-live experience and browsers
    // (which cannot play raw MPEG-TS) work too.
    const dir = output.hlsDir || (output.target ? path.dirname(output.target) : getConfig().storage.tmp);
    args.push(
      '-f', 'hls',
      '-hls_time', String(output.hlsTime ?? 2),
      '-hls_init_time', '1',
      '-hls_list_size', String(output.hlsListSize ?? 8),
      '-hls_flags', 'delete_segments+omit_endlist+independent_segments',
      '-hls_segment_type', 'mpegts',
      '-hls_segment_filename', path.join(dir, 'seg%05d.ts'),
    );
  } else if (container === 'matroska') {
    args.push('-f', 'matroska');
    if (mode === 'live') args.push('-live', '1');
  } else {
    args.push('-f', 'mpegts', '-mpegts_flags', '+resend_headers');
    // Flush every packet straight away so VLC/the VU+ start zapping without a
    // muxer buffer delay (flag from the confirmed-working command).
    if (mode === 'live') args.push('-flush_packets', '1');
  }
  args.push('-max_muxing_queue_size', '1024');
  if (mode === 'live') args.push('-progress', 'pipe:2', '-nostats');
  args.push(output.target);
  return args;
}


/** ffmpeg filter paths need escaping of : \ ' and , */
export function escapeFilterPath(p) {
  return String(p).replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'").replace(/,/g, '\\,');
}

/**
 * The muxer an argv list really writes: the value of the last `-f`.
 *
 * Templates may name a container in their metadata that the command itself does
 * not produce (an operator switching the `-f` by hand, a stale library entry),
 * and the HTTP layer advertises the container the URL asked for. Comparing the
 * *actual* `-f` against the request is how the relay can say "the .ts URL hands
 * the receiver a matroska stream" instead of letting the player mis-detect it.
 */
export function outputFormatOf(args = []) {
  const index = args.lastIndexOf('-f');
  if (index < 0 || index + 1 >= args.length) return null;
  const value = String(args[index + 1]).trim().toLowerCase();
  return value || null;
}

/**
 * Why the subtitle this item carries is *not* in the bytes ffmpeg is about to
 * write (empty array = it is, or none was asked for).
 *
 * An attached .srt is a text track: it fits Matroska, it cannot be put in
 * MPEG-TS/HLS (ffmpeg cannot convert text to the DVB bitmap those containers
 * need) and it disappears when an FFmpeg template says -sn or when burn-in was
 * requested but the output runs a template that has no subtitle filter. The
 * relay logs each returned sentence, so a receiver showing no subtitles is
 * explainable from the log instead of guessed at.
 *
 * Pure on purpose: the caller passes the arguments it is about to spawn.
 */
export function subtitleSessionNotes(profile = {}, container = '', args = []) {
  const notes = [];
  const path = String(profile?.subtitlePath || '');
  const mode = String(profile?.subtitles || 'none');
  if (!path || mode === 'none') return notes;
  const language = String(profile?.subtitleLanguage || '').trim();
  const label = `${language || 'subtitle'}${language ? ' ' : ''}attached to this item`;
  if (!fs.existsSync(path)) {
    notes.push(`the subtitle file for this item is gone (${path}) — attach it again from the Playlist tab`);
    return notes;
  }
  const mappedSubtitle = args.some((arg, index) => arg === '-map' && /^(\d+:)?s/.test(String(args[index + 1] || '')));
  if (mode === 'burn') {
    // Burn-in is rendered by the guided builder only: the subtitles filter has
    // to be spliced into the filter chain, which a hand-written template owns.
    if (!args.some((arg) => String(arg).includes('subtitles=filename='))) {
      notes.push(`burn-in was requested for the subtitle ${label}, but this output runs an FFmpeg template: only the guided builder hardcodes subtitles — unbind the template for this output or switch the item back to a soft track`);
    }
    return notes;
  }
  if (container === 'matroska') {
    if (!mappedSubtitle) {
      notes.push(`the subtitle ${label} is not in this Matroska output — an FFmpeg template drops it (e.g. -sn or its own -map rows); remove that flag or the subtitle will never show on the box`);
    }
    return notes;
  }
  notes.push(`the subtitle ${label} is not in this ${container === 'hls' ? 'HLS' : 'MPEG-TS'} output: those containers only carry DVB bitmap subtitles and ffmpeg cannot convert a text .srt to one — use the Matroska URL (or switch the item to burn-in) to see subtitles on the box`);
  return notes;
}

/**
 * Render a copy-pasteable POSIX-shell command for the UI/logs.
 *
 * URLs commonly contain `&` query separators. Leaving those bare makes Bash
 * background the command at the first `&`, truncating signed URLs (which then
 * fail with HTTP 403) and treating later ffmpeg flags as separate commands.
 * Use a conservative unquoted character allowlist and single-quote everything
 * else so shell operators, globs, whitespace, newlines and `$` stay literal.
 */
export function argsToCommand(args) {
  const shellArg = (value) => {
    const text = String(value);
    if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) return text;
    return `'${text.replace(/'/g, "'\\''")}'`;
  };
  return ['ffmpeg', ...args.map(shellArg)].join(' ');
}

/** Parse `-progress` key=value lines into a stats object. */
export function parseProgressLine(line, stats = {}) {
  const m = /^([a-z_]+)=(.*)$/.exec(line.trim());
  if (!m) return stats;
  const [, key, value] = m;
  const num = Number(value);
  switch (key) {
    case 'frame': stats.frame = num; break;
    case 'fps': stats.fps = num; break;
    case 'bitrate': stats.bitrate = value; break;
    case 'total_size': stats.totalSize = num; break;
    case 'out_time_ms': stats.outTimeMs = num / 1000; break;
    case 'speed': stats.speed = value; break;
    case 'drop_frames': stats.dropFrames = num; break;
    case 'dup_frames': stats.dupFrames = num; break;
    case 'progress': stats.progress = value; break;
    default: break;
  }
  return stats;
}

export default {
  FFMPEG, FFPROBE, HW_CACHE_FILE, LIBVA_DRIVERS_PATH,
  checkBinaries, binariesStatus, hardware, hardwareStatus, hardwarePending, detectHardware,
  ffmpegPath, ffprobePath, ffmpegEnv, libvaDriverCandidates, cacheUsable,
  runCommand, classifyBinaryFailure, parseVainfoOutput,
  probe, parseProbeJson, parseHlsMaster, filterHlsMasterToVariant, hlsChannelCount,
  hlsAudioCodec, audioTrackFromRendition, allHlsAudioRenditions,
  streamKind, nestedManifestKind, buildFfmpegArgs, buildFfprobeArgs,
  isDisguisedManifestUrl, isInitSegmentUrl, hlsExtensionPickyArgs,
  parseFfmpegVersion, ffmpegSupportsHlsExtensionPicky,
  parseHlsMediaDuration, parseDashMediaDuration, parseIsoDuration,
  normaliseProfile, targetDimensions, argsToCommand, parseProgressLine,
};
