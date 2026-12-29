import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vu-movie-seasons-'));
process.env.CONFIG_FILE = path.join(tmp, 'vumovie.json');
process.env.LOG_LEVEL = 'warn';

const config = await import('../src/core/config.js');
const store = await import('../src/streams/store.js');
const playlist = await import('../src/playlist/index.js');
const { default: playlistApi } = await import('../src/playlist/api.js');

config.saveConfig({
  enigma2: { autoPush: false, ftpEnabled: false, serviceType: 4097 },
  subtitles: { autoSearch: false }, scraper: { probeCandidates: false },
  playlist: { prewarmEnabled: false, autoRepairEnabled: false },
});

const app = express();
app.use(express.json());
app.use('/api/playlist', playlistApi);
const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (method, url, body) => {
  const res = await fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};

const episode = (id, show, season, ep, year = 2002) => store.createStream({
  id, title: `${show} S${String(season).padStart(2, '0')}E${String(ep).padStart(2, '0')}`, year, kind: 'series', sourceId: 't',
  season, episode: ep, candidate: { url: `https://cdn.example/${id}.mp4`, kind: 'file' },
});
const movie = (id, title, year) => store.createStream({ id, title, year, kind: 'movie', sourceId: 't', candidate: { url: `https://cdn.example/${id}.mp4`, kind: 'file' } });

test('a season is one unit: its episodes stay together and in episode order however they were added', async () => {
  // Added out of order and interleaved with a movie.
  await episode('w12', 'The Wire', 1, 2);
  await movie('heat', 'Heat', 1995);
  await episode('w11', 'The Wire', 1, 1);
  await episode('w21', 'The Wire', 2, 1);
  await episode('w13', 'The Wire', 1, 3);
  const items = await playlist.entries();
  const order = items.map((item) => item.streamId);
  // Newest first on sync, so S01E03 came on top; S01E02's season sits where
  // its first episode landed, with the season's other episodes pulled to it.
  const s1 = order.filter((id) => ['w11', 'w12', 'w13'].includes(id));
  assert.deepEqual(s1, ['w11', 'w12', 'w13'], 'episode order inside the season');
  const first = order.indexOf('w11');
  assert.deepEqual(order.slice(first, first + 3), ['w11', 'w12', 'w13'], 'contiguous');
  assert.ok(order.includes('heat') && order.includes('w21'));
  const groups = await playlist.seasonGroups();
  assert.deepEqual(groups.map((g) => [g.show, g.season, g.streamIds.length, g.enabled]).sort((a, b) => a[1] - b[1]), [['The Wire', 1, 3, 3], ['The Wire', 2, 1, 1]]);
  assert.match(groups[0].key, /^season:/);
  const wire = items.find((item) => item.streamId === 'w12');
  assert.equal(wire.group.show, 'The Wire');
  assert.equal(wire.group.season, 1);
  assert.equal(wire.group.episode, 2);
  assert.equal(items.find((item) => item.streamId === 'heat').group, null);

  // Reordering: a season moves as a block; an episode dropped in the middle
  // of another season goes back to its own.
  await playlist.reorder(['heat', 'w21', 'w12', 'w11', 'w13']);
  const after = (await playlist.entries()).map((item) => item.streamId);
  assert.deepEqual(after, ['heat', 'w21', 'w11', 'w12', 'w13']);
  await playlist.reorder(['w11', 'w21', 'w12', 'heat', 'w13']);
  const again = (await playlist.entries()).map((item) => item.streamId);
  assert.deepEqual(again, ['w11', 'w12', 'w13', 'w21', 'heat'], 'the season claims the position of its first episode');
});

test('the bouquets split movies (vu-movie) from series (vu-series); episodes oldest first; markers on request', async () => {
  const built = await playlist.bouquets('http://nas:8080');
  // Movies: one bouquet, the movie alone.
  assert.equal(built.movie.fileName, 'userbouquet.vu-movie.tv');
  const movieTop = built.movie.text.split('\n').filter((line) => line.startsWith('#DESCRIPTION')).map((line) => line.slice(13));
  assert.deepEqual(movieTop, ['Heat (1995)']);
  // Series: one bouquet, the two seasons as nested files.
  assert.equal(built.series.fileName, 'userbouquet.vu-series.tv');
  const top = built.series.text.split('\n').filter((line) => line.startsWith('#DESCRIPTION')).map((line) => line.slice(13));
  assert.deepEqual(top, ['The Wire S01', 'The Wire S02']);
  assert.deepEqual(built.series.children.map((child) => child.name), ['The Wire S01', 'The Wire S02']);
  const s1 = built.series.children[0].text.split('\n').filter((line) => line.startsWith('#SERVICE')).map((line) => line.slice(line.lastIndexOf(':') + 1));
  assert.deepEqual(s1, ['The Wire S01E01', 'The Wire S01E02', 'The Wire S01E03']);
  assert.equal(built.movie.entries, 1);
  assert.equal(built.series.entries, 4);
  assert.equal(built.count, 5);

  config.saveConfig({ enigma2: { seriesLayout: 'markers' } });
  const flat = await playlist.bouquets('http://nas:8080');
  const names = flat.series.text.split('\n').filter((line) => line.startsWith('#SERVICE')).map((line) => line.slice(line.lastIndexOf(':') + 1));
  assert.deepEqual(names, ['The Wire', 'The Wire - Season 1', 'The Wire S01E01', 'The Wire S01E02', 'The Wire S01E03', 'The Wire - Season 2', 'The Wire S02E01']);
  assert.equal(flat.series.markers, 3);
  assert.ok(!flat.movie.text.includes('The Wire'), 'movies never carry series entries');
  config.saveConfig({ enigma2: { seriesLayout: 'seasons' } });
});

test('season routes: one patch / one removal for every episode; GET carries groups', async (t) => {
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); }));
  const list = await call('GET', '/api/playlist');
  assert.equal(list.status, 200);
  assert.equal(list.body.groups.length, 2);
  const s1 = list.body.groups.find((g) => g.season === 1);
  assert.deepEqual(list.body.items.filter((item) => item.group?.key === s1.key).map((item) => item.streamId), ['w11', 'w12', 'w13']);
  const key = encodeURIComponent(s1.key);

  let res = await call('PATCH', `/api/playlist/groups/${key}`, { enabled: false });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.streamIds, ['w11', 'w12', 'w13']);
  assert.equal(res.body.items.filter((item) => item.group?.key === s1.key).every((item) => item.enabled === false), true);
  assert.equal(res.body.items.find((item) => item.streamId === 'w21').enabled, true, 'the other season untouched');
  assert.equal(res.body.groups.find((g) => g.season === 1).enabled, 0);
  const disabled = await playlist.bouquets('http://nas:8080');
  assert.ok(!disabled.series.text.includes('Season 1'), 'a disabled season leaves the series bouquet');
  assert.ok(disabled.movie.text.includes('Heat (1995)'), 'the movie stays in the movie bouquet');

  res = await call('PATCH', `/api/playlist/groups/${key}`, { enabled: true, templateId: 'tpl-x' });
  assert.equal(res.body.items.filter((item) => item.group?.key === s1.key).every((item) => item.enabled && item.templateId === 'tpl-x'), true);

  res = await call('PATCH', '/api/playlist/groups/season%3Anope', { enabled: true });
  assert.equal(res.status, 404);

  res = await call('DELETE', `/api/playlist/groups/${key}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.removed, 3);
  assert.deepEqual(res.body.items.map((item) => item.streamId), ['w21', 'heat']);
  assert.deepEqual(playlist.removalHistory().filter((event) => event.title.startsWith('The Wire S01')).map((event) => event.reason), ['removed', 'removed', 'removed']);
  assert.ok(await store.getStream('w11'), 'the streams themselves stay');

  const s2 = res.body.groups.find((g) => g.season === 2);
  res = await call('DELETE', `/api/playlist/groups/${encodeURIComponent(s2.key)}/streams`);
  assert.equal(res.status, 200);
  assert.equal(res.body.deleted, 1);
  assert.equal(await store.getStream('w21'), null);
  assert.deepEqual(res.body.items.map((item) => item.streamId), ['heat']);
  fs.rmSync(tmp, { recursive: true, force: true });
});
