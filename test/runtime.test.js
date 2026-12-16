/**
 * "ffmpeg is not found" must say where the process really runs: the image
 * cannot be built without ffmpeg, so a missing binary means "not this image"
 * (host, other image) or a damaged pull — three different fixes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runtimeFacts, explainMissingFfmpeg, IMAGE_MARKERS } from '../src/core/runtime.js';

const fsWith = (present) => (file) => present.includes(file);
const allMarkers = Object.values(IMAGE_MARKERS);

test('on the host: no /.dockerenv, no container cgroup → "runs on the host"', () => {
  const facts = runtimeFacts({ env: { PATH: '/usr/bin:/bin' }, exists: fsWith([]), readFile: () => '0::/init.scope\n', platform: 'linux', node: 'v22.0.0' });
  assert.equal(facts.inContainer, false);
  assert.equal(facts.looksLikeVuMovieImage, false);
  assert.deepEqual(facts.pathDirs, ['/usr/bin', '/bin']);
  const why = explainMissingFfmpeg(facts);
  assert.match(why, /runs on the host directly/);
  assert.match(why, /docker compose up -d/);
  assert.match(why, /apt install ffmpeg/);
});

test('a container without the image markers → "not the vu-movie image"', () => {
  const facts = runtimeFacts({ env: {}, exists: fsWith(['/.dockerenv', '/app/migrations']) });
  assert.equal(facts.inContainer, true);
  assert.equal(facts.containerHint, '/.dockerenv present');
  assert.equal(facts.looksLikeVuMovieImage, false);
  const why = explainMissingFfmpeg(facts);
  assert.match(why, /not running the vu-movie image/);
  assert.match(why, /missing: \/usr\/bin\/tini, \/usr\/bin\/chromium, \/app\/public\/index\.html/);
  assert.match(why, /docker inspect -f '\{\{\.Config\.Image\}\}' vu-movie/);
});

test('a container recognised by its cgroup counts as a container too', () => {
  const facts = runtimeFacts({ env: {}, exists: fsWith([]), readFile: () => '0::/system.slice/docker-abc.scope\n' });
  assert.equal(facts.inContainer, true);
  assert.equal(facts.containerHint, 'container cgroup');
});

test('the image markers present but no ffmpeg → "damaged / partly pulled image"', () => {
  const facts = runtimeFacts({ env: { FFMPEG_PATH: '/usr/bin/ffmpeg' }, exists: fsWith(['/.dockerenv', ...allMarkers]) });
  assert.equal(facts.looksLikeVuMovieImage, true);
  assert.equal(facts.ffmpegPathEnv, '/usr/bin/ffmpeg');
  const why = explainMissingFfmpeg(facts);
  assert.match(why, /damaged or was only partly pulled/);
  assert.match(why, /docker compose pull && docker compose up -d --force-recreate/);
  // A bind mount over /app may hide one marker; three of four still count.
  const three = runtimeFacts({ env: {}, exists: fsWith(['/.dockerenv', IMAGE_MARKERS.tini, IMAGE_MARKERS.chromium, IMAGE_MARKERS.migrations]) });
  assert.equal(three.looksLikeVuMovieImage, true);
});
