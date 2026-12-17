import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vu-movie-autoremove-'));
process.env.CONFIG_FILE = path.join(tmp, 'vumovie.json');
process.env.LOG_LEVEL = 'warn';

const config = await import('../src/core/config.js');
const store = await import('../src/streams/store.js');
const playlist = await import('../src/playlist/index.js');
const history = await import('../src/playlist/history.js');
const autoremove = await import('../src/playlist/autoremove.js');

config.saveConfig({
  enigma2: { autoPush: false, ftpEnabled: false },
  subtitles: { autoSearch: false }, scraper: { probeCandidates: false },
  playlist: { prewarmEnabled: false, autoRepairEnabled: false, autoCheckEnabled: false },
});

const movie = (id, title, year) => store.createStream({ id, title, year, kind: 'movie', sourceId: 't', candidate: { url: `https://cdn.example/${id}.mp4`, kind: 'file' } });
const episode = (id, show, season, ep) => store.createStream({
  id, title: `${show} S${String(season).padStart(2, '0')}E${String(ep).padStart(2, '0')}`, year: 2002, kind: 'series', sourceId: 't',
  season, episode: ep, candidate: { url: `https://cdn.example/${id}.mp4`, kind: 'file' },
});
const play = (streamId, title, playheadSec, durationSec = 100, extra = {}) => history.recordPlay({
  streamId, title, kind: 'movie', startedAt: new Date(Date.now() - 60000).toISOString(), endedAt: new Date().toISOString(),
  playheadSec, durationSec, output: 'pipe', reason: 'client left', ...extra,
});
const ids = async () => (await playlist.entries()).map((entry) => entry.streamId);

let playing = new Set();
autoremove._configure({ delayMs: 5, playing: (id) => playing.has(id) });

test('on by default; a seen title leaves the playlist once it stopped playing, an unfinished one stays', async () => {
  assert.equal(autoremove.start(), true, 'enabled by default');
  assert.equal(autoremove.settings().delaySec, 60);
  await movie('dune', 'Dune', 2024);
  await movie('heat', 'Heat', 1995);
  assert.deepEqual((await ids()).sort(), ['dune', 'heat']);

  play('heat', 'Heat', 50);          // half way: not seen
  await autoremove._settle();
  assert.deepEqual((await ids()).sort(), ['dune', 'heat'], 'not watched → stays');
  assert.equal(autoremove.status().pending.length, 0, 'nothing scheduled for an unfinished play');

  play('dune', 'Dune', 80);          // 80 % ≥ 75 %
  assert.equal(autoremove.status().pending.length, 1, 'a finished play schedules the removal');
  await autoremove._settle();
  assert.deepEqual(await ids(), ['heat']);
  assert.ok(await store.getStream('dune'), 'the stream stays in the library');
  const removal = playlist.removalHistory().find((event) => event.streamId === 'dune');
  assert.equal(removal.reason, 'watched');
  assert.equal(autoremove.status().last.ok, true);
  assert.equal(autoremove.status().last.percent, 80);
  assert.equal(autoremove.status().counters.removed, 1);
});

test('still playing → waits; a disabled setting → nothing happens', async () => {
  playing = new Set(['heat']);
  play('heat', 'Heat', 90);
  await autoremove._settle();
  assert.deepEqual(await ids(), ['heat'], 'not removed while a session is live');
  assert.equal(autoremove.status().pending.length, 1, 're-scheduled for after the session');
  playing = new Set();
  await autoremove._settle();
  assert.deepEqual(await ids(), [], 'removed once the session ended');

  config.saveConfig({ playlist: { autoRemoveWatched: false } });
  assert.equal(autoremove.start(), false);
  await movie('alien', 'Alien', 1979);
  play('alien', 'Alien', 100);
  await autoremove._settle();
  assert.deepEqual(await ids(), ['alien'], 'switched off → stays');
  assert.ok(autoremove.status().counters.skipped >= 1);
  config.saveConfig({ playlist: { autoRemoveWatched: true } });
});

test('an episode goes on its own; the rest of the season stays', async (t) => {
  t.after(() => { autoremove.stop(); fs.rmSync(tmp, { recursive: true, force: true }); });
  await episode('w11', 'The Wire', 1, 1);
  await episode('w12', 'The Wire', 1, 2);
  await episode('w13', 'The Wire', 1, 3);
  await playlist.removeItem('alien');
  assert.deepEqual(await ids(), ['w11', 'w12', 'w13']);
  play('w11', 'The Wire S01E01', 95, 100, { kind: 'series', season: 1, episode: 1 });
  await autoremove._settle();
  assert.deepEqual(await ids(), ['w12', 'w13']);
  const groups = await playlist.seasonGroups();
  assert.equal(groups.length, 1);
  assert.equal(groups[0].episodes, 2);
  assert.equal(playlist.removalHistory().find((event) => event.streamId === 'w11').reason, 'watched');
});
