import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vu-movie-recovery-'));
process.env.CONFIG_FILE = path.join(directory, 'vumovie.json');
process.env.LOG_LEVEL = 'error';

const config = await import('../src/core/config.js');
config.loadConfig();
// These tests cover renewing a positive token lifetime; 0 (the default) means
// the token never expires, so the lifetime is pinned explicitly here.
config.getConfig().app.tokenTtlMinutes = 4320;
const store = await import('../src/streams/store.js');
const recovery = await import('../src/streams/recovery.js');

const probe = {
  container: 'mpegts',
  durationSec: 90,
  video: { codec: 'h264', width: 1920, height: 1080, fps: 24 },
  audio: [{ codec: 'aac', channels: 2 }],
  subtitles: [],
};

async function makeStream(id, { sourceId = 'cinejoy', title = 'The Matrix', year = 1999 } = {}) {
  return store.createStream({
    id,
    token: `stable-token-${id}`,
    title,
    year,
    kind: 'movie',
    sourceId,
    candidate: {
      url: `https://dead.example/${id}.m3u8`,
      sourceId,
      kind: 'hls',
      headers: { Referer: 'https://cinejoy.pk/' },
    },
  });
}

function proberForFreshUrl(freshUrl) {
  return async (candidates) => candidates.map((candidate) => candidate.url === freshUrl
    ? { ...candidate, ok: true, probe, probeMs: 25 }
    : { ...candidate, ok: false, error: 'probe failed (expired token)' });
}

test('a dead upstream is refreshed on the same provider without changing the public stream URL', async () => {
  const stream = await makeStream('same-provider');
  let searched = 0;
  let resolved = 0;
  const freshUrl = 'https://cdn.example/matrix-fresh.m3u8';
  const outcome = await recovery.ensureStreamReady(stream, {
    forceCheck: true,
    reason: 'test',
    prober: proberForFreshUrl(freshUrl),
    searchSource: async (source, query) => {
      searched += 1;
      assert.equal(source.id, 'cinejoy');
      assert.equal(query, 'The Matrix');
      return [{ title: 'The Matrix (1999)', year: 1999, kind: 'movie', sourceId: 'cinejoy', url: 'https://cinejoy.pk/watch/matrix' }];
    },
    searchAll: async () => { throw new Error('fallback provider search should not run'); },
    resolveTarget: async (request) => {
      resolved += 1;
      assert.equal(request.url, 'https://cinejoy.pk/watch/matrix');
      return { candidates: [{ url: freshUrl, sourceId: 'cinejoy', kind: 'hls', headers: { Referer: request.url } }] };
    },
  });

  assert.equal(searched, 1);
  assert.equal(resolved, 1);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.repaired, true);
  assert.equal(outcome.result.state, 'working');
  assert.equal(outcome.result.sourceChanged, false);
  assert.equal(outcome.stream.id, stream.id);
  assert.equal(outcome.stream.token, stream.token, 'the generated stream token stays stable');
  assert.deepEqual(store.urlsFor(outcome.stream, 'http://nas.example'), store.urlsFor(stream, 'http://nas.example'), 'every generated output URL stays stable');
  assert.equal(outcome.stream.upstream.url, freshUrl);
  assert.equal(outcome.stream.source_id, 'cinejoy');
  assert.ok(Date.parse(outcome.stream.expires_at) > Date.now(), 'the stream URL lifetime is renewed');

  const cached = await recovery.ensureStreamReady(stream.id, {
    prober: async () => { throw new Error('a recent successful check should be cached'); },
  });
  assert.equal(cached.ok, true);
  assert.equal(cached.result.cached, true);
});

test('a dead same-provider result falls back to another enabled site and keeps the stream token', async () => {
  const stream = await makeStream('other-provider');
  const freshUrl = 'https://cdn.example/matrix-other-site.m3u8';
  let sameProviderSearches = 0;
  let otherProviderSearches = 0;
  const outcome = await recovery.ensureStreamReady(stream, {
    forceCheck: true,
    reason: 'test',
    prober: proberForFreshUrl(freshUrl),
    searchSource: async () => { sameProviderSearches += 1; return []; },
    searchAll: async (query, options) => {
      otherProviderSearches += 1;
      assert.equal(query, 'The Matrix');
      assert.ok(options.sources.includes('vidbox'));
      return { results: [{ title: 'The Matrix', year: 1999, kind: 'movie', sourceId: 'vidbox', url: 'https://vidbox.vc/watch/matrix' }] };
    },
    resolveTarget: async (request) => ({
      candidates: [{ url: freshUrl, sourceId: request.sourceId, kind: 'hls', headers: { Referer: request.url } }],
    }),
  });

  assert.equal(sameProviderSearches, 1);
  assert.equal(otherProviderSearches, 1);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.repaired, true);
  assert.equal(outcome.result.sourceChanged, true);
  assert.equal(outcome.result.previousSourceId, 'cinejoy');
  assert.equal(outcome.stream.token, stream.token);
  assert.equal(outcome.stream.source_id, 'vidbox');
  assert.equal(outcome.stream.upstream.url, freshUrl);
});

test('recovery rejects a same-title result whose known release year does not match', async () => {
  const stream = await makeStream('year-mismatch');
  let resolves = 0;
  const outcome = await recovery.ensureStreamReady(stream, {
    forceCheck: true,
    prober: async (candidates) => candidates.map((candidate) => ({ ...candidate, ok: false, error: 'dead' })),
    searchSource: async () => [{ title: 'The Matrix', year: 2003, kind: 'movie', sourceId: 'cinejoy', url: 'https://cinejoy.pk/watch/matrix-2003' }],
    searchAll: async () => ({ results: [{ title: 'The Matrix', year: 2003, kind: 'movie', sourceId: 'vidbox', url: 'https://vidbox.vc/watch/matrix-2003' }] }),
    resolveTarget: async () => { resolves += 1; throw new Error('a mismatched year must not be resolved'); },
  });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.repaired, false);
  assert.equal(resolves, 0);
  assert.equal(outcome.stream.upstream.url, stream.upstream.url);
  assert.match(outcome.error, /no playable match/);
});

test('failed checks do not resolve when auto-repair is disabled', async () => {
  const stream = await makeStream('repair-disabled');
  let searches = 0;
  const outcome = await recovery.ensureStreamReady(stream, {
    forceCheck: true,
    autoRepair: false,
    prober: async (candidates) => candidates.map((candidate) => ({ ...candidate, ok: false, error: 'dead' })),
    searchSource: async () => { searches += 1; return []; },
    searchAll: async () => { searches += 1; return { results: [] }; },
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.repaired, false);
  assert.equal(outcome.result.state, 'dead');
  assert.equal(searches, 0);
});

test('a repair keeps the resolution the item had, else takes Full HD — never simply the highest', async () => {
  const offer = (height) => ({ url: `https://cdn.example/fresh-${height}.m3u8`, sourceId: 'cinejoy', kind: 'hls', height, quality: `${height}p` });
  const proberAllGood = async (candidates) => candidates.map((candidate) => (String(candidate.url).includes('dead.example')
    ? { ...candidate, ok: false, error: 'probe failed (expired token)' }
    : { ...candidate, ok: true, probeMs: 20, probe: { ...probe, video: { ...probe.video, height: candidate.height, width: Math.round(candidate.height * 16 / 9) } } }));
  const search = async () => [{ title: 'The Matrix (1999)', year: 1999, kind: 'movie', sourceId: 'cinejoy', url: 'https://cinejoy.pk/watch/matrix' }];

  // The item had no known resolution → Full HD, although 4K is offered first.
  const plain = await makeStream('prefer-fhd');
  const fhd = await recovery.ensureStreamReady(plain, {
    forceCheck: true, reason: 'test', prober: proberAllGood, searchSource: search,
    searchAll: async () => [],
    resolveTarget: async () => ({ candidates: [offer(2160), offer(1080), offer(720)] }),
  });
  assert.equal(fhd.ok, true);
  assert.equal(fhd.stream.upstream.url, 'https://cdn.example/fresh-1080.m3u8');

  // The item was 720p by choice → the repair stays at 720p.
  const sd = await store.createStream({
    id: 'keep-720', token: 'stable-token-keep-720', title: 'The Matrix', year: 1999, kind: 'movie', sourceId: 'cinejoy',
    candidate: { url: 'https://dead.example/keep-720.m3u8', sourceId: 'cinejoy', kind: 'hls', height: 720, quality: '720p' },
  });
  const kept = await recovery.ensureStreamReady(sd, {
    forceCheck: true, reason: 'test', prober: proberAllGood, searchSource: search,
    searchAll: async () => [],
    resolveTarget: async () => ({ candidates: [offer(2160), offer(1080), offer(720)] }),
  });
  assert.equal(kept.ok, true);
  assert.equal(kept.stream.upstream.url, 'https://cdn.example/fresh-720.m3u8');

  // Only 4K and 480p left → 480p (lower before higher).
  const low = await makeStream('prefer-lower');
  const lower = await recovery.ensureStreamReady(low, {
    forceCheck: true, reason: 'test', prober: proberAllGood, searchSource: search,
    searchAll: async () => [],
    resolveTarget: async () => ({ candidates: [offer(2160), offer(480)] }),
  });
  assert.equal(lower.stream.upstream.url, 'https://cdn.example/fresh-480.m3u8');
});

test('audioRepair swaps a working-but-silent stream only for a candidate that has sound', async () => {
  const silentCheck = (stream) => ({
    streamId: stream.id, title: stream.title, sourceId: 'cinejoy', enabled: true,
    state: 'working', ok: true, error: null, probeMs: 10,
    audioMissing: true,
    probe: { container: 'hls', durationSec: 90, video: { codec: 'h264', width: 1280, height: 720 }, audio: [], subtitleTracks: 0 },
    variants: 0,
  });
  const search = async () => [{ title: 'The Matrix (1999)', year: 1999, kind: 'movie', sourceId: 'cinejoy', url: 'https://cinejoy.pk/watch/matrix' }];
  const masterUrl = 'https://cdn.example/matrix/master.m3u8';
  const rig = (freshProbe) => ({
    searchSource: search,
    searchAll: async () => { throw new Error('fallback provider search should not run'); },
    resolveTarget: async () => ({ candidates: [{ url: masterUrl, sourceId: 'cinejoy', kind: 'hls', headers: { Referer: 'https://cinejoy.pk/' } }] }),
    prober: async (candidates) => candidates.map((candidate) => (candidate.url === masterUrl
      ? { ...candidate, ok: true, probe: freshProbe, probeMs: 25 }
      : { ...candidate, ok: true, probe: { ...probe, audio: [] }, probeMs: 25 })),
  });

  // A re-resolve that finds the master (sound merged into its probe) heals
  // the item; the public URL/token stay put.
  const healed = await makeStream('audio-heal');
  const fixed = await recovery.ensureStreamReady(healed, {
    reason: 'manual-playlist-check', autoRepair: true, audioRepair: true,
    initialCheck: silentCheck(healed), ...rig(probe),
  });
  assert.equal(fixed.ok, true);
  assert.equal(fixed.repaired, true);
  assert.equal(fixed.result.audioMissing, false);
  assert.equal(fixed.stream.upstream.url, masterUrl);
  assert.equal(fixed.stream.token, healed.token);

  // A re-resolve that is just as silent keeps the original stream — it still
  // plays — and the result keeps the flag for the UI.
  const stuck = await makeStream('audio-stuck');
  const kept = await recovery.ensureStreamReady(stuck, {
    reason: 'manual-playlist-check', autoRepair: true, audioRepair: true,
    initialCheck: silentCheck(stuck), ...rig({ ...probe, audio: [] }),
  });
  assert.equal(kept.ok, true);
  assert.equal(kept.repaired, false);
  assert.equal(kept.result.audioMissing, true);
  assert.equal(kept.stream.upstream.url, stuck.upstream.url);

  // Without the explicit audioRepair opt-in (playback, scheduled sweeps) a
  // silent-but-working stream is left exactly as it was: no searches at all.
  const plain = await makeStream('audio-untouched');
  let searches = 0;
  const untouched = await recovery.ensureStreamReady(plain, {
    reason: 'playback', autoRepair: true,
    initialCheck: silentCheck(plain),
    searchSource: async () => { searches += 1; return []; },
    searchAll: async () => { searches += 1; return { results: [] }; },
    prober: async () => { throw new Error('no probing on the working path'); },
  });
  assert.equal(untouched.ok, true);
  assert.equal(untouched.repaired, false);
  assert.equal(searches, 0);
});

test('a series episode is recovered through its SHOW, and resolved for its own episode', async () => {
  // Field report (series "Trinity" from Redflix): a series stream is one
  // episode, so its title is "Trinity S01E05". Every source catalogue lists
  // shows, not episodes: recovery asked for the episode title and demanded a
  // row whose canonical key equalled "trinity s01e05", matched nothing, and
  // either left the dead upstream dead or gave up the audio repair with "no
  // re-resolve found a version with audio". The query must be the show and
  // the match must accept the show's row.
  const stream = await store.createStream({
    id: 'trinity-episode', token: 'stable-token-trinity', title: 'Trinity S01E05', year: 2025, kind: 'series',
    sourceId: 'redflix', season: 1, episode: 5,
    candidate: { url: 'https://dead.example/trinity-s01e05.m3u8', sourceId: 'redflix', kind: 'hls', headers: {} },
  });
  const queried = [];
  const requested = [];
  const freshUrl = 'https://cdn.example/trinity-s01e05-fresh.m3u8';
  const outcome = await recovery.ensureStreamReady(stream, {
    forceCheck: true, reason: 'test',
    prober: proberForFreshUrl(freshUrl),
    searchSource: async (source, query) => {
      queried.push(query);
      assert.equal(source.id, 'redflix');
      // The source knows the SHOW; its row carries the show's first-air year.
      return [{ title: 'Trinity', year: 2018, kind: 'series', sourceId: 'redflix', url: 'https://redflix.club/play?id=5687&type=tv' }];
    },
    searchAll: async () => { throw new Error('fallback provider search should not run'); },
    resolveTarget: async (request) => {
      requested.push(request);
      return { candidates: [{ url: freshUrl, sourceId: 'redflix', kind: 'hls', headers: { Referer: request.url } }] };
    },
  });

  assert.deepEqual(queried, ['Trinity'], 'the provider is asked for the show, not the episode title');
  assert.equal(requested.length, 1);
  assert.equal(requested[0].title, 'Trinity', 'resolveTarget sees the show title too (its MovieBox fallback matches by title)');
  assert.equal(requested[0].kind, 'series');
  assert.equal(requested[0].season, 1, 'the episode being repaired is the one resolved');
  assert.equal(requested[0].episode, 5);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.repaired, true);
  assert.equal(outcome.stream.upstream.url, freshUrl);
  assert.equal(outcome.stream.token, stream.token, 'the public stream token stays stable');
  assert.equal(outcome.stream.upstream.season, 1, 'the episode grouping survives the refresh');
  assert.equal(outcome.stream.upstream.episode, 5);
});

test('the audio repair of a silent series episode reaches a source with sound', async () => {
  // The same gap on the silent path: the manual playlist check re-resolves a
  // working-but-silent stream and only adopts a candidate whose probe has
  // audio (streams/recovery.js). For a series episode that search never
  // matched anything, so the "no audio found" tag could never be cleared.
  const silentProbe = { ...probe, audio: [] };
  const stream = await store.createStream({
    id: 'trinity-silent', token: 'stable-token-trinity-silent', title: 'Trinity S01E05', year: 2025, kind: 'series',
    sourceId: 'redflix', season: 1, episode: 5,
    candidate: { url: 'https://cdn.example/trinity/variant.m3u8', sourceId: 'redflix', kind: 'hls', probe: silentProbe, headers: {} },
  });
  const masterUrl = 'https://cdn.example/trinity/master.m3u8';
  const outcome = await recovery.ensureStreamReady(stream, {
    reason: 'manual-playlist-check', autoRepair: true, audioRepair: true,
    initialCheck: {
      streamId: stream.id, title: stream.title, sourceId: 'redflix', enabled: true,
      state: 'working', ok: true, error: null, probeMs: 10, audioMissing: true,
      probe: { container: 'hls', durationSec: 2096, video: { codec: 'h264', width: 1920, height: 1080 }, audio: [], subtitleTracks: 0 },
      variants: 0,
    },
    searchSource: async (source, query) => {
      assert.equal(query, 'Trinity');
      return [{ title: 'Trinity', year: 2018, kind: 'series', sourceId: 'redflix', url: 'https://redflix.club/play?id=5687&type=tv' }];
    },
    searchAll: async () => ({ results: [] }),
    resolveTarget: async () => ({ candidates: [{ url: masterUrl, sourceId: 'redflix', kind: 'hls', headers: {} }] }),
    prober: async (candidates) => candidates.map((candidate) => (candidate.url === masterUrl
      ? { ...candidate, ok: true, probe, probeMs: 25 }
      : { ...candidate, ok: true, probe: silentProbe, probeMs: 25 })),
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.repaired, true, 'the silent episode was re-resolved and repaired');
  assert.equal(outcome.result.audioMissing, false);
  assert.equal(outcome.stream.upstream.url, masterUrl, 'the master that carries the sound became the upstream');
});

test('a series episode record without stored S/E still resolves the episode in its title', async () => {
  // Older records (and streams added before the picker kept season/episode)
  // carry the episode only as "Trinity S01E05". Recovery used to pass 0/0, so
  // the fresh resolve returned a different episode's stream.
  const stream = await store.createStream({
    id: 'trinity-no-se', token: 'stable-token-trinity-no-se', title: 'Trinity S01E05', year: 2025, kind: 'series',
    sourceId: 'redflix',
    candidate: { url: 'https://dead.example/trinity-old.m3u8', sourceId: 'redflix', kind: 'hls', headers: {} },
  });
  assert.equal(stream.upstream.season, null);
  let asked = null;
  const freshUrl = 'https://cdn.example/trinity-s01e05-old-fresh.m3u8';
  const outcome = await recovery.ensureStreamReady(stream, {
    forceCheck: true, reason: 'test',
    prober: proberForFreshUrl(freshUrl),
    searchSource: async () => [{ title: 'Trinity', year: 2018, kind: 'series', sourceId: 'redflix', url: 'https://redflix.club/play?id=5687&type=tv' }],
    searchAll: async () => ({ results: [] }),
    resolveTarget: async (request) => {
      asked = request;
      return { candidates: [{ url: freshUrl, sourceId: 'redflix', kind: 'hls', headers: {} }] };
    },
  });
  assert.equal(outcome.repaired, true);
  assert.equal(asked.title, 'Trinity');
  assert.equal(asked.season, 1, 'the S/E parsed from the title is what the resolve asks for');
  assert.equal(asked.episode, 5);
  assert.equal(outcome.stream.upstream.season, 1, 'and it is stored on the refreshed record');
  assert.equal(outcome.stream.upstream.episode, 5);
});

test('a source that lists episodes by name matches the series episode too', async () => {
  // Some sources put the episode code in the row title; accepting only the
  // show's key would skip that row even though it is the same episode.
  const stream = await store.createStream({
    id: 'trinity-episode-row', token: 'stable-token-trinity-row', title: 'Trinity S01E05', year: 2025, kind: 'series',
    sourceId: 'redflix', season: 1, episode: 5,
    candidate: { url: 'https://dead.example/trinity-row.m3u8', sourceId: 'redflix', kind: 'hls', headers: {} },
  });
  const freshUrl = 'https://cdn.example/trinity-row-fresh.m3u8';
  let resolved = 0;
  const outcome = await recovery.ensureStreamReady(stream, {
    forceCheck: true, reason: 'test',
    prober: proberForFreshUrl(freshUrl),
    searchSource: async () => [{ title: 'Trinity S01E05', year: 2025, kind: 'series', sourceId: 'redflix', url: 'https://redflix.club/play?id=5687&type=tv&s=1&e=5' }],
    searchAll: async () => ({ results: [] }),
    resolveTarget: async () => { resolved += 1; return { candidates: [{ url: freshUrl, sourceId: 'redflix', kind: 'hls', headers: {} }] }; },
  });
  assert.equal(resolved, 1);
  assert.equal(outcome.repaired, true);
  assert.equal(outcome.stream.upstream.url, freshUrl);
});
