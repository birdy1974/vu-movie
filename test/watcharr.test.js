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
        const entry = {
          id: state.nextId++, status: json.status, createdAt: json.watchedDate || '2026-10-24T10:00:00Z', updatedAt: json.watchedDate || '2026-10-24T10:00:00Z',
          content: { tmdbId: json.tmdbId, title: `tmdb ${json.tmdbId}`, type: json.contentType, poster_path: null },
        };
        state.watched.push(entry);
        return send(200, entry);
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
