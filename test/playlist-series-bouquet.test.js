/**
 * Series entries must never sit on the root of the movie bouquet (or of
 * bouquets.tv): they belong exclusively to vu-series (TV), with seasons nested
 * inside it.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vumovie-series-split-'));
process.env.CONFIG_FILE = path.join(tmp, 'config.json');
process.env.LOG_LEVEL = 'error';

const config = await import('../src/core/config.js');
const store = await import('../src/streams/store.js');
const playlist = await import('../src/playlist/index.js');
const enigma2 = await import('../src/enigma2/index.js');
const { publishPlaylist } = await import('../src/playlist/publish.js');
const { default: playlistApi } = await import('../src/playlist/api.js');
const { default: httpApi } = await import('../src/http/api.js');

const boxDir = path.join(tmp, 'box');
fs.mkdirSync(boxDir);
config.saveConfig({
  enigma2: { host: 'fake-box.test', rootDir: boxDir, ftpEnabled: false, serviceType: 4097, bouquetName: 'vu-movie', seriesBouquetName: 'vu-series' },
  scraper: { probeCandidates: false },
  playlist: { prewarmEnabled: false },
  subtitles: { autoSearch: false },
});

const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (String(url).includes('fake-box.test')) {
    if (String(url).includes('/web/about')) return new Response('<e2model>Duo2</e2model>', { status: 200 });
    if (String(url).includes('servicelistreload')) return new Response('OK', { status: 200 });
    if (String(url).includes('getservices')) return new Response('<e2service>ok</e2service>', { status: 200 });
  }
  return originalFetch(url, options);
};

const app = express();
app.use(express.json());
app.use('/api/playlist', playlistApi);
app.use('/api', httpApi);
const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (url, body = {}) => {
  const res = await originalFetch(`${base}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};

const movie = await store.createStream({ id: 'movie-1', title: 'Heat', year: 1995, kind: 'movie', candidate: { url: 'http://cdn.test/heat.mp4', kind: 'file' } });
// A series stream whose season/episode could not be parsed still carries
// kind: 'series'. It used to be mistaken for a movie and written directly
// onto the root of vu-movie (TV).
const looseSeries = await store.createStream({ id: 'series-1', title: 'The Show', kind: 'series', candidate: { url: 'http://cdn.test/show.mp4', kind: 'file' } });
const episode = await store.createStream({ id: 'series-2', title: 'The Show S01E01', kind: 'series', season: 1, episode: 1, candidate: { url: 'http://cdn.test/show-s01e01.mp4', kind: 'file' } });
await playlist.saveItems([
  { streamId: movie.id, enabled: true },
  { streamId: looseSeries.id, enabled: true },
  { streamId: episode.id, enabled: true },
]);

test('series are classified by kind even without a season number', () => {
  assert.equal(enigma2.isSeriesEntry({ kind: 'series', title: 'The Show' }), true);
  assert.equal(enigma2.isSeriesEntry({ kind: 'tv' }), true);
  assert.equal(enigma2.isSeriesEntry({ kind: 'movie' }), false);
  const { movie: m, series: s } = enigma2.previewBouquets([
    { title: 'Heat', url: 'http://nas/heat.ts', kind: 'movie' },
    { title: 'The Show', url: 'http://nas/show.ts', kind: 'series' },
    { title: 'The Show S01E01', url: 'http://nas/e1.ts', kind: 'series', series: 'The Show', season: 1, episode: 1 },
  ]);
  assert.equal(m.entries, 1, 'the movie bouquet carries only movies');
  assert.equal(s.entries, 2, 'both series entries land in the series bouquet');
});

after(async () => {
  globalThis.fetch = originalFetch;
  await new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); });
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('a playlist push keeps every series entry in vu-series (TV), never on the movie bouquet root', async () => {
  fs.writeFileSync(path.join(boxDir, 'bouquets.tv'), '#NAME Bouquets (TV)\n#SERVICE 1:7:1:0:0:0:0:0:0:0:FROM BOUQUET "userbouquet.favourites.tv" ORDER BY bouquet\n');
  // A leftover legacy season file from an older push must not reappear at the
  // root of the bouquet list on reload.
  fs.writeFileSync(path.join(boxDir, 'userbouquet.vu-series.old-s01.tv'), '#NAME Old S01\n');
  fs.appendFileSync(path.join(boxDir, 'bouquets.tv'), '#SERVICE 1:7:1:0:0:0:0:0:0:0:FROM BOUQUET "userbouquet.vu-series.old-s01.tv" ORDER BY bouquet\n');

  const preview = await call('/api/playlist/enigma2', {});
  assert.equal(preview.status, 200);
  assert.equal(preview.body.bouquet.movie.entries, 1);
  assert.equal(preview.body.movie.entries, 1);
  assert.equal(preview.body.series.entries, 2);
  assert.ok(!preview.body.movie.text.includes('The Show'), 'preview movie bouquet has no series');

  const outcome = await publishPlaylist('http://nas:8080', { reason: 'test' });
  assert.equal(outcome.result.ok, true);
  const movieText = fs.readFileSync(path.join(boxDir, 'userbouquet.vu-movie.tv'), 'utf8');
  const seriesText = fs.readFileSync(path.join(boxDir, 'userbouquet.vu-series.tv'), 'utf8');
  const index = fs.readFileSync(path.join(boxDir, 'bouquets.tv'), 'utf8');

  assert.ok(movieText.startsWith('#NAME vu-movie (TV)\n'));
  assert.equal((movieText.match(/^#SERVICE /gm) || []).length, 1, 'only the movie sits on the movie bouquet root');
  assert.ok(movieText.includes('Heat (1995)'));
  assert.ok(!movieText.includes('The Show'), 'no series entry on the movie bouquet root');

  assert.ok(seriesText.startsWith('#NAME vu-series (TV)\n'));
  assert.ok(seriesText.includes('The Show'), 'the season-less series is in vu-series (TV)');
  assert.ok(seriesText.includes('FROM BOUQUET "subbouquet.vu-series.the-show-s01.tv"'), 'the season is nested inside it');
  assert.ok(fs.readFileSync(path.join(boxDir, 'subbouquet.vu-series.the-show-s01.tv'), 'utf8').includes('The Show S01E01'));

  assert.ok(index.includes('userbouquet.vu-movie.tv'));
  assert.ok(index.includes('userbouquet.vu-series.tv'));
  assert.ok(!index.includes('old-s01') && !index.includes('the-show-s01'), 'no season bouquets at the root of bouquets.tv');
  assert.ok(!fs.existsSync(path.join(boxDir, 'userbouquet.vu-series.old-s01.tv')), 'the orphaned legacy season file is removed');
  assert.ok(fs.existsSync(path.join(boxDir, 'subbouquet.vu-series.the-show-s01.tv')), 'the sibling’s live season file is kept');
});

test('the legacy /api/enigma2/push route also splits movies from series', async () => {
  const outcome = await call('/api/enigma2/push', { dryRun: true });
  assert.equal(outcome.status, 200);
  assert.equal(outcome.body.ok, true);
  assert.equal(outcome.body.movie.bouquet.entries, 1, 'only the movie in vu-movie');
  assert.equal(outcome.body.series.bouquet.entries, 2, 'both series entries in vu-series');
  assert.ok(!outcome.body.movie.bouquet.text.includes('The Show'));
});
