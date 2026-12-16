import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vu-movie-watcharr-'));
const configFile = path.join(directory, 'vumovie.json');
process.env.CONFIG_FILE = configFile;
process.env.LOG_LEVEL = 'warn';

/** A tiny Watcharr: login, list, add, update — remembers what it was told. */
function fakeWatcharr() {
  const state = { nextId: 100, watched: [], calls: [], token: 'jwt-token-1', logins: 0, expireOnce: false };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const json = body ? JSON.parse(body) : null;
      const send = (status, payload) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(payload === undefined ? '' : JSON.stringify(payload)); };
      state.calls.push({ method: req.method, url: req.url, body: json, auth: req.headers.authorization || null });
      if (req.method === 'POST' && req.url === '/api/auth/') {
        state.logins += 1;
        if (json?.username !== 'bird' || json?.password !== 'secret') return send(401, { error: 'bad' });
        return send(200, { token: state.token });
      }
      if (req.headers.authorization !== state.token) return send(401, { error: 'unauthorized' });
      if (state.expireOnce) { state.expireOnce = false; state.token = 'jwt-token-2'; return send(401, { error: 'expired' }); }
      if (req.method === 'GET' && req.url === '/api/watched') return send(200, state.watched);
      if (req.method === 'POST' && req.url === '/api/watched') {
        if (state.watched.some((w) => w.content?.tmdbId === json.tmdbId && w.content?.type === json.contentType)) return send(400, { error: 'content already on watched list' });
        const entry = {
          id: state.nextId++, status: json.status, createdAt: json.watchedDate || '2026-10-24T10:00:00Z', updatedAt: json.watchedDate || '2026-10-24T10:00:00Z',
          content: { tmdbId: json.tmdbId, title: TITLES[json.tmdbId] || `tmdb ${json.tmdbId}`, type: json.contentType, poster_path: null },
        };
        state.watched.push(entry);
        return send(200, entry);
      }
      if (req.method === 'POST' && req.url === '/api/watched/episode') {
        const show = state.watched.find((w) => w.id === Number(json.watchedId));
        if (!show || show.content?.type !== 'tv') return send(403, { error: 'failed or invalid watched entry targetted' });
        show.watchedEpisodes = show.watchedEpisodes || [];
        let ep = show.watchedEpisodes.find((e) => e.seasonNumber === json.seasonNumber && e.episodeNumber === json.episodeNumber);
        if (ep) ep.status = json.status;
        else { ep = { id: state.nextId++, seasonNumber: json.seasonNumber, episodeNumber: json.episodeNumber, status: json.status, createdAt: '2026-10-24T12:00:00Z', updatedAt: '2026-10-24T12:00:00Z' }; show.watchedEpisodes.push(ep); }
        // Watcharr's own hook: a PLANNED show becomes WATCHING on the first finished episode.
        let newShowStatus = '';
        if (json.status === 'FINISHED' && (!show.status || show.status === 'PLANNED')) { show.status = 'WATCHING'; newShowStatus = 'WATCHING'; }
        return send(200, { watchedEpisode: ep, update: false, statusChangedHookResponse: { newShowStatus } });
      }
      const put = /^\/api\/watched\/(\d+)$/.exec(req.url);
      if (req.method === 'PUT' && put) {
        const entry = state.watched.find((w) => w.id === Number(put[1]));
        if (!entry) return send(404, { error: 'no' });
        entry.status = json.status; entry.updatedAt = '2026-10-24T11:00:00Z';
        return send(200);
      }
      send(404, { error: 'unknown route' });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    server, state, url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((done) => server.close(done)),
  })));
}

const remote = (id, tmdbId, status, title, extra = {}) => ({
  id, status, createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z',
  content: { tmdbId, title, type: 'movie', release_date: '1995-12-15T00:00:00Z', poster_path: '/heat.jpg', imdb_id: 'tt0113277' },
  ...extra,
});

const config = await import('../src/core/config.js');
const watcharr = await import('../src/integrations/watcharr.js');
const history = await import('../src/playlist/history.js');
const playlist = await import('../src/playlist/index.js');
const store = await import('../src/streams/store.js');

test('config: the Watcharr password is a secret and the sync state is not a setting', () => {
  config.saveConfig({ watcharr: { enabled: true, url: 'http://nas:3080/', username: 'bird', password: 'secret', state: { pushed: { 'movie:1': { status: 'FINISHED' } }, applied: [] } } });
  const pub = config.publicConfig().watcharr;
  assert.equal(pub.password, '••••••••');
  assert.equal(pub.state, undefined);
  assert.equal(pub.url, 'http://nas:3080/');
  config.saveConfig({ watcharr: { password: '••••••••' } });
  assert.equal(config.getConfig().watcharr.password, 'secret', 'a masked password means keep the stored one');
  assert.equal(watcharr.settings().url, 'http://nas:3080', 'trailing slash dropped');
  assert.equal(watcharr.settings().configured, true);
  config.saveConfig({ watcharr: { enabled: false, state: { pushed: {}, applied: [] } } });
});

test('client: logs in, sends the token as-is, re-logs in once on 401, normalises the list', async (t) => {
  const fake = await fakeWatcharr();
  t.after(fake.close);
  fake.state.watched.push(remote(1, 949, 'FINISHED', 'Heat'));
  fake.state.watched.push({ id: 2, status: 'PLANNED', game: { igdbId: 7 } }); // a game: ignored
  const client = new watcharr.WatcharrClient({ url: `${fake.url}/api/`, username: 'bird', password: 'secret' });
  const list = await client.listWatched();
  assert.equal(fake.state.logins, 1);
  assert.deepEqual(list.map((e) => [e.tmdbId, e.type, e.status, e.title, e.year, e.imdbId]), [['949', 'movie', 'FINISHED', 'Heat', 1995, 'tt0113277']]);
  assert.equal(list[0].poster, 'https://image.tmdb.org/t/p/w500/heat.jpg');
  assert.equal(fake.state.calls.at(-1).auth, 'jwt-token-1', 'raw token, no Bearer prefix');

  fake.state.expireOnce = true;
  await client.listWatched();
  assert.equal(fake.state.logins, 2, 'one transparent re-login');
  assert.equal(fake.state.calls.at(-1).auth, 'jwt-token-2');

  const bad = new watcharr.WatcharrClient({ url: fake.url, username: 'bird', password: 'wrong' });
  await assert.rejects(() => bad.listWatched(), /rejected the username\/password/);
});

test('resolveTmdbId: own id first, exact-title TMDB hit second, ambiguity → null, cached', async () => {
  const calls = [];
  const search = async ({ title, year }) => {
    calls.push(`${title}|${year}`);
    if (title === 'Heat') return { results: [{ tmdbId: 949, title: 'Heat', year: 1995 }, { tmdbId: 1, title: 'Heat Wave', year: 1995 }] };
    if (title === 'Dune') return { results: [{ tmdbId: 438631, title: 'Dune', year: 2021 }, { tmdbId: 841, title: 'Dune', year: 1984 }] };
    return { results: [] };
  };
  const configured = () => true;
  assert.equal(await watcharr.resolveTmdbId({ tmdbId: '42', title: 'Whatever' }, { search, configured }), '42');
  assert.equal(await watcharr.resolveTmdbId({ title: 'Heat', year: 1995, kind: 'movie' }, { search, configured }), '949');
  assert.equal(await watcharr.resolveTmdbId({ title: 'Heat', year: 1995, kind: 'movie' }, { search, configured }), '949');
  assert.equal(calls.length, 1, 'second lookup served from the cache');
  assert.equal(await watcharr.resolveTmdbId({ title: 'Dune', kind: 'movie' }, { search, configured }), null, 'two exact hits, no year: not guessed');
  assert.equal(await watcharr.resolveTmdbId({ title: 'Dune', year: 2021, kind: 'movie' }, { search, configured }), '438631');
  assert.equal(await watcharr.resolveTmdbId({ title: 'Nothing', kind: 'movie' }, { search, configured }), null);
  assert.equal(await watcharr.resolveTmdbId({ title: 'Heat' }, { search, configured: () => false }), null, 'no TMDB key: nothing to resolve with');
});

test('sync: pushes FINISHED and PLANNED, pulls seen titles into the known index, applies onFinished once', async (t) => {
  const fake = await fakeWatcharr();
  t.after(fake.close);
  // Watcharr already knows: Collateral FINISHED (seen elsewhere), Thief DROPPED
  // after the local play, Ali PLANNED (the watchlist).
  fake.state.watched.push(remote(1, 1538, 'FINISHED', 'Collateral', { content: { tmdbId: 1538, title: 'Collateral', type: 'movie', release_date: '2004-08-06T00:00:00Z' } }));
  fake.state.watched.push(remote(2, 11524, 'DROPPED', 'Thief', { updatedAt: '2026-10-23T00:00:00Z', content: { tmdbId: 11524, title: 'Thief', type: 'movie', release_date: '1981-03-27T00:00:00Z' } }));
  fake.state.watched.push(remote(3, 10637, 'PLANNED', 'Ali', { content: { tmdbId: 10637, title: 'Ali', type: 'movie', release_date: '2001-12-25T00:00:00Z' } }));
  fake.state.watched.push(remote(4, 12162, 'FINISHED', 'Public Enemies', { content: { tmdbId: 12162, title: 'Public Enemies', type: 'movie', release_date: '2009-07-01T00:00:00Z' } }));

  config.saveConfig({ watcharr: { enabled: true, url: fake.url, username: 'bird', password: 'secret', pushFinished: true, pushPlanned: true, pullHide: true, onFinished: 'remove', syncIntervalMinutes: 0 } });

  const make = (id, title, year, tmdbId) => store.createStream({
    id, title, year, kind: 'movie', sourceId: 'wt', candidate: { url: `https://cdn.example/${id}.m3u8`, kind: 'hls', meta: { tmdbId } },
  });
  const heat = await make('wt-heat', 'Heat', 1995, 949);          // seen locally → FINISHED pushed
  const collateral = await make('wt-coll', 'Collateral', 2004, 1538); // FINISHED in Watcharr → removed from the playlist
  const thief = await make('wt-thief', 'Thief', 1981, 11524);     // seen locally, but DROPPED by hand later → left alone
  const manhunter = await make('wt-man', 'Manhunter', 1986, 9740); // just added → PLANNED pushed
  await playlist.entries();
  history.recordPlay({ streamId: heat.id, title: 'Heat', year: 1995, playheadSec: 9500, durationSec: 10200, endedAt: '2026-10-20T22:00:00Z' });
  history.recordPlay({ streamId: thief.id, title: 'Thief', year: 1981, playheadSec: 7000, durationSec: 7400, endedAt: '2026-10-19T22:00:00Z' });

  const summary = await watcharr.syncNow({ reason: 'test' });
  assert.equal(summary.ok, true, summary.error);
  assert.equal(summary.pulled, 4);
  assert.equal(summary.pushedFinished, 1, 'Heat');
  assert.equal(summary.pushedPlanned, 1, 'Manhunter');
  assert.equal(summary.skipped, 1, 'Thief: DROPPED by a human after the play');
  assert.equal(summary.applied, 2, 'Collateral removed, and Heat (just reported FINISHED) too');
  assert.equal(summary.unmatched, 0);

  const byTmdb = Object.fromEntries(fake.state.watched.map((w) => [w.content?.tmdbId, w]));
  assert.equal(byTmdb[949].status, 'FINISHED');
  assert.equal(byTmdb[949].createdAt, '2026-10-20T22:00:00Z', 'the real watched date');
  assert.equal(byTmdb[9740].status, 'PLANNED');
  assert.equal(byTmdb[11524].status, 'DROPPED');
  assert.equal(fake.state.calls.filter((c) => c.method === 'POST' && c.url === '/api/watched').length, 2);

  const items = await playlist.entries();
  assert.ok(!items.some((item) => item.streamId === collateral.id), 'Collateral left the playlist');
  assert.ok(!items.some((item) => item.streamId === heat.id), 'Heat left the playlist too: watched on the box, FINISHED in Watcharr');
  const removal = playlist.removalHistory().find((event) => event.streamId === collateral.id);
  assert.equal(removal.reason, 'watched');
  assert.ok(items.some((item) => item.streamId === thief.id), 'Thief (DROPPED) stays');
  assert.equal(items.find((item) => item.streamId === thief.id).external.status, 'DROPPED', 'the playlist row knows what Watcharr says');
  assert.equal(items.find((item) => item.streamId === manhunter.id).external.status, 'PLANNED');

  // Pull: Watcharr's seen titles hide matching search results.
  const index = await playlist.knownTitles();
  const split = history.partitionKnown([
    { title: 'Collateral', year: 2004, kind: 'movie' },
    { title: 'Thief', year: 1981, kind: 'movie' },
    { title: 'Public Enemies', year: 2009, kind: 'movie' },
    { title: 'Ali', year: 2001, kind: 'movie' },
    { title: 'Some Other Film', year: 2001, kind: 'movie', tmdbId: '12162' },
  ], index);
  assert.deepEqual(split.results.map((r) => r.title), ['Ali'], 'FINISHED and DROPPED are hidden, PLANNED is not');
  assert.equal(split.hiddenKnown[0].state, 'removed', 'Collateral: the local removal wins over the remote state');
  assert.equal(split.hiddenKnown[1].state, 'in-playlist', 'Thief is still in the playlist');
  assert.equal(split.hiddenKnown[2].state, 'seen-elsewhere', 'Public Enemies: only Watcharr knows it');
  assert.equal(split.hiddenKnown[2].source, 'watcharr');
  assert.equal(split.hiddenKnown[2].status, 'FINISHED');
  assert.equal(split.hiddenKnown[3].state, 'seen-elsewhere', 'matched by tmdb id');
  assert.deepEqual(watcharr.plannedTitles().map((p) => p.title).sort(), ['Ali', 'tmdb 9740'], 'the watchlist: Ali plus the Manhunter just pushed');

  // Second sync: nothing is pushed twice, the removal is not re-applied.
  const calls = fake.state.calls.length;
  const again = await watcharr.syncNow({ reason: 'test-2' });
  assert.equal(again.pushedFinished + again.pushedPlanned + again.applied, 0);
  assert.equal(fake.state.calls.length - calls, 1, 'only the list was fetched');

  // The user deleted Manhunter in Watcharr: the pushed state keeps it from coming back.
  fake.state.watched = fake.state.watched.filter((w) => w.content?.tmdbId !== 9740);
  await watcharr.syncNow({ reason: 'test-3' });
  assert.ok(!fake.state.watched.some((w) => w.content?.tmdbId === 9740));

  const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(saved.watcharr.state.pushed['movie:949'].status, 'FINISHED');
  assert.deepEqual(saved.watcharr.state.applied.sort(), ['movie:1538', 'movie:949']);
  assert.equal(watcharr.status().remote.counts.FINISHED, 3);

  const probe = await watcharr.testConnection({ password: '••••••••' });
  assert.equal(probe.ok, true);
  assert.equal(probe.total, 5, '4 seeded + Heat (Manhunter was deleted)');
  watcharr.stop();
  config.saveConfig({ watcharr: { enabled: false } });
});

test('duplicates: two streams of one film are one Watcharr entry; a preview changes nothing; "already on list" is not an error', async (t) => {
  const fake = await fakeWatcharr();
  t.after(fake.close);
  config.saveConfig({ watcharr: { enabled: true, url: fake.url, username: 'bird', password: 'secret', onFinished: 'none', autoSync: false, state: { pushed: {}, applied: [] } } });
  for (const item of await playlist.entries()) await playlist.removeItem(item.streamId);

  const make = (id, title, year, tmdbId, sourceId = 'src-a') => store.createStream({
    id, title, year, kind: 'movie', sourceId, candidate: { url: `https://cdn.example/${id}.m3u8`, kind: 'hls', meta: tmdbId ? { tmdbId } : {} },
  });
  const a = await make('dup-a', 'The Insider', 1999, 8427, 'src-a');
  const b = await make('dup-b', 'The Insider', 1999, 8427, 'src-b'); // same film, second source
  const c = await make('dup-c', 'The Insider', 1999, null, 'src-c');  // same film, no TMDB id on the stream

  // vu-movie side: a new stream joins the playlist by itself, so the question
  // is asked *before* it exists — findDuplicates is what POST /api/streams
  // checks (409 "duplicate" unless allowDuplicate is set).
  const items = await playlist.entries();
  assert.deepEqual(items.find((item) => item.streamId === a.id).duplicateOf.sort(), [b.id, c.id].sort(), 'a: the other two copies');
  assert.deepEqual(items.find((item) => item.streamId === c.id).duplicateOf.sort(), [a.id, b.id].sort(), 'no TMDB id on c: matched by title + year');
  const byId = await playlist.findDuplicates({ title: 'Whatever the source calls it', year: 2000, kind: 'movie', tmdbId: 8427 });
  assert.deepEqual(byId.map((hit) => hit.streamId).sort(), [a.id, b.id], 'a TMDB id finds the copies that carry it');
  const byTitle = await playlist.findDuplicates({ title: 'the insider', year: 1999, kind: 'movie' });
  assert.deepEqual(byTitle.map((hit) => hit.streamId).sort(), [a.id, b.id, c.id], 'title + year finds all three');
  assert.deepEqual(await playlist.findDuplicates({ title: 'The Insider', year: 1999, kind: 'series', tmdbId: 8427, season: 1, episode: 2 }), [], 'an episode is its own title');
  assert.deepEqual(await playlist.findDuplicates({ title: 'Collateral', year: 2004, kind: 'movie' }), []);
  const groups = await playlist.duplicates();
  assert.equal(groups.length, 1);
  assert.equal(groups[0].streams.length, 3);

  // Watcharr side: a preview lists the plan without touching anything.
  const preview = await watcharr.syncNow({ reason: 'preview', dryRun: true });
  assert.equal(preview.ok, true, preview.error);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.pushedPlanned, 1, 'one PLANNED for one film, however many copies');
  assert.equal(preview.actions.filter((action) => action.kind === 'push-planned').length, 1);
  assert.equal(preview.actions.filter((action) => action.kind === 'duplicate').length, 0, 'same title + year: one local title to begin with');
  assert.equal(fake.state.watched.length, 0, 'nothing was sent');
  assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).watcharr.state.pushed['movie:8427'], undefined, 'nothing was remembered');
  assert.equal(watcharr.status().lastPreview.reason, 'preview');
  assert.equal(watcharr.status().lastSync?.reason !== 'preview', true, 'a preview is not a sync');

  // The real pass: one entry in Watcharr, and the duplicate is reported.
  const real = await watcharr.syncNow({ reason: 'manual' });
  assert.equal(real.ok, true, real.error);
  assert.equal(real.pushedPlanned, 1);
  assert.equal(fake.state.watched.filter((w) => w.content?.tmdbId === 8427).length, 1);
  assert.equal(watcharr.status().unmatched.length, 0, 'the id-less copy rides along with the two that carry TMDB 8427');

  // A fourth copy under a slightly different title still ends up as the same
  // Watcharr title (same TMDB id): grouped, reported, pushed once.
  await make('dup-d', 'The Insider (Director\'s Cut)', 1999, 8427, 'src-d');
  const grouped = await watcharr.syncNow({ reason: 'manual' });
  assert.equal(grouped.pushedPlanned, 0, 'nothing new for Watcharr');
  assert.equal(grouped.duplicates, 1);
  assert.equal(watcharr.status().duplicates[0].streamIds.length, 4);
  assert.ok(grouped.actions.some((action) => action.kind === 'duplicate'));
  assert.equal(fake.state.watched.filter((w) => w.content?.tmdbId === 8427).length, 1);

  // Watcharr answering "already on watched list" (someone added it in between) is handled, not fatal.
  const client = new watcharr.WatcharrClient({ url: fake.url, username: 'bird', password: 'secret' });
  const again = await client.addWatched({ tmdbId: 8427, type: 'movie', status: 'FINISHED' });
  assert.equal(again.alreadyThere, true);
  assert.equal(fake.state.watched.find((w) => w.content?.tmdbId === 8427).status, 'FINISHED', 'the existing entry was updated instead');
  assert.equal(fake.state.watched.filter((w) => w.content?.tmdbId === 8427).length, 1);

  // autoSync off: start() attaches nothing periodic.
  assert.equal(watcharr.start({ immediate: false }), true);
  assert.equal(watcharr.status().autoSync, false);
  watcharr.stop();
  config.saveConfig({ watcharr: { enabled: false, autoSync: true } });
});

const TITLES = { 1438: 'The Wire', 1396: 'Breaking Bad' };
const YEARS = { 1438: 2002, 1396: 2008, 4607: 2004 };
const show = (id, tmdbId, status, title, episodes = [], extra = {}) => ({
  id, status, createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z',
  content: { tmdbId, title, type: 'tv', release_date: `${YEARS[tmdbId] || 2002}-06-02T00:00:00Z`, poster_path: null },
  watchedEpisodes: episodes.map(([seasonNumber, episodeNumber, st = 'FINISHED'], i) => ({ id: 900 + i, seasonNumber, episodeNumber, status: st, updatedAt: '2026-09-02T00:00:00Z' })),
  ...extra,
});

test('series: progressOf, finished episodes and the next one to look for', () => {
  const seasons = [{ season: 1, episodeCount: 3 }, { season: 2, episodeCount: 2 }];
  const entry = watcharr.normaliseRemote(show(1, 1438, 'WATCHING', 'The Wire', [[1, 1], [1, 2]]));
  assert.deepEqual(entry.episodes.get('s1e2'), { id: 901, status: 'FINISHED', updatedAt: '2026-09-02T00:00:00Z' });
  const progress = watcharr.progressOf(entry, seasons);
  assert.equal(progress.finished, 2);
  assert.deepEqual(progress.last, { season: 1, episode: 2 });
  assert.deepEqual(progress.next, { season: 1, episode: 3 });
  assert.equal(progress.complete, false);
  assert.equal(progress.total, 5);
  const guessed = watcharr.progressOf(entry, null);
  assert.deepEqual(guessed.next, { season: 1, episode: 3, guessed: true }, 'without TMDB: the episode after the last finished one');
  const whole = watcharr.progressOf(watcharr.normaliseRemote(show(2, 1438, 'WATCHING', 'The Wire', [[1, 1], [1, 2], [1, 3], [2, 1], [2, 2]])), seasons);
  assert.equal(whole.complete, true);
  assert.equal(whole.next, null);
  const bySeason = watcharr.progressOf(watcharr.normaliseRemote(show(3, 1438, 'WATCHING', 'The Wire', [], { watchedSeasons: [{ seasonNumber: 1, status: 'FINISHED' }] })), seasons);
  assert.deepEqual(bySeason.next, { season: 2, episode: 1 }, 'a season marked as a whole counts for every episode in it');
  assert.equal(bySeason.finished, 3);
  const fresh = watcharr.progressOf(watcharr.normaliseRemote(show(4, 1438, 'PLANNED', 'The Wire')), seasons);
  assert.deepEqual(fresh.next, { season: 1, episode: 1 });
});

test('series: episodes seen here → FINISHED there under the show, whole show FINISHED when complete, episodes FINISHED there → playlist', async (t) => {
  const fake = await fakeWatcharr();
  t.after(fake.close);
  // TMDB: The Wire has 2 seasons of 2 episodes here (so "complete" is reachable).
  const metadata = await import('../src/metadata/tmdb.js');
  const originalSeasons = metadata.default?.getTVSeasons;
  const seasonsOf = { 1438: [{ season: 1, episodeCount: 2 }, { season: 2, episodeCount: 2 }], 1396: [{ season: 1, episodeCount: 7 }] };
  // showSeasons takes its fetcher as an argument; the sync uses the module one,
  // so prime the cache the sync reads instead.
  const { repo } = await import('../src/core/db.js');
  for (const [id, seasons] of Object.entries(seasonsOf)) await repo.cacheSet(`watcharr:seasons:v1:${id}`, { seasons }, 3600);
  void originalSeasons;

  // Watcharr already: Breaking Bad WATCHING with S01E01+S01E02 finished; The Wire unknown.
  fake.state.watched.push(show(1, 1396, 'WATCHING', 'Breaking Bad', [[1, 1], [1, 2]]));
  config.saveConfig({ watcharr: { enabled: true, url: fake.url, username: 'bird', password: 'secret', onFinished: 'remove', autoSync: false, state: { pushed: {}, applied: [] } } });
  for (const item of await playlist.entries()) await playlist.removeItem(item.streamId);

  const make = (id, title, season, episode, tmdbId) => store.createStream({
    id, title, year: 2002, kind: 'series', sourceId: 'wt', season, episode,
    candidate: { url: `https://cdn.example/${id}.m3u8`, kind: 'hls', meta: { tmdbId } },
  });
  const w11 = await make('wire-11', 'The Wire S01E01', 1, 1, 1438);
  const w12 = await make('wire-12', 'The Wire S01E02', 1, 2, 1438);
  const w21 = await make('wire-21', 'The Wire S02E01', 2, 1, 1438);
  const bb12 = await make('bb-12', 'Breaking Bad S01E02', 1, 2, 1396); // FINISHED in Watcharr already
  const bb13 = await store.createStream({ id: 'bb-13', title: 'Breaking Bad S01E03', year: 2008, kind: 'series', sourceId: 'wt', candidate: { url: 'https://cdn.example/bb13.m3u8', kind: 'hls', meta: { tmdbId: 1396 } } }); // no season/episode fields: parsed from the title
  await playlist.entries();
  history.recordPlay({ streamId: w11.id, title: 'The Wire S01E01', year: 2002, kind: 'series', season: 1, episode: 1, playheadSec: 3400, durationSec: 3600, endedAt: '2026-10-20T21:00:00Z' });
  history.recordPlay({ streamId: w12.id, title: 'The Wire S01E02', year: 2002, kind: 'series', season: 1, episode: 2, playheadSec: 3400, durationSec: 3600, endedAt: '2026-10-21T21:00:00Z' });
  history.recordPlay({ streamId: bb13.id, title: 'Breaking Bad S01E03', year: 2008, kind: 'series', playheadSec: 2900, durationSec: 3000, endedAt: '2026-10-22T21:00:00Z' });

  // Seen = per episode: S01E01's play does not make S02E01 seen.
  assert.equal(history.watchStateFor({ streamId: w21.id, title: 'The Wire S02E01', kind: 'series', season: 2, episode: 1 }), null);
  assert.equal(history.watchStateFor({ streamId: w12.id, title: 'The Wire S01E02', kind: 'series', season: 1, episode: 2 }).seen, true);

  const preview = await watcharr.syncNow({ reason: 'preview', dryRun: true });
  assert.equal(preview.ok, true, preview.error);
  assert.deepEqual(preview.actions.filter((a) => a.kind === 'push-show').map((a) => [a.title, a.status]), [['The Wire', 'WATCHING']]);
  assert.deepEqual(preview.actions.filter((a) => a.kind === 'push-episode').map((a) => `${a.title} ${a.season}x${a.episode}`).sort(), ['Breaking Bad 1x3', 'The Wire 1x1', 'The Wire 1x2']);
  assert.deepEqual(preview.actions.filter((a) => a.kind === 'apply').map((a) => `${a.title} ${a.season}x${a.episode}`).sort(), ['Breaking Bad 1x2', 'Breaking Bad 1x3', 'The Wire 1x1', 'The Wire 1x2']);
  assert.equal(fake.state.watched.length, 1, 'a preview sends nothing');

  const real = await watcharr.syncNow({ reason: 'manual' });
  assert.equal(real.ok, true, real.error);
  assert.equal(real.pushedEpisodes, 3);
  assert.equal(real.applied, 4);
  const wire = fake.state.watched.find((w) => w.content.tmdbId === 1438);
  assert.ok(wire, 'the show was created');
  assert.equal(wire.status, 'WATCHING');
  assert.deepEqual(wire.watchedEpisodes.map((e) => `${e.seasonNumber}x${e.episodeNumber}:${e.status}`), ['1x1:FINISHED', '1x2:FINISHED']);
  const bb = fake.state.watched.find((w) => w.content.tmdbId === 1396);
  assert.deepEqual(bb.watchedEpisodes.map((e) => `${e.seasonNumber}x${e.episodeNumber}`), ['1x1', '1x2', '1x3']);
  const items = await playlist.entries();
  assert.deepEqual(items.map((item) => item.streamId).sort(), [w21.id], 'only the unseen episode stays');
  assert.equal(playlist.removalHistory().find((event) => event.streamId === bb12.id).reason, 'watched');

  // Progress + the watchlist: The Wire → next S02E01 (TMDB counts), Breaking Bad → next S01E04.
  const progress = await watcharr.seriesProgress({ tmdbId: 1438 });
  assert.deepEqual(progress.next, { season: 2, episode: 1 });
  assert.equal(progress.finished, 2);
  assert.deepEqual((await watcharr.finishedEpisodes(1396)).map((e) => `${e.season}x${e.episode}`), ['1x1', '1x2', '1x3']);
  const rail = watcharr.plannedTitles();
  assert.deepEqual(rail.map((row) => [row.title, row.status, row.progress?.next?.season, row.progress?.next?.episode]).sort((a, b) => a[0].localeCompare(b[0])), [['Breaking Bad', 'WATCHING', 1, 4], ['The Wire', 'WATCHING', 2, 1]]);

  // The watchlist hides what is already in the playlist (an episode of The
  // Wire is) unless "show titles I already have"; a show whose seen episodes
  // merely left the playlist is still to be continued, so it stays.
  const watchlist = history.partitionKnown(rail, await playlist.knownTitles(), { hideKinds: ['movie', 'series'] });
  assert.deepEqual(watchlist.results.map((row) => row.title), ['Breaking Bad']);
  assert.deepEqual(watchlist.hiddenKnown.map((row) => [row.title, row.state]), [['The Wire', 'in-playlist']]);
  assert.equal(history.partitionKnown(rail, await playlist.knownTitles(), { includeKnown: true, hideKinds: ['movie', 'series'] }).results.length, 2);

  // The known index tags the show in Search with its progress, hides nothing.
  const split = history.partitionKnown([{ title: 'The Wire', year: 2002, kind: 'series' }, { title: 'Breaking Bad', year: 2008, kind: 'series' }], await playlist.knownTitles());
  assert.equal(split.results.length, 2);
  assert.equal(split.results[0].known.state, 'in-playlist', 'S02E01 is still in the playlist');
  assert.equal(split.results[1].known.state, 'tracked-elsewhere');
  assert.deepEqual(split.results[1].known.progress.next, { season: 1, episode: 4 });

  // The playlist row says what Watcharr says about *that* episode.
  const external = await watcharr.externalStateFor({ title: 'The Wire S01E02', year: 2002, kind: 'series', tmdbId: 1438, season: 1, episode: 2 });
  assert.equal(external.status, 'FINISHED');
  assert.equal(external.scope, 'episode');
  const unseen = await watcharr.externalStateFor({ title: 'The Wire S02E01', year: 2002, kind: 'series', tmdbId: 1438, season: 2, episode: 1 });
  assert.equal(unseen.scope, 'show');
  assert.equal(unseen.status, 'WATCHING');

  // Second pass: nothing is sent twice.
  const calls = fake.state.calls.length;
  const again = await watcharr.syncNow({ reason: 'again' });
  assert.equal(again.pushedEpisodes + again.applied + again.pushedPlanned, 0);
  assert.equal(fake.state.calls.length - calls, 1);

  // Finish The Wire: S02E01 and S02E02 seen → the show becomes FINISHED (all 4 episodes).
  history.recordPlay({ streamId: w21.id, title: 'The Wire S02E01', year: 2002, kind: 'series', season: 2, episode: 1, playheadSec: 3400, durationSec: 3600, endedAt: '2026-10-23T21:00:00Z' });
  const w22 = await make('wire-22', 'The Wire S02E02', 2, 2, 1438);
  await playlist.entries();
  history.recordPlay({ streamId: w22.id, title: 'The Wire S02E02', year: 2002, kind: 'series', season: 2, episode: 2, playheadSec: 3400, durationSec: 3600, endedAt: '2026-10-24T21:00:00Z' });
  const last = await watcharr.syncNow({ reason: 'finale' });
  assert.equal(last.pushedEpisodes, 2);
  assert.equal(last.pushedFinished, 1, 'the show itself');
  assert.equal(fake.state.watched.find((w) => w.content.tmdbId === 1438).status, 'FINISHED');
  assert.ok(last.actions.some((a) => a.kind === 'push-show' && a.status === 'FINISHED'));
  assert.equal((await playlist.entries()).length, 0, 'every episode left the playlist');
  const done = history.partitionKnown([{ title: 'The Wire', year: 2002, kind: 'series' }], await playlist.knownTitles());
  assert.equal(done.results[0].known.state, 'seen-elsewhere', 'a FINISHED show is seen — still shown (series are tagged, not hidden)');
  assert.equal(watcharr.plannedTitles().some((row) => row.title === 'The Wire'), false);

  // A show PLANNED in Watcharr with nothing local: on the rail with S01E01 as next.
  fake.state.watched.push(show(50, 4607, 'PLANNED', 'Lost'));
  await watcharr.syncNow({ reason: 'planned' });
  const lost = watcharr.plannedTitles().find((row) => row.title === 'Lost');
  assert.equal(lost.status, 'PLANNED');
  assert.deepEqual(lost.progress.next, { season: 1, episode: 1, guessed: true }, 'no TMDB seasons cached: guessed');
  config.saveConfig({ watcharr: { enabled: false, autoSync: true } });
});

test('sync with Watcharr unreachable reports the error and leaves the playlist alone', async () => {
  config.saveConfig({ watcharr: { enabled: true, url: 'http://127.0.0.1:9', username: 'bird', password: 'secret' } });
  const before = (await playlist.entries()).length;
  const summary = await watcharr.syncNow({ reason: 'down' });
  assert.equal(summary.ok, false);
  assert.match(summary.error, /ECONNREFUSED|fetch failed/);
  assert.equal((await playlist.entries()).length, before);
  config.saveConfig({ watcharr: { enabled: false } });
  assert.equal(watcharr.seenTitles().length, 0, 'disabled: nothing is hidden');
});

test('UI: the Settings card, the Search button, the Discover tab and the History view exist', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const hist = fs.readFileSync(new URL('../public/history.js', import.meta.url), 'utf8');
  const pl = fs.readFileSync(new URL('../public/playlist.js', import.meta.url), 'utf8');
  assert.match(html, /id="btn-search-watchlist"[^>]*data-watcharr-only/);
  assert.match(html, /data-hist-view="watcharr"/);
  assert.match(app, /key: 'watcharr', title: 'Watcharr'/);
  for (const key of ['enabled', 'url', 'username', 'password', 'syncIntervalMinutes', 'pushFinished', 'pushPlanned', 'pullHide', 'onFinished']) {
    assert.match(app, new RegExp(`'watcharr\\.${key}': \\[`), `label for watcharr.${key}`);
  }
  assert.match(app, /data-discovery-list="watchlist"/);
  assert.match(app, /\/api\/watcharr\/(status|sync|test)/);
  assert.match(app, /seen-elsewhere/);
  assert.match(hist, /\(Watcharr\)/);
  assert.match(pl, /externalTagMarkup/);
});

test('POST /api/streams answers 409 "duplicate" for a film that is already in the playlist, unless allowDuplicate', async (t) => {
  const { createApp } = await import('../src/http/server.js');
  const server = await new Promise((resolve) => { const instance = createApp().listen(0, '127.0.0.1', () => resolve(instance)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body) => fetch(`${base}/api/streams`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  const body = { title: 'Ronin', year: 1998, kind: 'movie', sourceId: 'src-a', candidate: { url: 'https://cdn.example/ronin-a.m3u8', kind: 'hls', meta: { tmdbId: 8195 } } };
  const first = await post(body);
  assert.equal(first.status, 200, await first.text());

  const second = await post({ ...body, sourceId: 'src-b', candidate: { url: 'https://cdn.example/ronin-b.m3u8', kind: 'hls' } });
  assert.equal(second.status, 409);
  const answer = await second.json();
  assert.equal(answer.code, 'duplicate');
  assert.match(answer.error, /“Ronin \(1998\)” is already in the playlist \(source src-a\)/);
  assert.equal(answer.duplicate.existing.length, 1);

  const preview = await post({ ...body, ephemeral: true, candidate: { url: 'https://cdn.example/ronin-p.m3u8', kind: 'hls' } });
  assert.equal(preview.status, 200, 'a preview is not a playlist item');

  const forced = await post({ ...body, sourceId: 'src-b', allowDuplicate: true, candidate: { url: 'https://cdn.example/ronin-b.m3u8', kind: 'hls' } });
  assert.equal(forced.status, 200);
  const dupes = await (await fetch(`${base}/api/playlist/duplicates`)).json();
  assert.equal(dupes.groups.filter((group) => group.title === 'Ronin').length, 1);
  assert.equal(dupes.groups.find((group) => group.title === 'Ronin').streams.length, 2);
  const items = await (await fetch(`${base}/api/playlist`)).json();
  const ronin = (items.items || []).filter((item) => item.title === 'Ronin');
  assert.equal(ronin.length, 2);
  assert.equal(ronin[0].duplicateOf.length, 1);

  const episode1 = await post({ title: 'The Wire S01E01', year: 2002, kind: 'series', season: 1, episode: 1, candidate: { url: 'https://cdn.example/wire-1.m3u8', kind: 'hls', meta: { tmdbId: 1438 } } });
  const episode2 = await post({ title: 'The Wire S01E02', year: 2002, kind: 'series', season: 1, episode: 2, candidate: { url: 'https://cdn.example/wire-2.m3u8', kind: 'hls', meta: { tmdbId: 1438 } } });
  assert.equal(episode1.status, 200);
  assert.equal(episode2.status, 200, 'episodes of one show are different titles');
});
