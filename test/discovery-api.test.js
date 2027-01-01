import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vu-movie-discovery-api-'));
process.env.CONFIG_FILE = path.join(directory, 'vumovie.json');
process.env.TMDB_API_KEY = 'test-api-key';
process.env.LOG_LEVEL = 'warn';

const nativeFetch = globalThis.fetch;
const store = await import('../src/streams/store.js');
const { createApp } = await import('../src/http/server.js');

test('playlist history and discovery endpoints are available through the HTTP API', async (t) => {
  const externalCalls = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    externalCalls.push(url);
    if (url.pathname === '/3/trending/all/week') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ results: [{ id: 700, media_type: 'movie', title: 'Trending API Title', release_date: '2026-05-01', vote_average: 8.3, vote_count: 800 }] }),
      };
    }
    throw new Error(`unexpected TMDB request ${url.pathname}`);
  };
  const app = createApp();
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  t.after(async () => {
    globalThis.fetch = nativeFetch;
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  await store.createStream({
    id: 'api-history-stream',
    title: 'Historical Addition',
    year: 2023,
    kind: 'movie',
    candidate: { url: 'https://cdn.example/history.m3u8', kind: 'hls' },
  });
  const playlistResponse = await nativeFetch(`${base}/api/playlist`);
  assert.equal(playlistResponse.status, 200);
  const historyResponse = await nativeFetch(`${base}/api/playlist/history`);
  const history = await historyResponse.json();
  assert.equal(historyResponse.status, 200);
  assert.equal(history.count, 1);
  assert.equal(history.history[0].title, 'Historical Addition');

  const discoveryResponse = await nativeFetch(`${base}/api/discovery/trending?type=all&window=week`);
  const data = await discoveryResponse.json();
  assert.equal(discoveryResponse.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.items[0].title, 'Trending API Title');
  assert.equal(externalCalls.length, 1);
});

test('discover rails leave out titles that are in the playlist or were removed from it, unless asked', async (t) => {
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/3/trending/movie/week') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ results: [
          { id: 701, title: 'Historical Addition', release_date: '2023-03-01', vote_average: 7.1, vote_count: 500 },
          { id: 702, title: 'Gone From The List', release_date: '2021-03-01', vote_average: 7.2, vote_count: 500 },
          { id: 703, title: 'Still Unknown', release_date: '2026-03-01', vote_average: 7.3, vote_count: 500 },
        ] }),
      };
    }
    throw new Error(`unexpected TMDB request ${url.pathname}`);
  };
  const app = createApp();
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  t.after(async () => {
    globalThis.fetch = nativeFetch;
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  // One title removed from the playlist by hand …
  await store.createStream({
    id: 'api-removed-stream', title: 'Gone From The List', year: 2021, kind: 'movie',
    candidate: { url: 'https://cdn.example/gone.m3u8', kind: 'hls' },
  });
  await nativeFetch(`${base}/api/playlist`);
  const removed = await nativeFetch(`${base}/api/playlist/items/api-removed-stream`, { method: 'DELETE' });
  assert.equal(removed.status, 200);

  const removals = await (await nativeFetch(`${base}/api/playlist/removals`)).json();
  assert.equal(removals.count, 1);
  assert.equal(removals.hidden, 1);
  assert.equal(removals.removals[0].title, 'Gone From The List');
  assert.equal(removals.removals[0].watch, null, 'never played');
  assert.equal(removals.watchedPercent, 75);

  // … the first test's title still in the playlist: both are hidden, the list is topped up.
  const hidden = await (await nativeFetch(`${base}/api/discovery/trending?type=movie&window=week&limit=2`)).json();
  assert.equal(hidden.ok, true);
  assert.deepEqual(hidden.items.map((item) => item.title), ['Still Unknown']);
  assert.deepEqual(hidden.hidden.map((entry) => [entry.title, entry.state]), [
    ['Historical Addition', 'in-playlist'], ['Gone From The List', 'removed'],
  ]);

  const shown = await (await nativeFetch(`${base}/api/discovery/trending?type=movie&window=week&includeKnown=true`)).json();
  assert.deepEqual(shown.items.map((item) => item.title), ['Historical Addition', 'Gone From The List', 'Still Unknown']);
  assert.equal(shown.items[0].known.state, 'in-playlist');
  assert.equal(shown.items[1].known.state, 'removed');
  assert.equal(shown.items[2].known, undefined);
  assert.deepEqual(shown.hidden, []);

  // "Show it again": the removed title is back in the rail, the record stays.
  const forget = await nativeFetch(`${base}/api/playlist/removals/${removals.removals[0].eventId}/forget`, { method: 'POST' });
  assert.equal(forget.status, 200);
  const after = await (await nativeFetch(`${base}/api/discovery/trending?type=movie&window=week`)).json();
  assert.deepEqual(after.items.map((item) => item.title), ['Gone From The List', 'Still Unknown']);
  assert.equal((await (await nativeFetch(`${base}/api/playlist/removals`)).json()).hidden, 0);
  assert.equal((await nativeFetch(`${base}/api/playlist/removals/nope/forget`, { method: 'POST' })).status, 404);

  // "Put back": a removed title whose stream still exists returns to the
  // playlist in one click (the recovery path for wrongly removed titles).
  await store.createStream({
    id: 'api-restore-stream', title: 'Back In The Playlist', year: 2022, kind: 'movie',
    candidate: { url: 'https://cdn.example/restore.m3u8', kind: 'hls' },
  });
  await nativeFetch(`${base}/api/playlist`);
  await nativeFetch(`${base}/api/playlist/items/api-restore-stream`, { method: 'DELETE' });
  const restoreEvent = (await (await nativeFetch(`${base}/api/playlist/removals`)).json())
    .removals.find((entry) => entry.streamId === 'api-restore-stream');
  assert.ok(restoreEvent, 'the removal is recorded');
  const restore = await nativeFetch(`${base}/api/playlist/removals/${restoreEvent.eventId}/restore`, { method: 'POST' });
  assert.equal(restore.status, 200);
  const restored = await restore.json();
  assert.equal(restored.restored, true);
  assert.equal(restored.streamId, 'api-restore-stream');
  assert.ok(restored.items.some((item) => item.streamId === 'api-restore-stream'), 'the title is back in the playlist');
  const restoredItems = await (await nativeFetch(`${base}/api/playlist`)).json();
  assert.ok(restoredItems.items.some((item) => item.streamId === 'api-restore-stream'));
  // The history record stays, and the title is no longer hidden from search.
  assert.equal((await nativeFetch(`${base}/api/playlist/removals/nope/restore`, { method: 'POST' })).status, 404);
  // A removal whose stream is gone cannot be restored — it needs a re-resolve.
  const gone = await store.createStream({
    id: 'api-gone-stream', title: 'Stream Deleted', year: 2020, kind: 'movie',
    candidate: { url: 'https://cdn.example/gone2.m3u8', kind: 'hls' },
  });
  await nativeFetch(`${base}/api/playlist`);
  await nativeFetch(`${base}/api/playlist/items/api-gone-stream`, { method: 'DELETE' });
  await store.removeStream(gone.id);
  const goneEvent = (await (await nativeFetch(`${base}/api/playlist/removals`)).json())
    .removals.find((entry) => entry.streamId === 'api-gone-stream');
  const goneRestore = await nativeFetch(`${base}/api/playlist/removals/${goneEvent.eventId}/restore`, { method: 'POST' });
  assert.equal(goneRestore.status, 404);
  assert.match((await goneRestore.json()).error, /no longer exists/);

  const plays = await (await nativeFetch(`${base}/api/playlist/plays`)).json();
  assert.equal(plays.ok, true);
  assert.equal(plays.count, 0);
  assert.equal(plays.minPlaySeconds, 30);
});

test('the History tab endpoint merges playlist, removals and plays into one row per title', async (t) => {
  const history = await import('../src/playlist/history.js');
  const app = createApp();
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;

  // Historical Addition is in the playlist (test 1), Gone From The List was
  // removed (test 2); a third title was only ever played (a browser preview).
  history.recordPlay({ streamId: 'api-history-stream', title: 'Historical Addition', year: 2023, playheadSec: 5000, durationSec: 6000, endedAt: '2026-10-22T21:00:00Z' });
  history.recordPlay({ streamId: 'api-removed-stream', title: 'Gone From The List', year: 2021, playheadSec: 600, durationSec: 6000, endedAt: '2026-10-21T21:00:00Z' });
  history.recordPlay({ streamId: 'preview-only', title: 'Only Previewed', year: 2020, playheadSec: 300, endedAt: '2026-10-20T21:00:00Z' });

  const viewing = await (await nativeFetch(`${base}/api/playlist/viewing`)).json();
  assert.equal(viewing.ok, true);
  const byTitle = Object.fromEntries(viewing.rows.map((row) => [row.title, row]));
  assert.equal(byTitle['Historical Addition'].state, 'in-playlist');
  assert.equal(byTitle['Historical Addition'].watch.seen, true);
  assert.equal(byTitle['Gone From The List'].state, 'removed');
  assert.equal(byTitle['Gone From The List'].removal.forgotten, true, 'forgotten in the previous test');
  assert.equal(byTitle['Gone From The List'].watch.percent, 10);
  assert.equal(byTitle['Only Previewed'].state, 'gone');
  assert.equal(byTitle['Back In The Playlist'].state, 'in-playlist', 'restored in the previous test');
  assert.equal(byTitle['Only Previewed'].watch.percent, null);
  // Stream Deleted (the removal whose stream is gone) stays listed as removed and hidden.
  assert.deepEqual(viewing.counts, { titles: 5, seen: 1, played: 2, removed: 2, hidden: 1, watcharr: 0 });

  // "Not seen" by title covers a title whose stream is gone.
  const dropped = await (await nativeFetch(`${base}/api/playlist/plays/preview-only?title=Only%20Previewed&year=2020`, { method: 'DELETE' })).json();
  assert.equal(dropped.dropped, 1);
  const after = await (await nativeFetch(`${base}/api/playlist/viewing`)).json();
  assert.equal(after.counts.titles, 4);
});
