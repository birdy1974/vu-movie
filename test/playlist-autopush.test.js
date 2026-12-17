import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vu-movie-autopush-'));
process.env.CONFIG_FILE = path.join(tmp, 'vumovie.json');
process.env.LOG_LEVEL = 'warn';

const config = await import('../src/core/config.js');
const store = await import('../src/streams/store.js');
const playlist = await import('../src/playlist/index.js');
const history = await import('../src/playlist/history.js');
const autopush = await import('../src/playlist/autopush.js');

config.saveConfig({
  enigma2: { autoPush: false, ftpEnabled: false, serviceType: 4097 },
  subtitles: { autoSearch: false }, scraper: { probeCandidates: false },
  playlist: { prewarmEnabled: false, autoRepairEnabled: false },
  app: { baseUrl: 'http://vu-movie.lan:8080' },
});

const pushes = [];
const fakePublish = async (baseUrl, options) => {
  const entries = await playlist.enabledStreams();
  pushes.push({ baseUrl, reason: options.reason, ids: entries.map((s) => s.id) });
  return { built: { count: entries.length }, result: { ok: true, transport: { via: 'fake' } }, epg: { state: 'queued', message: 'ok' }, warnings: [] };
};

const make = (id, title) => store.createStream({ id, title, year: 2000, kind: 'movie', sourceId: 't', candidate: { url: `https://cdn.example/${id}.mp4`, kind: 'file' } });

test('playlist changes emit one "changed" event per persisted change that alters the bouquet', async () => {
  const events = [];
  const listener = (event) => events.push(event.reason);
  history.events.on('changed', listener);
  try {
    const a = await make('ap-a', 'Alpha');
    const b = await make('ap-b', 'Beta');
    await playlist.entries(); // sync: both join the playlist
    assert.deepEqual(events, ['added']);
    const order = (await playlist.entries()).map((item) => item.streamId);
    await playlist.reorder([...order].reverse());
    assert.deepEqual(events.slice(1), ['reordered']);
    await playlist.reorder([...order].reverse()); // same order again → no event
    assert.equal(events.length, 2);
    await playlist.updateItem(a.id, { enabled: false });
    assert.deepEqual(events.slice(2), ['updated']);
    await playlist.updateItem(a.id, { enabled: false }); // no change → no event
    assert.equal(events.length, 3);
    await playlist.updateItem(a.id, { subtitleLanguage: 'nl' }); // a disabled item's language is not on the box
    assert.equal(events.length, 3);
    await playlist.updateItem(a.id, { enabled: true, templateId: 'tpl-1' });
    assert.deepEqual(events.slice(3), ['updated']);
    await playlist.removeItem(b.id);
    assert.deepEqual(events.slice(4), ['removed']);
    await store.removeStream(a.id);
    await playlist.sync();
    assert.deepEqual(events.slice(5), ['stream-deleted']);
  } finally {
    history.events.off('changed', listener);
  }
});

test('auto push off: changes are ignored; on: a burst becomes one push with the configured base URL', async () => {
  autopush._reset();
  autopush._configure({ publish: fakePublish, delayMs: 20 });
  autopush.start();
  pushes.length = 0;

  const c = await make('ap-c', 'Gamma');
  await playlist.entries();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(pushes.length, 0, 'off by default');
  assert.equal(autopush.status().counters.skipped, 1);

  config.saveConfig({ enigma2: { autoPush: true } });
  const d = await make('ap-d', 'Delta');
  const e = await make('ap-e', 'Epsilon');
  await playlist.entries();
  const rest = (await playlist.entries()).map((item) => item.streamId).filter((id) => ![c.id, d.id, e.id].includes(id));
  await playlist.reorder([e.id, c.id, d.id, ...rest]);
  await playlist.updateItem(d.id, { enabled: false });
  assert.ok(autopush.status().pending, 'a push is scheduled');
  assert.deepEqual(autopush.status().pending.reasons, ['added', 'reordered', 'updated']);
  await autopush._settle();
  assert.equal(pushes.length, 1, 'three edits → one push');
  assert.equal(pushes[0].baseUrl, 'http://vu-movie.lan:8080');
  assert.equal(pushes[0].reason, 'auto:added+reordered+updated');
  assert.deepEqual(pushes[0].ids.slice(0, 2), [e.id, c.id], 'the push carries the enabled items in order');
  assert.ok(!pushes[0].ids.includes(d.id), 'the disabled one is not on the box');
  const status = autopush.status();
  assert.equal(status.last.ok, true);
  assert.equal(status.last.entries, pushes[0].ids.length);
  assert.equal(status.last.via, 'fake');
  assert.equal(status.counters.pushes, 1);
  assert.equal(status.pending, null);

  // A deleted stream: the API syncs the playlist, the push follows.
  await store.removeStream(c.id);
  await playlist.sync();
  await autopush._settle();
  assert.equal(pushes.length, 2);
  assert.equal(pushes[1].ids[0], e.id);
  assert.ok(!pushes[1].ids.includes(c.id));
  assert.equal(pushes[1].reason, 'auto:stream-deleted');
});

test('a change during a push schedules one more push; a failed push is reported, not thrown', async () => {
  autopush._reset();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const seen = [];
  autopush._configure({
    publish: async (baseUrl, options) => {
      seen.push(options.reason);
      if (seen.length === 1) await gate;
      if (seen.length === 2) return { built: { count: 0 }, result: { ok: false, error: 'FTP refused' }, epg: null, warnings: [] };
      return { built: { count: 1 }, result: { ok: true, transport: { via: 'fake' } }, epg: null, warnings: [] };
    },
    delayMs: 0,
  });
  config.saveConfig({ enigma2: { autoPush: true } });
  autopush.start();
  const first = autopush.pushNow('first');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(autopush.status().running, true);
  autopush.schedule('while-running');
  assert.equal(autopush.status().pending, null, 'queued behind the running push, not timed');
  release();
  await first;
  await autopush._settle();
  assert.deepEqual(seen, ['auto:first', 'auto:while-running']);
  const status = autopush.status();
  assert.equal(status.last.ok, false);
  assert.equal(status.last.error, 'FTP refused');
  assert.equal(status.counters.failures, 1);
  assert.equal(status.counters.pushes, 1);

  // Without any base URL the push is skipped with a clear reason.
  config.saveConfig({ app: { baseUrl: '' } });
  autopush.rememberBaseUrl('http://192.168.1.20:8080/');
  assert.equal(autopush.baseUrlForPush(), 'http://192.168.1.20:8080', 'the URL the browser used, trailing slash dropped');
  autopush._reset();
  autopush._configure({ publish: fakePublish, delayMs: 0 });
  autopush.start();
  const originalInterfaces = os.networkInterfaces;
  os.networkInterfaces = () => ({ lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }] });
  try {
    assert.equal(autopush.baseUrlForPush(), '');
    const outcome = await autopush.pushNow('no-url');
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /Base URL/);
  } finally {
    os.networkInterfaces = originalInterfaces;
  }
  os.networkInterfaces = () => ({ eth0: [{ family: 'IPv4', internal: false, address: '10.0.0.5' }] });
  try {
    assert.equal(autopush.baseUrlForPush(), `http://10.0.0.5:${config.getConfig().app.port}`, 'the LAN address with the listening port');
  } finally {
    os.networkInterfaces = originalInterfaces;
  }
  autopush._reset();
  config.saveConfig({ enigma2: { autoPush: false }, app: { baseUrl: '' } });
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('PUT /api/config: switching Auto push on pushes the current list once; GET /api/playlist/autopush reports', async (t) => {
  const express = (await import('express')).default;
  const http = await import('node:http');
  const { default: api } = await import('../src/http/api.js');
  const { default: playlistApi } = await import('../src/playlist/api.js');
  const app = express();
  app.use(express.json());
  app.use('/api', api);
  app.use('/api/playlist', playlistApi);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  autopush._reset();
  autopush._configure({ publish: fakePublish, delayMs: 0 });
  pushes.length = 0;
  config.saveConfig({ enigma2: { autoPush: false }, app: { baseUrl: '' } });

  let res = await fetch(`${base}/api/config`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enigma2: { autoPush: true } }) });
  assert.equal(res.status, 200);
  await autopush._settle();
  assert.equal(pushes.length, 1, 'turning it on pushes once');
  assert.equal(pushes[0].reason, 'auto:auto-push-enabled');
  assert.equal(pushes[0].baseUrl, base, 'without a configured base URL the one the browser used');

  res = await fetch(`${base}/api/config`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enigma2: { ftpPort: 2121 } }) });
  assert.equal(res.status, 200);
  await autopush._settle();
  assert.equal(pushes.length, 1, 'a setting that does not change the bouquet pushes nothing');

  res = await fetch(`${base}/api/config`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enigma2: { serviceType: 5002 } }) });
  await autopush._settle();
  assert.equal(pushes.length, 2, 'another player → the bouquet is rewritten');
  assert.equal(pushes[1].reason, 'auto:settings');

  const status = await (await fetch(`${base}/api/playlist/autopush`)).json();
  assert.equal(status.ok, true);
  assert.equal(status.enabled, true);
  assert.equal(status.last.ok, true);
  assert.equal(status.counters.pushes, 2);
  autopush._reset();
  config.saveConfig({ enigma2: { autoPush: false, serviceType: 4097 } });
});
