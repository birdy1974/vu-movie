import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vu-movie-removals-'));
const configFile = path.join(directory, 'vumovie.json');
process.env.CONFIG_FILE = configFile;
process.env.LOG_LEVEL = 'warn';

const playlist = await import('../src/playlist/index.js');
const store = await import('../src/streams/store.js');
const history = await import('../src/playlist/history.js');
const config = await import('../src/core/config.js');

async function createMovie(id, title, year, extra = {}) {
  return store.createStream({
    id, title, year, kind: 'movie', sourceId: 'removal-test',
    candidate: { url: `https://cdn.example/${id}.m3u8`, kind: 'hls' },
    ...extra,
  });
}

test('removing a playlist item keeps a title snapshot in the removal history', async () => {
  const stream = await createMovie('rm-1', 'Heat', 1995);
  await playlist.entries();
  await playlist.removeItem(stream.id);

  const removals = playlist.removalHistory();
  assert.equal(removals.length, 1);
  assert.equal(removals[0].title, 'Heat');
  assert.equal(removals[0].year, 1995);
  assert.equal(removals[0].streamId, stream.id);
  assert.equal(removals[0].reason, 'removed');
  assert.equal(removals[0].forgotten, false);
  assert.ok(removals[0].removedAt);

  const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(saved.playlist.removalHistory.length, 1, 'the removal history is durable in the config');
  assert.equal(config.publicConfig().playlist.removalHistory, undefined, 'the history does not leak into Settings');
});

test('a deleted stream is recorded with the title from the addition history, reason stream-deleted', async () => {
  const stream = await createMovie('rm-2', 'Collateral', 2004);
  await playlist.entries();
  await store.removeStream(stream.id);
  await playlist.entries(); // reconcile: the item is dropped because the stream is gone

  const removal = playlist.removalHistory().find((event) => event.streamId === stream.id);
  assert.ok(removal, 'the dropped item left a record');
  assert.equal(removal.title, 'Collateral');
  assert.equal(removal.reason, 'stream-deleted');
});

test('known titles: the playlist and the removals hide matching movies from a result list, series are only tagged', async () => {
  const inList = await createMovie('rm-3', 'The Insider', 1999);
  await playlist.entries();

  const index = await playlist.knownTitles();
  const results = [
    { title: 'The Insider', year: 1999, kind: 'movie', sourceId: 'a' },
    { title: 'Insider, The', year: 1999, kind: 'movie', sourceId: 'b' },
    { title: 'Heat', year: 1995, kind: 'movie', sourceId: 'a' },          // removed in test 1
    { title: 'Heat', year: 2013, kind: 'movie', sourceId: 'a' },          // a different Heat
    { title: 'Collateral', kind: 'movie', sourceId: 'a' },                // deleted stream, no year on the result
    { title: 'Heat', year: 1995, kind: 'series', sourceId: 'a' },         // other kind
    { title: 'Manhunter', year: 1986, kind: 'movie', sourceId: 'a' },
  ];
  const split = history.partitionKnown(results, index);
  assert.deepEqual(split.results.map((r) => `${r.title}|${r.year || ''}|${r.kind}`), [
    'Insider, The|1999|movie', 'Heat|2013|movie', 'Heat|1995|series', 'Manhunter|1986|movie',
  ]);
  assert.deepEqual(split.hiddenKnown.map((h) => [h.title, h.state]), [
    ['The Insider', 'in-playlist'], ['Heat', 'removed'], ['Collateral', 'removed'],
  ]);
  assert.equal(split.hidden[0].known.streamId, inList.id);

  const shown = history.partitionKnown(results, index, { includeKnown: true });
  assert.equal(shown.results.length, results.length, 'includeKnown keeps every result');
  assert.equal(shown.results[0].known.state, 'in-playlist', '… but still tags it');
  assert.equal(shown.hidden.length, 0);

  // A series in the playlist (one episode) does not hide the series from search.
  await createMovie('rm-4', 'Miami Vice', 2006, { kind: 'series' });
  await playlist.entries();
  const withSeries = history.partitionKnown([{ title: 'Miami Vice', year: 2006, kind: 'series' }], await playlist.knownTitles());
  assert.equal(withSeries.results.length, 1);
  assert.equal(withSeries.results[0].known.state, 'in-playlist');
});

test('forgetting a removal shows the title again; adding it back to the playlist wins over the removal', async () => {
  const heat = playlist.removalHistory().find((event) => event.title === 'Heat');
  const forgotten = history.forgetRemoval(heat.eventId);
  assert.equal(forgotten.forgotten, true);
  assert.equal(history.matchKnown(await playlist.knownTitles(), { title: 'Heat', year: 1995, kind: 'movie' }), null);
  assert.equal(playlist.removalHistory().length, 2, 'the record itself stays');
  assert.equal(history.forgetRemoval('no-such-event'), null);

  const again = await createMovie('rm-5', 'Collateral', 2004);
  await playlist.entries();
  const hit = history.matchKnown(await playlist.knownTitles(), { title: 'Collateral', year: 2004, kind: 'movie' });
  assert.equal(hit.state, 'in-playlist');
  assert.equal(hit.streamId, again.id);
});

test('tmdb and imdb ids match before the title does; the year may differ by one', async () => {
  const index = history.buildKnownIndex({
    items: [{ streamId: 's1', title: 'Ferrari', year: 2023, kind: 'movie', tmdbId: '661374', imdbId: 'tt3758542' }],
    removals: [{ eventId: 'e1', title: 'Blackhat', year: 2015, kind: 'movie', removedAt: '2026-01-01T00:00:00Z' }],
  });
  assert.equal(history.matchKnown(index, { title: 'Enzo', kind: 'movie', tmdbId: '661374' }).streamId, 's1');
  assert.equal(history.matchKnown(index, { title: 'Enzo', kind: 'movie', imdbId: 'TT3758542' }).streamId, 's1');
  assert.equal(history.matchKnown(index, { title: 'Ferrari', year: 2024, kind: 'movie' }).streamId, 's1', 'release year off by one');
  assert.equal(history.matchKnown(index, { title: 'Ferrari', year: 2003, kind: 'movie' }), null);
  assert.equal(history.matchKnown(index, { title: 'Blackhat (2015)', kind: 'movie' }), null, 'a trailing year in the title is not canonicalised here — the registry strips it first');
  assert.equal(history.matchKnown(index, { title: 'BLACKHAT', year: 2015, kind: 'movie' }).state, 'removed');
  assert.equal(history.matchKnown(null, { title: 'Ferrari' }), null);
});

test('the play history turns play heads into a viewing summary; a title is seen at 75 percent', async () => {
  const stream = await createMovie('rm-6', 'Thief', 1981);
  assert.equal(history.recordPlay({ streamId: stream.id, title: 'Thief', year: 1981, playheadSec: 12, durationSec: 7380 }), null,
    'a zap-through shorter than 30 s is not a viewing');
  history.recordPlay({
    streamId: stream.id, title: 'Thief', year: 1981, kind: 'movie', playheadSec: 2500, durationSec: 7380,
    startedAt: '2026-10-20T20:00:00Z', endedAt: '2026-10-20T20:42:00Z', output: 'ts', receiver: true,
  });
  let watch = playlist.watchState({ streamId: stream.id, title: 'Thief', year: 1981 });
  assert.equal(watch.plays, 1);
  assert.equal(watch.percent, 34);
  assert.equal(watch.seen, false);
  assert.equal(watch.totalSec, 42 * 60);

  // The next evening, under a re-resolved stream id: same title, further along.
  history.recordPlay({
    streamId: 'rm-6-again', title: 'Thief', year: 1981, kind: 'movie', playheadSec: 5600, durationSec: 7380,
    startedAt: '2026-10-21T20:00:00Z', endedAt: '2026-10-21T20:52:00Z', output: 'ts', receiver: true,
  });
  watch = playlist.watchState({ streamId: stream.id, title: 'Thief', year: 1981 });
  assert.equal(watch.plays, 2);
  assert.equal(watch.percent, 76);
  assert.equal(watch.seen, true, 'the furthest play head counts, across sessions and stream ids');
  assert.equal(watch.lastPlayedAt, '2026-10-21T20:52:00Z');

  const entry = (await playlist.entries()).find((item) => item.streamId === stream.id);
  assert.equal(entry.watch.seen, true, 'the playlist entry carries the viewing state');

  // A movie whose length is unknown: minutes played, no percentage, never "seen".
  history.recordPlay({ streamId: 'rm-7', title: 'Public Enemies', year: 2009, playheadSec: 3000 });
  const unknown = playlist.watchState({ streamId: 'rm-7' });
  assert.equal(unknown.percent, null);
  assert.equal(unknown.seen, false);
  assert.equal(unknown.playheadSec, 3000);

  assert.equal(history.forgetPlays({ streamId: stream.id, title: 'Thief', year: 1981 }), 2);
  assert.equal(playlist.watchState({ streamId: stream.id, title: 'Thief', year: 1981 }), null);

  const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(saved.playlist.playHistory.length, 1, 'the play history is durable in the config');
  assert.equal(config.publicConfig().playlist.playHistory, undefined);
});

test('the relay records a play when a session ends', async () => {
  const relay = await import('../src/streams/relay.js');
  const stream = await createMovie('rm-8', 'Ali', 2001);
  stream.upstream = { ...(stream.upstream || {}), durationSec: 9420 };
  const session = {
    id: 'rm-8-x', streamId: stream.id, stream, kind: 'pipe', container: 'ts', outputType: 'enigma2',
    clients: new Set(), stats: { outTimeMs: 7_200_000 }, resumeSeconds: 300, bytesOut: 1234,
    startedAt: Date.now() - 60_000, alive: true, restarts: 0, hadReceiver: true, child: null,
    stderrTail: [], hlsDir: null, upProxy: null,
  };
  relay.recordPlayEnd(session, 'test');
  relay.recordPlayEnd(session, 'test'); // a restart within the session is the same viewing
  const plays = history.listPlays().filter((play) => play.streamId === stream.id);
  assert.equal(plays.length, 1);
  assert.equal(plays[0].playheadSec, 7500, 'resume offset plus ffmpeg out_time');
  assert.equal(plays[0].durationSec, 9420);
  assert.equal(plays[0].receiver, true);
  assert.equal(plays[0].output, 'enigma2');
  assert.equal(plays[0].reason, 'test');
  assert.equal(playlist.watchState({ streamId: stream.id }).seen, true);

  const pub = relay.publicSession({ ...session, clients: new Set() });
  assert.equal(pub.playheadSec, 7500);
  assert.equal(pub.durationSec, 9420);
});
