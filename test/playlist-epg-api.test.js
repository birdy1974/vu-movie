import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vumovie-epg-api-'));
process.env.CONFIG_FILE = path.join(tmp, 'config.json');
process.env.LOG_LEVEL = 'error';
const config = await import('../src/core/config.js');
const store = await import('../src/streams/store.js');
const { default: playlistApi } = await import('../src/playlist/api.js');

const boxDir = path.join(tmp, 'box');
fs.mkdirSync(boxDir);
fs.writeFileSync(path.join(boxDir, 'bouquets.tv'), '#NAME Bouquets\n');
config.saveConfig({ enigma2: { host: 'fake-box.test', rootDir: boxDir, ftpEnabled: false, serviceType: 5002 }, scraper: { probeCandidates: false }, playlist: { prewarmEnabled: false } });

const app = express();
app.use(express.json());
app.use('/api/playlist', playlistApi);
const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (String(url).includes('fake-box.test')) {
    if (String(url).includes('/web/about')) return new Response('<e2model>Duo2</e2model>', { status: 200 });
    if (String(url).includes('servicelistreload')) return new Response('OK', { status: 200 });
    if (String(url).includes('getservices')) return new Response('<e2service>ok</e2service>', { status: 200 });
  }
  return originalFetch(url, options);
};
async function push(body) {
  const res = await originalFetch(`${base}/api/playlist/enigma2`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return res.json();
}

test('playlist API keeps bouquet success separate from an EPG installation failure and dry runs write nothing', async (t) => {
  t.after(async () => {
    globalThis.fetch = originalFetch;
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); });
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  await store.createStream({ title: 'Movie', description: 'A plot', candidate: { url: 'http://cdn.test/movie.mp4', kind: 'file' } });
  const dry = await push({ action: 'push', dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.epg, null);
  assert.deepEqual(fs.readdirSync(boxDir), ['bouquets.tv']);
  const result = await push({ action: 'push' });
  assert.equal(result.ok, true);
  assert.equal(result.reloadOk, true);
  assert.equal(result.epg.state, 'error');
  assert.match(result.epg.message, /EPG installation needs FTP/);
  assert.match(fs.readFileSync(path.join(boxDir, 'userbouquet.vu-movie.tv'), 'utf8'), /5002:0:1:/);
  // The push answers with the bundle of both bouquets: the UI reads the total
  // from `count` and the file/player fields from the movie bouquet.
  assert.equal(result.bouquet.count, 1);
  assert.equal(result.bouquet.movie.fileName, 'userbouquet.vu-movie.tv');
  assert.equal(result.bouquet.movie.serviceType, 5002);
  assert.equal(result.bouquet.movie.player, 'ServiceApp exteplayer3');
});

test('bouquet + EPG pushes cannot interleave, and a failure does not block later pushes', async () => {
  const { serialPlaylistPush } = await import('../src/playlist/api.js');
  const order = [];
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  const first = serialPlaylistPush(async () => { order.push('first bouquet'); await hold; order.push('first EPG'); });
  const second = serialPlaylistPush(async () => { order.push('second bouquet'); order.push('second EPG'); });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['first bouquet']);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['first bouquet', 'first EPG', 'second bouquet', 'second EPG']);
  await assert.rejects(serialPlaylistPush(async () => { throw new Error('broken FTP'); }), /broken FTP/);
  assert.equal(await serialPlaylistPush(async () => 'still works'), 'still works');
});

test('a plot found during the push is published in the same push', async (t) => {
  // Regression: enrichment used to run AFTER the bouquet push, on copies of
  // the entries, while the EPG was built from the bouquet's pre-enrichment
  // objects — a plot fetched at push time never reached the box, and every
  // plot-less entry published "No plot available" until some later push
  // found it stored. Enrichment now runs first, on the pushed objects.
  const { publishPlaylist } = await import('../src/playlist/publish.js');
  const { buildBouquet } = await import('../src/enigma2/index.js');
  const playlist = await import('../src/playlist/index.js');
  const stream = await store.createStream({ title: 'Enrich Film', year: 2024, candidate: { url: 'http://cdn.test/enrich.mp4', kind: 'file' } });
  await playlist.saveItems([{ streamId: stream.id, enabled: true }]);

  const fileFetch = globalThis.fetch;
  const oldKey = config.getConfig().metadata.tmdbApiKey;
  config.getConfig().metadata.tmdbApiKey = 'fixture-key';
  globalThis.fetch = async (url, options) => {
    if (String(url).includes('themoviedb.org')) {
      return new Response(JSON.stringify({ results: [{ id: 7, title: 'Enrich Film', release_date: '2024-03-01', overview: 'An enriched plot.' }] }), { status: 200 });
    }
    return fileFetch(url, options);
  };
  t.after(() => { globalThis.fetch = fileFetch; config.getConfig().metadata.tmdbApiKey = oldKey; });

  const pushedEntries = [];
  const files = new Map();
  const transportForEpg = (_cfg, dir) => ({
    list: () => new Set(files.get(dir)?.keys() || []),
    read: (name) => files.get(dir)?.get(name) ?? null,
    writeAtomic: (name, content) => { if (!files.has(dir)) files.set(dir, new Map()); files.get(dir).set(name, content); },
  });

  const outcome = await publishPlaylist('http://nas:8080', { reason: 'test' }, {
    pushBouquet: async (entries, { name }) => {
      pushedEntries.push(...entries);
      return { ok: true, reloadOk: true, bouquet: buildBouquet({ name, entries }) };
    },
    transportForEpg,
  });
  assert.equal(outcome.result.ok, true);
  assert.equal(pushedEntries.length, 1);
  assert.equal(pushedEntries[0].plot, 'An enriched plot.', 'the bouquet push itself carries the enriched entry');
  assert.equal(outcome.epg.plots.missing, 0);
  const published = JSON.parse(files.get('/etc/epgimport').get('vumovie.json'));
  assert.equal(published.items.length, 1);
  assert.equal(published.items[0].plot, 'An enriched plot.', 'and the EPG published in the same push carries it too');
});

test('EPG is still published when the service-list reload fails', async () => {
  // Regression: the EPG attempt used to be skipped whenever the movie
  // bouquet's servicelistreload failed while series were also pushed —
  // boxes with different reload endpoints got bouquets but never any EPG.
  // The receiver helper validates the bouquet files on disk, so the reload
  // must not gate the EPG.
  const { publishPlaylist } = await import('../src/playlist/publish.js');
  const { buildBouquet } = await import('../src/enigma2/index.js');
  const playlist = await import('../src/playlist/index.js');
  const movie = await store.createStream({ title: 'Reload Film', description: 'A plot', candidate: { url: 'http://cdn.test/reload.mp4', kind: 'file' } });
  const episode = await store.createStream({ title: 'Reload Show S01E01', kind: 'series', season: 1, episode: 1, candidate: { url: 'http://cdn.test/reload-s01e01.mp4', kind: 'file' } });
  await playlist.saveItems([{ streamId: movie.id, enabled: true }, { streamId: episode.id, enabled: true }]);

  const files = new Map();
  const transportForEpg = (_cfg, dir) => ({
    list: () => new Set(files.get(dir)?.keys() || []),
    read: (name) => files.get(dir)?.get(name) ?? null,
    writeAtomic: (name, content) => { if (!files.has(dir)) files.set(dir, new Map()); files.get(dir).set(name, content); },
  });
  const names = [];
  const outcome = await publishPlaylist('http://nas:8080', { reason: 'test' }, {
    pushBouquet: async (entries, { name }) => {
      names.push(name);
      return { ok: true, reloadOk: false, bouquet: buildBouquet({ name, entries }) };
    },
    transportForEpg,
  });
  assert.equal(names.length, 2, 'both bouquets were pushed');
  assert.equal(outcome.result.ok, true);
  assert.equal(outcome.epg.state, 'queued', 'EPG attempted despite the failed reload');
  const published = JSON.parse(files.get('/etc/epgimport').get('vumovie.json'));
  assert.equal(published.items.length, 2, 'movie and episode both in the EPG data');
});
