/**
 * vu-movie — where is this process actually running?
 *
 * The question matters the moment ffmpeg is "not found": the vu-movie image
 * installs ffmpeg with `install_many` and refuses to build without it
 * (Dockerfile: `command -v ffmpeg || exit 1`), so a process that cannot see
 * /usr/bin/ffmpeg is, by construction, *not* running inside that image.
 * Saying "ffmpeg is missing" and stopping there sent the operator rebuilding
 * an image that was never the problem. These facts name the real situation:
 *
 *   - no /.dockerenv                → the app runs on the host (node src/index.js)
 *   - a container without the image
 *     markers (tini, chromium,
 *     /app/public)                  → some other image, e.g. plain node:22 with
 *                                     the source mounted, or a Container Manager
 *                                     "Image → Run" of the wrong image
 *   - a container *with* the markers
 *     but no ffmpeg                 → a damaged / partially pulled image
 *
 * Everything is injectable so the reasoning is unit-tested without Docker.
 */
import fs from 'node:fs';

/** Files the vu-movie image always has (see Dockerfile) — none is ffmpeg itself. */
export const IMAGE_MARKERS = {
  tini: '/usr/bin/tini',
  chromium: '/usr/bin/chromium',
  publicDir: '/app/public/index.html',
  migrations: '/app/migrations',
};

/**
 * @returns {{ inContainer: boolean, containerHint: string|null, markers: object,
 *   looksLikeVuMovieImage: boolean, ffmpegPathEnv: string|null, pathDirs: string[],
 *   platform: string, node: string }}
 */
export function runtimeFacts({ env = process.env, exists = fs.existsSync, readFile = readText, platform = process.platform, node = process.version } = {}) {
  const dockerEnv = exists('/.dockerenv');
  const cgroup = dockerEnv ? '' : readFile('/proc/1/cgroup');
  const cgroupSaysContainer = /docker|containerd|kubepods|podman|lxc/i.test(cgroup);
  const inContainer = dockerEnv || cgroupSaysContainer;
  const markers = Object.fromEntries(Object.entries(IMAGE_MARKERS).map(([key, file]) => [key, exists(file)]));
  const present = Object.values(markers).filter(Boolean).length;
  return {
    inContainer,
    containerHint: dockerEnv ? '/.dockerenv present' : cgroupSaysContainer ? 'container cgroup' : null,
    markers,
    // Three of the four is enough: a bind mount over /app can hide one.
    looksLikeVuMovieImage: inContainer && present >= 3,
    ffmpegPathEnv: env.FFMPEG_PATH || null,
    pathDirs: String(env.PATH || '').split(':').filter(Boolean),
    platform,
    node,
  };
}

/**
 * One actionable sentence for "every ffmpeg candidate was missing", chosen
 * from the facts above. Not used for timeouts or permission errors — those
 * have their own, more specific messages in media.js.
 */
export function explainMissingFfmpeg(facts = runtimeFacts()) {
  const base = 'the vu-movie image ships /usr/bin/ffmpeg and cannot even be built without it, so';
  if (!facts.inContainer) {
    return `${base} this process is not running in that image — it runs on the host directly (no /.dockerenv, ${facts.platform} ${facts.node}). `
      + 'Either start it with docker compose (docker compose up -d) or install ffmpeg on this machine (apt install ffmpeg) / set FFMPEG_PATH to an existing binary';
  }
  if (!facts.looksLikeVuMovieImage) {
    const missing = Object.entries(facts.markers).filter(([, ok]) => !ok).map(([key]) => IMAGE_MARKERS[key]);
    return `${base} this container is not running the vu-movie image (missing: ${missing.join(', ')}) — e.g. a plain node image with the source mounted, `
      + 'or Container Manager started a different image. Check with `docker inspect -f \'{{.Config.Image}}\' vu-movie`, then recreate it from docker-compose.yml '
      + '(docker compose up -d --build, or docker compose pull && docker compose up -d for the ghcr.io image)';
  }
  return `${base} this copy of the image is damaged or was only partly pulled (tini, chromium and /app/public are there, ffmpeg is not). `
    + 'Pull or build it again: docker compose pull && docker compose up -d --force-recreate, or docker compose build --no-cache && docker compose up -d';
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}
