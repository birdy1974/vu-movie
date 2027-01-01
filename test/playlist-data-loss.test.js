/**
 * The playlist must never lose items because the stream listing was partial
 * or the store could not answer.
 *
 * Reported: after installing a newer revision the playlist was empty of movies
 * and almost all series. Two mechanisms did that:
 *
 *   1. `store.listStreams()` was one `repo.listStreams(200)` page (preview
 *      streams included — every preview consumed a slot). `playlist.sync()`
 *      reads a stream missing from that listing as deleted: with more than
 *      200 rows the oldest ones — the movies, added first — left the playlist,
 *      landed in `removedStreamIds` and the removal history, and were hidden
 *      from Search as "already removed". Series survived longer only because
 *      their episodes were created later.
 *   2. `repo.listStreams()` swallowed a failing Postgres query and answered
 *      from the in-memory map, which after a restart holds nothing. Every
 *      playlist item then looked deleted and `sync()` emptied the playlist.
 *   3. `saveItemsNow()` capped the list at 300 items and recorded the overflow
 *      as removals, so titles past the cap disappeared from the playlist *and*
 *      from Search.
 *
 * Runs against the in-memory store and a throwaway config file.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vu-movie-playlist-loss-'));
process.env.CONFIG_FILE = path.join(directory, 'vumovie.json');
process.env.LOG_LEVEL = 'error';
delete process.env.DATABASE_URL;

const config = await import('../src/core/config.js');
config.loadConfig();
const { repo } = await import('../src/core/db.js');
const store = await import('../src/streams/store.js');
const playlist = await import('../src/playlist/index.js');

const created = [];

/** Put `count` streams in the store, ids `prefix-000…`, oldest first. */
async function seed(prefix, count, { start = Date.parse('2026-01-01T00:00:00Z'), kind = 'movie' } = {}) {
  for (let i = 0; i < count; i += 1) {
    const id = `${prefix}-${String(i).padStart(3, '0')}`;
    created.push(id);
    await repo.saveStream({
      id,
      token: `tok-${prefix}-${i}`,
      title: `${kind === 'series' ? 'Show' : 'Movie'} ${i}`,
      year: 2025,
      kind,
      upstream: { url: `https://cdn.example/${prefix}/${i}.mp4`, kind: 'file' },
      profile: {},
      payload: {},
      created_at: new Date(start + i * 60_000).toISOString(),
      updated_at: new Date(start + i * 60_000).toISOString(),
    });
  }
}

/** Empty the stream store and the playlist so one test cannot seed another. */
async function reset() {
  for (const id of created.splice(0)) await repo.deleteStream(id);
  config.saveConfig({
    playlist: { items: [], removedStreamIds: [], removalHistory: [], additionHistory: [], playHistory: [] },
  });
  // Anything the previous test created outside seed().
  for (const stream of await store.listStreams()) await repo.deleteStream(stream.id);
  await playlist.sync();
}

test('the playlist keeps every item when the library is larger than one 200-row page', async () => {
  await reset();
  // 210 streams: the first 120 are movies, the rest series episodes. The old
  // 200-row listing hid the 10 oldest — all movies — and sync() dropped them.
  await seed('loss', 210);
  const ids = Array.from({ length: 210 }, (_, i) => `loss-${String(i).padStart(3, '0')}`);
  config.saveConfig({
    playlist: {
      items: ids.map((streamId) => ({ streamId, enabled: true, addedAt: '2026-01-01T00:00:00.000Z' })),
      removedStreamIds: [],
      removalHistory: [],
      additionHistory: [],
    },
  });

  const listed = await store.listStreams();
  assert.equal(listed.length, 210, 'listStreams pages through the whole library, not one 200-row slice');
  assert.ok(listed.some((stream) => stream.id === 'loss-000'), 'the oldest stream is listed');

  const entries = await playlist.entries();
  assert.equal(entries.length, 210, 'every playlist item survives a sync');
  const kept = new Set(entries.map((entry) => entry.streamId));
  assert.ok(kept.has('loss-000'), 'the oldest movie is still in the playlist');
  assert.equal((config.getConfig().playlist.removedStreamIds || []).length, 0,
    'nothing was recorded as removed');
  assert.equal((config.getConfig().playlist.removalHistory || []).length, 0,
    'nothing went into the removal history (which also hides titles from Search)');
});

test('preview streams never push playlist items out of the listing', async () => {
  await reset();
  await seed('prev', 195);
  // 20 preview streams, newer than every real one — they used to fill the
  // 200-row window and evict real titles.
  for (let i = 0; i < 20; i += 1) {
    await repo.saveStream({
      id: `preview-${i}`, token: `tok-prev-${i}`, title: `Preview ${i}`, year: 2025, kind: 'movie',
      upstream: { url: `https://cdn.example/preview/${i}.m3u8`, kind: 'hls' }, profile: {},
      payload: { meta: { ephemeral: true } },
      created_at: new Date(Date.parse('2027-01-01T00:00:00Z') + i * 60_000).toISOString(),
      updated_at: new Date(Date.parse('2027-01-01T00:00:00Z') + i * 60_000).toISOString(),
    });
  }
  const listed = await store.listStreams();
  assert.equal(listed.length, 195, 'all real streams are listed');
  assert.ok(!listed.some((stream) => stream.id.startsWith('preview-')), 'previews are not listed');
});

test('a store that cannot answer never empties the playlist', async () => {
  await reset();
  await seed('loss', 3);
  // An item whose stream is not in the store, with a store that cannot be
  // asked whether it exists: sync() must leave it alone.
  config.saveConfig({
    playlist: {
      items: [
        { streamId: 'loss-000', enabled: true, addedAt: '2026-01-01T00:00:00.000Z' },
        { streamId: 'ghost-999', enabled: true, addedAt: '2026-01-01T00:00:00.000Z' },
      ],
      removedStreamIds: [],
      removalHistory: [],
      additionHistory: [],
    },
  });
  // The lookup for the item that is not in the listing fails (database
  // unreachable / degraded store). A failed lookup is not evidence of
  // deletion, so the item must stay.
  const realGetStream = repo.getStream;
  repo.getStream = async (id) => {
    if (String(id) === 'ghost-999') throw new Error('database unavailable');
    return realGetStream(id);
  };
  try {
    const answers = await store.existingStreamIds(['loss-000', 'ghost-999']);
    assert.equal(answers.get('loss-000'), true, 'the listed stream is positively present');
    assert.equal(answers.has('ghost-999'), false, 'a failed lookup answers nothing (not "gone")');

    await playlist.entries();
    const persisted = (config.getConfig().playlist.items || []).map((item) => item.streamId);
    assert.ok(persisted.includes('loss-000'), 'the item whose stream is listed stays');
    assert.ok(persisted.includes('ghost-999'), 'an item the store cannot confirm as gone stays too');
    assert.equal((config.getConfig().playlist.removedStreamIds || []).length, 0,
      'a failed lookup must not record a removal (that would hide the title from Search too)');
  } finally {
    repo.getStream = realGetStream;
  }
});

test('a stream that really is deleted still leaves the playlist', async () => {
  await reset();
  config.saveConfig({
    playlist: {
      items: [{ streamId: 'gone-1', enabled: true, addedAt: '2026-01-01T00:00:00.000Z' }],
      removedStreamIds: [], removalHistory: [], additionHistory: [],
    },
  });
  await repo.saveStream({
    id: 'gone-1', token: 'tok-gone-1', title: 'Gone', year: 2025, kind: 'movie',
    upstream: { url: 'https://cdn.example/gone.mp4', kind: 'file' }, profile: {}, payload: {},
    created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
  });
  await playlist.entries();
  await repo.deleteStream('gone-1');
  const entries = await playlist.entries();
  assert.ok(!entries.some((entry) => entry.streamId === 'gone-1'),
    'a positively deleted stream is dropped (the guard must not block real removals)');
});

test('a library larger than the old 300-item cap is not truncated into removals', async () => {
  await reset();
  await seed('cap', 320, { start: Date.parse('2026-06-01T00:00:00Z') });
  config.saveConfig({
    playlist: {
      items: Array.from({ length: 320 }, (_, i) => ({
        streamId: `cap-${String(i).padStart(3, '0')}`, enabled: true, addedAt: '2026-06-01T00:00:00.000Z',
      })),
      removedStreamIds: [], removalHistory: [], additionHistory: [],
    },
  });
  const entries = await playlist.entries();
  assert.equal(entries.length, 320, 'all 320 items stay in the playlist');
  assert.equal((config.getConfig().playlist.removedStreamIds || []).length, 0,
    'the cap must never record overflow as user removals (that also hides them from Search)');
});
