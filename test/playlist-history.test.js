import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vu-movie-add-history-'));
const configFile = path.join(directory, 'vumovie.json');
process.env.CONFIG_FILE = configFile;
process.env.LOG_LEVEL = 'warn';

const playlist = await import('../src/playlist/index.js');
const store = await import('../src/streams/store.js');

test('playlist-add history records each addition and survives removal and stream deletion', async () => {
  const stream = await store.createStream({
    id: 'history-stream-1',
    title: 'Arrival',
    year: 2016,
    kind: 'movie',
    poster: 'https://image.example/arrival.jpg',
    description: 'An alien contact story.',
    sourceId: 'history-test',
    candidate: { url: 'https://cdn.example/arrival.m3u8', kind: 'hls' },
  });

  // Legacy/new stream reconciliation counts as a playlist addition too.
  await playlist.entries();
  let history = await playlist.additionHistory();
  assert.equal(history.length, 1);
  assert.equal(history[0].title, 'Arrival');
  assert.equal(history[0].year, 2016);
  assert.equal(history[0].streamId, stream.id);

  await playlist.reorder([stream.id]);
  assert.equal((await playlist.additionHistory()).length, 1, 'reordering is not a new addition');

  await playlist.removeItem(stream.id);
  assert.deepEqual(await playlist.entries(), [], 'removed library streams are not silently re-added');
  history = await playlist.additionHistory();
  assert.equal(history.length, 1, 'removing the playlist item does not erase its history');

  await playlist.addItems([stream.id]);
  history = await playlist.additionHistory();
  assert.equal(history.length, 2, 'explicitly adding it again creates a second addition event');
  assert.ok(history.every((event) => event.title === 'Arrival'));

  await store.removeStream(stream.id);
  assert.deepEqual(await playlist.entries(), [], 'deleting the stream removes it only from the live playlist');
  history = await playlist.additionHistory();
  assert.equal(history.length, 2, 'deleting the stream keeps both recommendation events');
  assert.equal(history[0].title, 'Arrival');

  const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(saved.playlist.additionHistory.length, 2, 'the no-Postgres fallback is durable in config');
  assert.deepEqual(saved.playlist.removedStreamIds, [stream.id]);
});

test('a direct playlist-add request stores a title snapshot without relying on the current stream list', async () => {
  const stream = await store.createStream({
    id: 'history-stream-2',
    title: 'Severance',
    year: 2022,
    kind: 'series',
    candidate: { url: 'https://cdn.example/severance.m3u8', kind: 'hls' },
  });
  await playlist.addItems([stream.id]);
  await store.removeStream(stream.id);
  const history = await playlist.additionHistory();
  const severance = history.filter((event) => event.title === 'Severance');
  assert.equal(severance.length, 1);
  assert.equal(severance[0].kind, 'series');
  await store.removeStream('history-stream-2');
});

test('series identity: episodes are parsed from fields or the title, the show is the key, plays count per episode', async () => {
  const history = await import('../src/playlist/history.js');
  assert.deepEqual(history.episodeOf({ title: 'The Wire S01E02 - The Detail' }), { season: 1, episode: 2 });
  assert.deepEqual(history.episodeOf({ title: 'Breaking Bad 5x14' }), { season: 5, episode: 14 });
  assert.deepEqual(history.episodeOf({ title: 'Lost', season: 2, episode: 3 }), { season: 2, episode: 3 }, 'explicit fields win');
  assert.equal(history.episodeOf({ title: 'Heat (1995)' }), null);
  assert.equal(history.showTitle('The Wire S01E02 - The Detail'), 'The Wire');
  assert.equal(history.showTitle('Breaking Bad (2008) S05E14'), 'Breaking Bad (2008)');
  assert.equal(history.showTitle('Lost - 2x03'), 'Lost');
  assert.equal(history.showTitle('Heat'), 'Heat');
  assert.equal(history.episodeLabel(1, 2), 'S01E02');
  assert.equal(history.titleKey({ title: 'The Wire S01E02', kind: 'series' }), history.titleKey({ title: 'The Wire S02E05', kind: 'series' }), 'one key per show');
  assert.notEqual(history.titleKey({ title: 'The Wire S01E02', kind: 'movie' }), history.titleKey({ title: 'The Wire', kind: 'movie' }), 'movies keep their full title');

  const plays = [
    history.normalisePlay({ streamId: 'a', title: 'The Wire S01E01', kind: 'series', season: 1, episode: 1, playheadSec: 3400, durationSec: 3600, endedAt: '2026-10-20T21:00:00Z' }),
    history.normalisePlay({ streamId: 'b', title: 'The Wire S01E02', kind: 'series', playheadSec: 100, durationSec: 3600, endedAt: '2026-10-21T21:00:00Z' }),
  ].filter(Boolean);
  assert.equal(plays[1].season, 1, 'parsed from the title when the play has no fields');
  assert.equal(plays[1].episode, 2);
  const forE1 = history.playsFor(plays, { title: 'The Wire S01E01', kind: 'series', season: 1, episode: 1 });
  const forE3 = history.playsFor(plays, { title: 'The Wire S01E03', kind: 'series', season: 1, episode: 3 });
  assert.equal(forE1.length, 1);
  assert.equal(forE3.length, 0, 'another episode of the same show is not this one');

  // Known index: one removed episode does not outrank Watcharr's progress for a show.
  const index = history.buildKnownIndex({
    removals: [{ title: 'Breaking Bad S01E02', year: 2008, kind: 'series', streamId: 'x', removedAt: '2026-10-22T00:00:00Z', reason: 'watched', eventId: 'e1', tmdbId: 1396, season: 1, episode: 2 }],
    external: [{ source: 'watcharr', status: 'WATCHING', title: 'Breaking Bad', year: 2008, kind: 'series', tmdbId: 1396, progress: { finished: 2, next: { season: 1, episode: 3 } } }],
  });
  const known = history.matchKnown(index, { title: 'Breaking Bad', year: 2008, kind: 'series' });
  assert.equal(known.state, 'tracked-elsewhere');
  assert.deepEqual(history.publicKnown(known).progress.next, { season: 1, episode: 3 });
  const movieIndex = history.buildKnownIndex({
    removals: [{ title: 'Heat', year: 1995, kind: 'movie', streamId: 'y', removedAt: '2026-10-22T00:00:00Z', reason: 'watched', eventId: 'e2', tmdbId: 949 }],
    external: [{ source: 'watcharr', status: 'FINISHED', title: 'Heat', year: 1995, kind: 'movie', tmdbId: 949 }],
  });
  assert.equal(history.matchKnown(movieIndex, { title: 'Heat', year: 1995, kind: 'movie' }).state, 'removed', 'movies: the local removal is the more precise fact');
  const split = history.partitionKnown([{ title: 'Breaking Bad', year: 2008, kind: 'series' }, { title: 'Heat', year: 1995, kind: 'movie' }], index);
  assert.equal(split.results.length, 2, 'a tracked show is never hidden');
});
