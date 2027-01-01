/**
 * Individual series episode descriptions in the EPG.
 *
 * Movies get their TMDB/OMDB overview as the EPG <desc>. Episode streams carry
 * an SxxExx title and season/episode numbers, so the old title-matched lookup
 * never reached a provider and every episode published "No plot available".
 * Episode plots now come from TMDB /tv/{id}/season/{n} (or OMDB Season/Episode)
 * and are cached per episode so one episode never overwrites another.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vumovie-episode-epg-'));
process.env.CONFIG_FILE = path.join(tmp, 'config.json');
process.env.LOG_LEVEL = 'error';

const config = await import('../src/core/config.js');
const store = await import('../src/streams/store.js');
const playlist = await import('../src/playlist/index.js');
const plots = await import('../src/metadata/plots.js');

const boxDir = path.join(tmp, 'box');
fs.mkdirSync(boxDir);
fs.writeFileSync(path.join(boxDir, 'bouquets.tv'), '#NAME Bouquets (TV)\n');
config.saveConfig({
  enigma2: {
    host: 'fake-box.test', rootDir: boxDir, ftpEnabled: false, serviceType: 4097,
    bouquetName: 'vu-movie', seriesBouquetName: 'vu-series', seriesLayout: 'seasons',
  },
  metadata: { tmdbApiKey: 'fixture-key', language: 'en-US' },
  scraper: { probeCandidates: false },
  playlist: { prewarmEnabled: false },
  subtitles: { autoSearch: false },
});

const providerCalls = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  const text = String(url);
  if (text.includes('api.themoviedb.org')) {
    providerCalls.push(text);
    if (text.includes('/search/movie')) {
      return new Response(JSON.stringify({ results: [{ id: 11, title: 'Heat', release_date: '1995-12-15', overview: 'Movie plot for Heat' }] }), { status: 200 });
    }
    if (text.includes('/search/tv')) {
      return new Response(JSON.stringify({ results: [{ id: 55, name: 'The Wire', first_air_date: '2002-06-02', overview: 'Show-level overview' }] }), { status: 200 });
    }
    if (text.includes('/tv/55/season/1')) {
      return new Response(JSON.stringify({ episodes: [
        { episode_number: 1, name: 'The Detail', overview: 'Episode one overview' },
        { episode_number: 2, name: 'The Buy-Back', overview: 'Episode two overview' },
      ] }), { status: 200 });
    }
    if (text.includes('/tv/55')) {
      return new Response(JSON.stringify({ id: 55, name: 'The Wire', first_air_date: '2002-06-02', overview: 'Show-level overview', external_ids: { imdb_id: 'tt0285252' }, credits: { cast: [], crew: [] }, videos: { results: [] } }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }
  if (text.includes('fake-box.test')) {
    if (text.includes('/web/about')) return new Response('<e2model>Duo2</e2model>', { status: 200 });
    if (text.includes('servicelistreload')) return new Response('OK', { status: 200 });
    if (text.includes('getservices')) return new Response('<e2service>ok</e2service>', { status: 200 });
  }
  return originalFetch(url, options);
};

after(() => {
  globalThis.fetch = originalFetch;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const files = new Map();
const transportForEpg = (_cfg, dir) => ({
  list: () => new Set(files.get(dir)?.keys() || []),
  read: (name) => files.get(dir)?.get(name) ?? null,
  writeAtomic: (name, content) => {
    if (!files.has(dir)) files.set(dir, new Map());
    files.get(dir).set(name, content);
  },
});

const movie = await store.createStream({ id: 'heat', title: 'Heat', year: 1995, kind: 'movie', candidate: { url: 'http://cdn.test/heat.mp4', kind: 'file' } });
const ep1 = await store.createStream({ id: 'wire-1', title: 'The Wire S01E01', year: 2002, kind: 'series', season: 1, episode: 1, candidate: { url: 'http://cdn.test/wire-1.mp4', kind: 'file' } });
const ep2 = await store.createStream({ id: 'wire-2', title: 'The Wire S01E02', year: 2002, kind: 'series', season: 1, episode: 2, candidate: { url: 'http://cdn.test/wire-2.mp4', kind: 'file' } });
await playlist.saveItems([
  { streamId: movie.id, enabled: true },
  { streamId: ep1.id, enabled: true },
  { streamId: ep2.id, enabled: true },
]);

test('plot lookup resolves each episode individually and caches them separately', async () => {
  const q1 = plots.plotQuery({ title: 'The Wire S01E01', year: 2002, kind: 'series', season: 1, episode: 1 });
  const q2 = plots.plotQuery({ title: 'The Wire S01E02', year: 2002, kind: 'series', season: 1, episode: 2 });
  assert.equal(q1.title, 'The Wire');
  assert.equal(q1.season, 1);
  assert.equal(q1.episode, 1);
  const k1 = plots.plotCacheKeys(q1);
  const k2 = plots.plotCacheKeys(q2);
  assert.ok(k1.every((key) => !k2.includes(key)), 'different episodes have different cache keys');
  assert.ok(k1.every((key) => !plots.plotCacheKeys({ title: 'The Wire', kind: 'series' }).includes(key)),
    'episode keys never collide with the show-level key');

  const found = await plots.resolvePlot(q1);
  assert.equal(found.plot, 'Episode one overview');
  assert.equal(found.tmdbId, 55);
  const again = await plots.resolvePlot(q2);
  assert.equal(again.plot, 'Episode two overview');
});

test('a playlist push publishes the per-episode descriptions in the EPG XMLTV', async () => {
  const { publishPlaylist } = await import('../src/playlist/publish.js');
  providerCalls.length = 0;
  const outcome = await publishPlaylist('http://nas:8080', { reason: 'test' }, { transportForEpg });
  assert.equal(outcome.result.ok, true);
  assert.equal(outcome.epg.state, 'queued');
  assert.equal(outcome.epg.items, 3);
  assert.equal(outcome.epg.plots.missing, 0, 'movie and both episodes all have descriptions');

  const xmltv = files.get('/etc/epgimport').get('vumovie.xml');
  assert.match(xmltv, /<desc>Movie plot for Heat<\/desc>/);
  assert.match(xmltv, /<desc>Episode one overview<\/desc>/);
  assert.match(xmltv, /<desc>Episode two overview<\/desc>/);
  assert.ok(!xmltv.includes('No plot available'), 'no entry falls back to the placeholder');
  assert.ok(!xmltv.includes('<desc>Show-level overview</desc>'), 'episodes carry their own overview, not the show\'s');

  const published = JSON.parse(files.get('/etc/epgimport').get('vumovie.json'));
  assert.deepEqual(published.items.map((item) => item.plot).sort(),
    ['Episode one overview', 'Episode two overview', 'Movie plot for Heat']);

  const saved1 = await store.getStream(ep1.id);
  const saved2 = await store.getStream(ep2.id);
  assert.equal(saved1.payload.meta.plot, 'Episode one overview');
  assert.equal(saved2.payload.meta.plot, 'Episode two overview');

  // The season endpoint is memoised (and episode plots are cached on the
  // stream records), so a repeat push needs at most one season call — zero
  // when the earlier test already primed it.
  const seasonCalls = providerCalls.filter((url) => url.includes('/tv/55/season/1'));
  assert.ok(seasonCalls.length <= 1, 'at most one season request serves every episode of that season');
});

test('OMDB Season/Episode supplies the episode plot when TMDB has no overview', async () => {
  const previousFetch = globalThis.fetch;
  const previousKey = config.getConfig().metadata.omdbApiKey;
  config.getConfig().metadata.omdbApiKey = 'omdb-fixture';
  const urls = [];
  globalThis.fetch = async (url) => {
    const text = String(url);
    urls.push(text);
    if (text.includes('api.themoviedb.org/search/tv')) {
      return new Response(JSON.stringify({ results: [{ id: 77, name: 'Other Show', first_air_date: '2019-01-01', overview: 'Other show overview' }] }), { status: 200 });
    }
    if (text.includes('api.themoviedb.org/tv/77/season/2')) {
      return new Response(JSON.stringify({ episodes: [{ episode_number: 3, name: 'Part Three', overview: '' }] }), { status: 200 });
    }
    if (text.includes('omdbapi.com')) {
      return new Response(JSON.stringify({ Response: 'True', Title: 'Part Three', Type: 'episode', Season: '2', Episode: '3', imdbID: 'tt0000077', Plot: 'OMDB episode three plot' }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  try {
    const result = await plots.lookupPlot(plots.plotQuery({ title: 'Other Show S02E03', kind: 'series', season: 2, episode: 3, year: 2019 }));
    assert.equal(result.plot, 'OMDB episode three plot');
    assert.equal(result.source, 'omdb-episode');
    assert.ok(urls.some((url) => url.includes('Season=2') && url.includes('Episode=3')), 'OMDB got the S/E query');
  } finally {
    config.getConfig().metadata.omdbApiKey = previousKey;
    globalThis.fetch = previousFetch;
  }
});

test('an episode plot still resolves when the series year is not the first-air year', async () => {
  // Field report: series episodes published "No plot available." while movies
  // had their plot. TMDB filters /search/tv on first_air_date_year strictly and
  // a scraper's year for a show is often the season/episode year (2025 for a
  // show that started in 2018), so the search came back empty and nothing
  // retried without the filter. The show title may also keep its "(2025)".
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    const text = String(url);
    calls.push(text);
    if (text.includes('/search/tv')) {
      // Real TMDB behaviour: the year filter is an exact match.
      if (/first_air_date_year=(?!2018\b)\d{4}/.test(text)) return new Response(JSON.stringify({ results: [] }), { status: 200 });
      return new Response(JSON.stringify({ results: [{ id: 55, name: 'The Wire', first_air_date: '2002-06-02', overview: 'Show-level overview' }] }), { status: 200 });
    }
    if (text.includes('/tv/55/season/3')) {
      return new Response(JSON.stringify({ episodes: [{ episode_number: 4, name: 'Hamsterdam', overview: 'Hamsterdam overview' }] }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  try {
    const found = await plots.lookupPlot(plots.plotQuery({
      title: 'The Wire (2002) S03E04', kind: 'series', season: 3, episode: 4, year: 2005,
    }));
    assert.equal(found?.plot, 'Hamsterdam overview', 'the episode plot resolves despite the year mismatch');
    const retried = calls.filter((url) => url.includes('/search/tv'));
    assert.ok(retried.some((url) => url.includes('first_air_date_year=2005')), 'the exact search runs first');
    assert.ok(retried.some((url) => !url.includes('first_air_date_year')), 'and is retried without the year filter');
    assert.ok(!retried.some((url) => url.includes('The%20Wire%20(2002)') || url.includes('The+Wire+(2002)')),
      'the year suffix is not part of the show name asked of TMDB');
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('a movie still needs a matching year; a series may be older than the record year', async () => {
  // Movies keep the ±1 year rule; for a show only a *later* first-air year
  // rules it out (a show already running is the same show).
  assert.equal(plots.matchesTitle({ title: 'Heat', year: 1995, kind: 'movie' }, { title: 'Heat', year: 1986 }), false);
  assert.equal(plots.matchesTitle({ title: 'Heat', year: 1995, kind: 'movie' }, { title: 'Heat', year: 1995 }), true);
  assert.equal(plots.matchesTitle({ title: 'Trinity', year: 2025, kind: 'series' }, { title: 'Trinity', year: 2018 }), true);
  assert.equal(plots.matchesTitle({ title: 'Trinity', year: 2018, kind: 'series' }, { title: 'Trinity', year: 2025 }), false);
  assert.equal(plots.matchesTitle({ title: 'Trinity', year: 2025, kind: 'series' }, { title: 'Other Show', year: 2025 }), false);
});

test('an episode that exists only as a title ("Show S01E02") still gets its episode plot', async () => {
  // Records written without season/episode fields (an older stream, or one
  // added outside the picker) used to be queried as the literal title
  // "Trinity S01E02", which matches no provider title — every such episode
  // published "No plot available.". The numbers are parsed from the title.
  const q = plots.plotQuery({ title: 'Trinity S01E02', kind: 'series', year: 2025 });
  assert.equal(q.title, 'Trinity');
  assert.equal(q.season, 1);
  assert.equal(q.episode, 2);

  const previousFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    const text = String(url);
    urls.push(text);
    if (text.includes('/search/tv')) return new Response(JSON.stringify({ results: [{ id: 88, name: 'Trinity', first_air_date: '2018-01-01', overview: 'Show overview' }] }), { status: 200 });
    if (text.includes('/tv/88/season/1')) return new Response(JSON.stringify({ episodes: [{ episode_number: 2, name: 'Two', overview: 'Second episode' }] }), { status: 200 });
    return new Response('{}', { status: 404 });
  };
  try {
    const found = await plots.lookupPlot({ title: 'Trinity S01E02', kind: 'series', year: 2025 });
    assert.equal(found?.plot, 'Second episode');
    assert.ok(urls.some((url) => url.includes('/tv/88/season/1')), 'the season endpoint was asked');
  } finally {
    globalThis.fetch = previousFetch;
  }
});
