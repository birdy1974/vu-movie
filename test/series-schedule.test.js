import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vu-movie-series-'));
process.env.CONFIG_FILE = path.join(tmp, 'vumovie.json');
process.env.LOG_LEVEL = 'error';

const config = await import('../src/core/config.js');
const store = await import('../src/streams/store.js');
const playlist = await import('../src/playlist/index.js');
const history = await import('../src/playlist/history.js');
const seriesScheduler = await import('../src/playlist/series-scheduler.js');
const seasonProgress = await import('../src/playlist/season-progress.js');
const seasonStatus = await import('../src/playlist/season-status.js');
const tvdb = await import('../src/metadata/tvdb.js');
const message = await import('../src/enigma2/message.js');

config.saveConfig({
  enigma2: { autoPush: false, ftpEnabled: false, host: '' },
  subtitles: { autoSearch: false }, scraper: { probeCandidates: false },
  playlist: { prewarmEnabled: false, autoRepairEnabled: false },
  metadata: {},
});

const episode = (id, show, season, ep, extra = {}) => store.createStream({
  id, title: `${show} S${String(season).padStart(2, '0')}E${String(ep).padStart(2, '0')}`, year: 2002, kind: 'series', sourceId: 't',
  season, episode: ep, candidate: { url: `https://cdn.example/${id}.mp4`, kind: 'file' }, ...extra,
});
const ids = async () => (await playlist.entries()).map((entry) => entry.streamId);

/* ------------------------------------------------------------------ *
 * TVDB: the series-state parsing and the label
 * ------------------------------------------------------------------ */

test('TVDB parses Continuing/Ended into ended/continued, and labels only what is known', () => {
  assert.deepEqual(tvdb.parseStatus('Continuing'), { status: 'Continuing', ended: false, continued: true });
  assert.deepEqual(tvdb.parseStatus('Ended'), { status: 'Ended', ended: true, continued: null });
  assert.deepEqual(tvdb.parseStatus('Upcoming'), { status: 'Upcoming', ended: false, continued: null });
  assert.equal(tvdb.continuesLabel({ found: true, ended: true }), 'series ended');
  assert.equal(tvdb.continuesLabel({ found: true, continued: true }), 'series continues');
  assert.equal(tvdb.continuesLabel({ found: true, ended: false }), 'series continues');
  assert.equal(tvdb.continuesLabel({ found: false }), '');
  assert.equal(tvdb.continuesLabel(null), '');
});

test('TVDB without a key degrades to found:false instead of throwing', async () => {
  config.saveConfig({ metadata: {} });
  assert.equal(tvdb.configured(), false);
  const result = await tvdb.seriesState({ title: 'Some show' });
  assert.equal(result.found, false);
  assert.match(result.error, /no TVDB API key/);
});

test('TVDB resolves a series by TMDB id and counts the seasons/episodes of its roster', async (t) => {
  config.saveConfig({ metadata: { tvdbApiKey: 'test-key' } });
  tvdb.resetCache();
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push(String(url));
    const auth = String(url).includes('/auth');
    if (auth) return new Response(JSON.stringify({ token: 'tok', expires: 3600 }), { status: 200 });
    if (String(url).includes('/search/series?tmdb_id=')) {
      return new Response(JSON.stringify({ data: [{ id: 4242, name: 'The Wire' }] }), { status: 200 });
    }
    if (String(url).match(/\/series\/4242$/)) {
      return new Response(JSON.stringify({ data: { name: 'The Wire', status: 'Continuing' } }), { status: 200 });
    }
    if (String(url).includes('/series/4242/episodes')) {
      return new Response(JSON.stringify({ data: { episodes: [
        { seasonNumber: 1, episodeNumber: 1 }, { seasonNumber: 1, episodeNumber: 2 },
        { seasonNumber: 1, episodeNumber: 3 }, { seasonNumber: 2, episodeNumber: 1 },
      ] }, meta: { totalPages: 1 } }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const result = await tvdb.seriesState({ tmdbId: '701' });
  assert.equal(result.found, true);
  assert.equal(result.source, 'tmdb');
  assert.equal(result.seriesId, '4242');
  assert.equal(result.status, 'Continuing');
  assert.equal(result.ended, false);
  assert.deepEqual(result.seasons, [{ season: 1, episodeCount: 3 }, { season: 2, episodeCount: 1 }]);
  assert.equal(result.seasonCount, 2);
  assert.ok(calls.some((url) => url.includes('/auth')));
  // A second call is served from the cache (one auth + one series request).
  const second = await tvdb.seriesState({ tmdbId: '701' });
  assert.deepEqual(second, result);
  assert.equal(calls.filter((url) => url.includes('/search/series?tmdb_id=')).length, 1);
});

/* ------------------------------------------------------------------ *
 * the season status line (requirement 4)
 * ------------------------------------------------------------------ */

test('the season status line carries the complete/watched counts and the TVDB label', () => {
  assert.equal(seasonStatus.seasonStatusLine({ season: 1, episodeTotal: 10, episodeWatched: 10, seasonTotal: 2, continues: 'series continues' }),
    'Season 01 · complete · 10 episodes · 2 seasons · series continues');
  assert.equal(seasonStatus.seasonStatusLine({ season: 2, episodeTotal: 10, episodeWatched: 3, seasonTotal: 2, continues: 'series continues' }),
    'Season 02 · 3/10 watched · 2 seasons · series continues');
  // Without TVDB: what the Playlist knows only.
  assert.equal(seasonStatus.seasonStatusLine({ season: 1, episodeTotal: null, episodeWatched: 0, seasonTotal: null, continues: '' }),
    'Season 01 · in the playlist');
  assert.equal(seasonStatus.seasonStatusLine({ season: 1, episodeTotal: 4, episodeWatched: 4 }),
    'Season 01 · complete · 4 episodes');
});

test('enrichSeriesEpgStatus writes the status into the EPG title and the bouquet description', async () => {
  const entries = [
    { title: 'The Wire S01E01', series: 'The Wire', season: 1, episode: 1, year: 2002, streamId: 'w1' },
    { title: 'The Wire S01E02', series: 'The Wire', season: 1, episode: 2, year: 2002, streamId: 'w2' },
    { title: 'Heat', year: 1995, streamId: 'heat', description: 'Heat' },
  ];
  const out = await seasonStatus.enrichSeriesEpgStatus(entries, {
    watchStateFor: (streamId) => (streamId === 'w1' ? { seen: true } : null),
    removals: [{ title: 'The Wire S01E03', season: 1, episode: 3, reason: 'watched' }],
    tvdbState: async () => ({ found: true, ended: false, continued: true, seasonCount: 2, seasons: [{ season: 1, episodeCount: 3 }] }),
  });
  assert.equal(out[0].seriesStatus, 'Season 01 · 2/3 watched · 2 seasons · series continues');
  assert.match(out[0].description, /Season 01 · 2\/3 watched/);
  assert.equal(out[1].seriesStatus, 'Season 01 · 2/3 watched · 2 seasons · series continues', 'the season status is shared by the season entries');
  assert.equal(out[2].seriesStatus, undefined, 'a movie gets no series status');
  assert.equal(out[2].description, 'Heat');
});

test('enrichSeriesEpgStatus survives a TVDB failure and still shows the playlist counts', async () => {
  const entries = [{ title: 'The Wire S01E01', series: 'The Wire', season: 1, episode: 1, streamId: 'w1' }];
  const out = await seasonStatus.enrichSeriesEpgStatus(entries, {
    watchStateFor: () => null, removals: [],
    tvdbState: async () => { throw new Error('TVDB down'); },
  });
  assert.equal(out[0].seriesStatus, 'Season 01 · in the playlist');
});

/* ------------------------------------------------------------------ *
 * series scheduler: quality preference and candidate picking
 * ------------------------------------------------------------------ */

test('seriesQualityPreference measures the series from its existing episodes', () => {
  assert.equal(seriesScheduler.seriesQualityPreference([
    { upstream: { height: 1080 } }, { upstream: { height: 1080 } }, { upstream: { height: 2160 } },
  ]), 1080, 'the most common height wins');
  assert.equal(seriesScheduler.seriesQualityPreference([{ upstream: { quality: '1080p' } }]), 1080, 'a quality label is measured too');
  assert.equal(seriesScheduler.seriesQualityPreference([{ upstream: {} }]), null);
  assert.equal(seriesScheduler.seriesQualityPreference([]), null);
});

test('pickSeriesCandidate prefers the series quality, then Full HD, then the rest', () => {
  const candidates = [
    { url: 'a', quality: '2160p', height: 2160 },
    { url: 'b', quality: '1080p', height: 1080 },
    { url: 'c', quality: '720p', height: 720 },
  ];
  assert.equal(seriesScheduler.pickSeriesCandidate(candidates, 1080).url, 'b', 'the series quality wins');
  assert.equal(seriesScheduler.pickSeriesCandidate(candidates, null).url, 'b', 'Full HD first without a preference');
  assert.equal(seriesScheduler.pickSeriesCandidate(candidates, 720).url, 'c');
  // A playable candidate beats one that is not, at equal quality.
  assert.equal(seriesScheduler.pickSeriesCandidate([{ url: 'broken', height: 1080, ok: false }, { url: 'ok', height: 1080 }], null).url, 'ok');
  assert.equal(seriesScheduler.pickSeriesCandidate([], 1080), null);
});

test('loadSeasonForSeries adds the episodes of a season in the series quality, skipping existing and removed ones', async (t) => {
  await episode('w11', 'The Wire', 1, 1, { candidate: { url: 'https://cdn.example/w11.mp4', kind: 'file', quality: '1080p', height: 1080 } });
  await playlist.addItems(['w11']);
  // A removal of S01E02 by hand: it must not come back.
  history.recordRemovals([{ eventId: 'r-w12', streamId: 'w12', title: 'The Wire S01E02', kind: 'series', season: 1, episode: 2, reason: 'removed' }]);
  const added = [];
  seriesScheduler._configure({
    resolveTarget: async ({ title }) => ({
      candidates: [
        { url: `https://cdn.example/${encodeURIComponent(title)}-4k.mkv`, kind: 'mkv', quality: '2160p', height: 2160 },
        { url: `https://cdn.example/${encodeURIComponent(title)}-hd.mkv`, kind: 'mkv', quality: '1080p', height: 1080 },
      ],
    }),
    probeCandidates: async (candidates) => candidates,
    createStream: (input) => { added.push(input.title); return store.createStream(input); },
    addItems: (streamIds, options) => playlist.addItems(streamIds, options),
  });
  t.after(() => seriesScheduler._configure({}));

  const result = await seriesScheduler.loadSeasonForSeries({
    show: 'The Wire', season: 1,
    episodes: [{ episode: 1 }, { episode: 2 }, { episode: 3 }],
    meta: { year: 2002 },
    reason: 'test',
  });
  assert.equal(result.episodes, 3);
  assert.equal(result.added, 1, 'only S01E03 is new');
  assert.equal(result.skipped, 1, 'S01E02 was removed by hand');
  assert.deepEqual(added, ['The Wire S01E03']);
  const list = await ids();
  assert.ok(list.includes('w11'), 'the existing episode stays');
  const titles = (await playlist.entries()).map((entry) => entry.stream.title);
  assert.ok(titles.includes('The Wire S01E03'), 'the new episode joined the playlist');
  // The new episode is 1080p, the quality of the series' other episodes.
  const created = (await playlist.entries()).find((entry) => entry.stream.title === 'The Wire S01E03');
  assert.equal(created.stream.upstream.height, 1080);
  assert.equal(created.stream.upstream.quality, '1080p');
});

test('runSeriesSchedule discovers missing episodes through the season source and adds them', async (t) => {
  await episode('w21', 'Severance', 1, 1);
  const added = [];
  seriesScheduler._configure({
    resolveTarget: async ({ title }) => ({ candidates: [{ url: `https://cdn.example/${encodeURIComponent(title)}.mp4`, kind: 'file', quality: '1080p', height: 1080 }] }),
    probeCandidates: async (candidates) => candidates,
    createStream: (input) => { added.push(input.title); return store.createStream(input); },
    addItems: (streamIds, options) => playlist.addItems(streamIds, options),
    getSeriesSeasons: async ({ title }) => title === 'Severance'
      ? {
        seasons: [
          { season: 1, episodes: [{ episode: 1 }, { episode: 2 }] },
          { season: 2, episodes: [{ episode: 1 }] },
        ],
      }
      : { seasons: [] },
  });
  t.after(() => seriesScheduler._configure({}));

  const summary = await seriesScheduler.runSeriesSchedule({ reason: 'test' });
  assert.ok(summary.shows >= 1, 'at least the Severance series is checked');
  assert.equal(summary.added, 2, 'S01E02 and S02E01');
  assert.deepEqual(added.sort(), ['Severance S01E02', 'Severance S02E01']);
  const status = seriesScheduler.getStatus();
  assert.equal(status.counters.runs, 1);
  assert.equal(status.counters.added, 2);
});

/* ------------------------------------------------------------------ *
 * season progression (requirements 6 and 7)
 * ------------------------------------------------------------------ */

test('a fully watched season with a next season loads that season in the series quality', async (t) => {
  await episode('w11', 'The Wire', 1, 1, { candidate: { url: 'https://cdn.example/w11.mp4', kind: 'file', quality: '1080p', height: 1080 } });
  // S01E01 was watched and removed (auto-remove).
  history.recordPlay({ streamId: 'w11', title: 'The Wire S01E01', kind: 'series', season: 1, episode: 1,
    startedAt: new Date(Date.now() - 60000).toISOString(), endedAt: new Date().toISOString(),
    playheadSec: 100, durationSec: 100, output: 'pipe', reason: 'client left' });
  await playlist.removeItems(['w11'], { reason: 'watched' });

  const loaded = [];
  seasonProgress._reset();
  seriesScheduler._configure({
    resolveTarget: async ({ title }) => ({ candidates: [{ url: `https://cdn.example/${encodeURIComponent(title)}.mp4`, kind: 'file', quality: '1080p', height: 1080 }] }),
    probeCandidates: async (candidates) => candidates,
    createStream: (input) => { loaded.push(input.title); return store.createStream(input); },
    addItems: (streamIds, options) => playlist.addItems(streamIds, options),
  });
  seasonProgress._configure({
    getSeriesSeasons: async () => ({
      seasons: [
        { season: 1, episodes: [{ episode: 1 }] },
        { season: 2, episodes: [{ episode: 1 }] },
      ],
    }),
  });
  t.after(() => { seriesScheduler._configure({}); seasonProgress._configure({}); seasonProgress._reset(); });

  const outcome = await seasonProgress.checkSeasonComplete({ show: 'The Wire', season: 1, year: 2002, reason: 'test' });
  assert.equal(outcome.complete, true);
  assert.equal(outcome.action, 'next-season-loaded');
  assert.equal(outcome.detail.added, 1);
  assert.deepEqual(loaded, ['The Wire S02E01']);
  assert.equal(seasonProgress.status().nextSeasons, 1);
  // The second call for the same season does not repeat the work.
  const again = await seasonProgress.checkSeasonComplete({ show: 'The Wire', season: 1, year: 2002, reason: 'test' });
  assert.equal(again.action, 'already-handled');
});

test('a watched final season of a TVDB-ended series sends a message to the box', async (t) => {
  await episode('f11', 'The Sopranos', 6, 1);
  history.recordPlay({ streamId: 'f11', title: 'The Sopranos S06E01', kind: 'series', season: 6, episode: 1,
    startedAt: new Date(Date.now() - 60000).toISOString(), endedAt: new Date().toISOString(),
    playheadSec: 100, durationSec: 100, output: 'pipe', reason: 'client left' });
  await playlist.removeItems(['f11'], { reason: 'watched' });

  const written = [];
  config.saveConfig({ enigma2: { host: 'box.test', ftpEnabled: true } });
  message._configure({
    transportFactory: (cfg) => ({
      writeAtomic: (name, content) => { written.push([name, content]); },
    }),
  });
  seasonProgress._reset();
  seriesScheduler._configure({
    resolveTarget: async () => ({ candidates: [] }),
    probeCandidates: async (candidates) => candidates,
    createStream: () => Promise.reject(new Error('nothing to load')),
    addItems: () => Promise.reject(new Error('nothing to load')),
  });
  seasonProgress._configure({
    getSeriesSeasons: async () => ({ seasons: [{ season: 6, episodes: [{ episode: 1 }] }] }),
  });
  // TVDB says the series ended: no key configured → the module is stubbed here
  // through the fetch-free path — tvdb.seriesState is called with no key.
  config.saveConfig({ metadata: { tvdbApiKey: '' } });
  t.after(() => {
    message._configure({});
    seriesScheduler._configure({});
    seasonProgress._configure({});
    seasonProgress._reset();
  });

  // Without a TVDB key the box gets no message (nothing to confirm).
  const noTvdb = await seasonProgress.checkSeasonComplete({ show: 'The Sopranos', season: 6, year: 1999, reason: 'test' });
  assert.equal(noTvdb.complete, true);
  assert.equal(noTvdb.action, 'no-next-season-unknown');
  assert.equal(written.length, 0);

  // With a key, TVDB says Ended → the message goes to the box.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes('/auth')) return new Response(JSON.stringify({ token: 'tok', expires: 3600 }), { status: 200 });
    if (s.includes('/search/series')) return new Response(JSON.stringify({ data: [{ id: 9001, name: 'The Sopranos' }] }), { status: 200 });
    if (s.match(/\/series\/9001$/)) return new Response(JSON.stringify({ data: { name: 'The Sopranos', status: 'Ended' } }), { status: 200 });
    if (s.includes('/episodes')) return new Response(JSON.stringify({ data: { episodes: [{ seasonNumber: 6, episodeNumber: 1 }] }, meta: { totalPages: 1 } }), { status: 200 });
    return new Response('{}', { status: 404 });
  };
  config.saveConfig({ metadata: { tvdbApiKey: 'test-key' } });
  tvdb.resetCache();
  t.after(() => { globalThis.fetch = originalFetch; tvdb.resetCache(); });

  seasonProgress._reset();
  const outcome = await seasonProgress.checkSeasonComplete({ show: 'The Sopranos', season: 6, year: 1999, reason: 'test' });
  assert.equal(outcome.complete, true);
  assert.equal(outcome.action, 'ended-message');
  assert.equal(written.length, 1);
  assert.equal(written[0][0], message.MESSAGE_FILE);
  const payload = JSON.parse(written[0][1]);
  assert.match(payload.text, /The Sopranos/);
  assert.match(payload.text, /ended/);
  assert.equal(seasonProgress.status().endedMessages, 1);
});

test('a watched final season of a TVDB-continuing series waits instead of messaging', async (t) => {
  await episode('c11', 'Some Show', 1, 1);
  history.recordPlay({ streamId: 'c11', title: 'Some Show S01E01', kind: 'series', season: 1, episode: 1,
    startedAt: new Date(Date.now() - 60000).toISOString(), endedAt: new Date().toISOString(),
    playheadSec: 100, durationSec: 100, output: 'pipe', reason: 'client left' });
  await playlist.removeItems(['c11'], { reason: 'watched' });

  const written = [];
  message._configure({ transportFactory: () => ({ writeAtomic: (name, content) => { written.push(name); } }) });
  seasonProgress._reset();
  seriesScheduler._configure({
    resolveTarget: async () => ({ candidates: [] }),
    probeCandidates: async (candidates) => candidates,
    createStream: () => Promise.reject(new Error('nothing to load')),
    addItems: () => Promise.reject(new Error('nothing to load')),
  });
  seasonProgress._configure({ getSeriesSeasons: async () => ({ seasons: [{ season: 1, episodes: [{ episode: 1 }] }] }) });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes('/auth')) return new Response(JSON.stringify({ token: 'tok', expires: 3600 }), { status: 200 });
    if (s.includes('/search/series')) return new Response(JSON.stringify({ data: [{ id: 9002, name: 'Some Show' }] }), { status: 200 });
    if (s.match(/\/series\/9002$/)) return new Response(JSON.stringify({ data: { name: 'Some Show', status: 'Continuing' } }), { status: 200 });
    if (s.includes('/episodes')) return new Response(JSON.stringify({ data: { episodes: [{ seasonNumber: 1, episodeNumber: 1 }] }, meta: { totalPages: 1 } }), { status: 200 });
    return new Response('{}', { status: 404 });
  };
  config.saveConfig({ metadata: { tvdbApiKey: 'test-key' } });
  tvdb.resetCache();
  t.after(() => { globalThis.fetch = originalFetch; tvdb.resetCache(); message._configure({}); seriesScheduler._configure({}); seasonProgress._configure({}); seasonProgress._reset(); });

  const outcome = await seasonProgress.checkSeasonComplete({ show: 'Some Show', season: 1, year: 2020, reason: 'test' });
  assert.equal(outcome.complete, true);
  assert.equal(outcome.action, 'waiting-for-next-season');
  assert.equal(written.length, 0, 'no message while the series still runs');
});

/* ------------------------------------------------------------------ *
 * the receiver message
 * ------------------------------------------------------------------ */

test('sendReceiverMessage refuses without text, without a box and without FTP, and writes through the transport', async (t) => {
  config.saveConfig({ enigma2: { host: '', ftpEnabled: false } });
  assert.deepEqual(await message.sendReceiverMessage({ text: '  ' }), { ok: false, error: 'a message needs text' });
  assert.equal((await message.sendReceiverMessage({ text: 'hi' })).ok, false);

  config.saveConfig({ enigma2: { host: 'box.test', ftpEnabled: false, rootDir: '/no/such/dir' } });
  const blocked = await message.sendReceiverMessage({ text: 'hi' });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /FTP access/);

  const written = [];
  config.saveConfig({ enigma2: { host: 'box.test', ftpEnabled: true } });
  message._configure({
    transportFactory: (cfg) => {
      assert.equal(cfg.rootDir, '/etc/epgimport', 'the message lands in /etc/epgimport, where the helper watches');
      return { writeAtomic: (name, content) => { written.push([name, content]); } };
    },
  });
  t.after(() => message._configure({}));
  const sentBefore = message.status().counters.sent;
  const sent = await message.sendReceiverMessage({ text: 'The series has ended.', title: 'vu-movie' });
  assert.equal(sent.ok, true);
  assert.equal(written.length, 1);
  assert.equal(written[0][0], message.MESSAGE_FILE);
  const payload = JSON.parse(written[0][1]);
  assert.equal(payload.text, 'The series has ended.');
  assert.equal(payload.title, 'vu-movie');
  assert.ok(payload.id);
  assert.equal(message.status().counters.sent, sentBefore + 1);

  // A transport failure is reported, not thrown.
  message._configure({ transportFactory: () => ({ writeAtomic: () => { throw new Error('FTP down'); } }) });
  const failed = await message.sendReceiverMessage({ text: 'again' });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /could not send the message/);
  assert.equal(message.status().counters.failures, 1);
});
