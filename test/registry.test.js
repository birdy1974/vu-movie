/**
 * Registry behaviour that does not need the internet.
 *
 * These tests cover the two mistakes that made the resolve endpoint return
 * "no candidates" with no explanation: ignoring non-http URLs, and treating a
 * missing ffprobe as "this stream is dead".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveTarget, listSources, matchSourceByUrl, getSource } from '../src/scrapers/registry.js';
import { preferredCandidate, probeCandidates, rankCandidates, candidateKey, dedupeCandidates, headerOnlyReason, MIN_MOVIE_BYTES, manifestDurationSec } from '../src/scrapers/registry.js';
import http from 'node:http';

test('the built-in catalog includes the requested URLs and merges confirmed Flixer aliases', () => {
  const sources = listSources();
  const ids = sources.map((s) => s.id);
  assert.ok(sources.length >= 17, `only ${sources.length} sources: ${ids.join(', ')}`);
  assert.ok(!ids.includes('moviebox'), 'MovieBox is queried separately, not a site recipe');
  for (const host of [
    'overlook.cx', 'cinevo.us', 'cinejoy.pk', 'flixhub.studio', 'redflix.club', '1flow.st', 'cinezo.st',
    'flixer.gd', 'vidbox.vc', 'nunflix.cx', 'moviewiser.com', 'purehd.cc',
    'fmovies123.me', 'filmween.net', 'pc.netmovie.site', 'www.1tube.org', 'nippleflix.org',
  ]) {
    assert.ok(matchSourceByUrl(`https://${host}/`), `no recipe for ${host} (have: ${ids.join(', ')})`);
  }
  assert.ok(sources.every((s) => s.enabled === true || s.id === 'flixhub', 'every enabled recipe needs home/search/resolve; flixhub is disabled (parked)'));
  assert.ok(sources.every((s) => s.home && s.search?.url && s.resolve), 'every recipe needs home/search/resolve');

  // Flixer.su was confirmed (Dec 2026) to redirect to flixer.gd and serve the
  // exact same search-results page, so the two entries are merged per
  // requirements.md. The merged recipe must still match both domains.
  const flixerGd = getSource('flixer-gd');
  assert.ok(flixerGd, 'Flixer.gd should have a recipe');
  assert.equal(getSource('flixer-su'), null, 'Flixer.su is merged into Flixer.gd after confirmed redirect');
  assert.deepEqual(flixerGd.mirrors, []);
  assert.equal(matchSourceByUrl('https://flixer.gd/search?q=Runner')?.id, 'flixer-gd');
  assert.equal(matchSourceByUrl('https://flixer.su/search?q=Runner')?.id, 'flixer-gd', 'flixer.su URLs resolve to the merged flixer-gd recipe');
  // The merged recipe matches both domains.
  assert.ok(flixerGd.match.includes('flixer.gd') && flixerGd.match.includes('flixer.su'), 'merged flixer-gd matches both domains');
  for (const id of ['overlook', 'nunflix', 'moviewiser', 'filmween', 'netmovie', 'nippleflix']) {
    assert.equal(getSource(id)?.search?.openMode, 'home', `${id} should use its safe homepage for direct-open links`);
  }
  assert.equal(getSource('vidbox')?.search?.openMode, undefined, 'confirmed search routes stay query-specific');
});

test('confirmed path-style search recipes remain configured', () => {
  assert.equal(getSource('purehd')?.search?.url, 'https://purehd.cc/search/{query}');
  assert.equal(getSource('fmovieshd')?.search?.url, 'https://fmovies123.me/search/{query}');
  assert.equal(getSource('1tube')?.search?.url, 'https://www.1tube.org/search?q={query}');
});

test('a pasted page URL is matched to its recipe', () => {
  const source = matchSourceByUrl('https://flixhub.studio/watch/movie/tt1234');
  assert.equal(source?.id, 'flixhub');
  assert.equal(getSource('cinejoy')?.name, 'Cinejoy');
  assert.equal(getSource('cinejoy')?.resolve?.playerPathPrefix, '/watch');
  assert.equal(matchSourceByUrl('https://unknown.example/x'), null);
});

test('a direct non-http URL is offered as-is instead of being ignored', async () => {
  const resolved = await resolveTarget({ url: '/mnt/media/movie.mp4', useBrowser: false });
  assert.equal(resolved.candidates.length, 1);
  assert.equal(resolved.candidates[0].url, '/mnt/media/movie.mp4');
  assert.equal(resolved.candidates[0].kind, 'file');
  assert.equal(resolved.ok, true);
});

test('a direct http media URL is offered as-is when sniffing is off', async () => {
  const resolved = await resolveTarget({ url: 'https://cdn.example.com/x/master.m3u8', useBrowser: false });
  assert.equal(resolved.candidates.length, 1);
  assert.equal(resolved.candidates[0].kind, 'hls');
  assert.equal(resolved.ok, true);
});

test('nothing found comes back with an explanation, not just empty', async () => {
  const resolved = await resolveTarget({ useBrowser: false });
  assert.equal(resolved.ok, false);
  assert.ok(resolved.error && resolved.error.length > 10, 'expected a human readable error');
});

test('probing keeps candidates when ffprobe is unavailable', async () => {
  // In the test sandbox ffprobe usually is not installed; when it is, this test
  // simply verifies the normal path (probe attempted, candidate still listed).
  const candidates = [{ url: '/mnt/media/movie.mp4', kind: 'file', label: 'direct' }];
  const probed = await probeCandidates(candidates, { limit: 1 });
  assert.equal(probed.length, 1);
  assert.ok(probed[0].ok !== false, 'a candidate must not be rejected just because probing failed');
});

test('ranking prefers playable, higher resolution and known quality', () => {
  const ranked = rankCandidates([
    { url: 'a', ok: false, quality: '1080p' },
    { url: 'b', ok: true, quality: '480p' },
    { url: 'c', ok: true, quality: '1080p' },
  ]);
  assert.equal(ranked[0].url, 'c');
  assert.equal(ranked[ranked.length - 1].url, 'a');
});

test('dedupeCandidates collapses URLs differing only in CDN signatures/timestamps', () => {
  // Two URLs that only differ by CloudFront Policy/Signature (common for signed CDNs).
  const u1 = 'https://cdn.example.com/pl/playlist.m3u8?Policy=abc123&Signature=xyz&Key-Pair-Id=K1&t=1700000';
  const u2 = 'https://cdn.example.com/pl/playlist.m3u8?Policy=def456&Signature=uvw&Key-Pair-Id=K1&t=1700001';
  const u3 = 'https://cdn.example.com/pl/other.m3u8'; // genuinely different path
  const list = [
    { url: u1, sourceId: 'a', headers: { Referer: 'https://a/' } },
    { url: u2, sourceId: 'a', headers: { 'User-Agent': 'x' } },
    { url: u3, sourceId: 'b' },
  ];
  // Same playlist under different signatures → same candidateKey
  assert.equal(candidateKey(u1), candidateKey(u2));
  assert.notEqual(candidateKey(u1), candidateKey(u3));
  const deduped = dedupeCandidates(list);
  assert.equal(deduped.length, 2, 'signed-URL duplicates should collapse');
  // Headers from both entries should be merged (Referer from u1, UA from u2).
  const merged = deduped.find((c) => candidateKey(c.url) === candidateKey(u1));
  assert.ok(merged, 'merged candidate must be present');
  assert.equal(merged.headers.Referer, 'https://a/', 'Referer from first entry preserved');
  assert.equal(merged.headers['User-Agent'], 'x', 'User-Agent from second entry merged in');
});


import { sortResultsForDisplay, canonicalTitleKey, fillMissingMetadata } from '../src/scrapers/registry.js';

test('canonicalTitleKey strips year suffixes and quality tags', () => {
  assert.equal(canonicalTitleKey('Unabomber (2022)'), 'unabomber');
  assert.equal(canonicalTitleKey('UNABOMBER'), 'unabomber');
  assert.equal(canonicalTitleKey('Dune: Part Two HD'), 'dune part two');
});

test('sortResultsForDisplay groups same movies from different sources contiguously', () => {
  // Sources finish in pool order (3-at-a-time) → e.g. flixhub, cinejoy, redflix interleave.
  const results = [
    { title: 'Unabomber', year: 2022, kind: 'movie', sourceId: 'flixhub', url: 'a' },
    { title: 'The Net', year: 2003, kind: 'movie', sourceId: 'redflix', url: 'b' },
    { title: 'Unabomber (2022)', year: 2022, kind: 'movie', sourceId: 'overlook', url: 'c' },
    { title: 'Fantasma: Il Caso Unabomber', year: 2025, kind: 'series', sourceId: 'cinejoy', url: 'd' },
    { title: 'Unabomber', kind: 'movie', sourceId: 'cinejoy', url: 'e' },   // year missing
    { title: 'Unabomber', year: 2022, kind: 'movie', sourceId: 'redflix', url: 'f' },
  ];
  const filled = fillMissingMetadata(results);
  // The yearless "Unabomber" from cinejoy should pick up year 2022 from the consensus.
  const yearless = filled.find((r) => r.url === 'e');
  assert.equal(yearless.year, 2022, 'fillMissingMetadata should propagate consensus year');

  const sorted = sortResultsForDisplay(filled);
  // After sort, the three Unabomber 2022 entries must be contiguous (indices 0,1,2 or similar),
  // ordered by source preference (overlook first, then others).
  const unabomberIdxs = sorted.map((r, i) => r.url === 'a' || r.url === 'c' || r.url === 'e' || r.url === 'f' ? i : -1).filter((i) => i >= 0);
  assert.equal(unabomberIdxs.length, 4, 'all four Unabomber 2022 results');
  assert.ok(unabomberIdxs[unabomberIdxs.length - 1] - unabomberIdxs[0] === unabomberIdxs.length - 1,
    `Unabomber results must be contiguous: got indices ${unabomberIdxs.join(',')}`);
  // Overlook (rank 0) comes first among Unabomber entries.
  assert.equal(sorted[unabomberIdxs[0]].sourceId, 'overlook', 'best source preferred within group');
});

test('a header-only file is not a movie, whatever ffprobe says about its codecs', () => {
  // The 1080p init.mp4 probed as h264 1920x1080 and was 1417 bytes long.
  assert.ok(headerOnlyReason({ sizeBytes: 1417, video: { codec: 'h264', width: 1920, height: 1080 } }));
  assert.equal(headerOnlyReason({ sizeBytes: MIN_MOVIE_BYTES - 1 }) !== null, true);
  assert.equal(headerOnlyReason({ sizeBytes: 700 * 1024 * 1024 }), null, 'a real movie passes');
  assert.equal(headerOnlyReason({ durationSec: 5400 }), null, 'no size reported: not judged here');
  assert.equal(headerOnlyReason(null), null);
});

test('an fMP4 init segment is rejected by the probe without any network access', async () => {
  // Rejected before ffprobe runs, so it fails the same way with or without ffprobe installed.
  const [probed] = await probeCandidates([
    { url: 'https://cdn.example.invalid/hls/x/1080p/init.mp4', kind: 'file', label: '1080p' },
  ]);
  assert.equal(probed.ok, false);
  assert.match(probed.error, /init segment/);
});

test('the length is read from the manifest a candidate points at, over local HTTP', async () => {
  const bodies = {
    '/vod.m3u8': '#EXTM3U\n#EXTINF:10,\na.jpg\n#EXTINF:5,\nb.jpg\n#EXT-X-ENDLIST\n',
    '/live.m3u8': '#EXTM3U\n#EXTINF:10,\na.jpg\n',
    '/movie.mpd': '<MPD type="static" mediaPresentationDuration="PT1H"></MPD>',
  };
  const server = http.createServer((req, res) => {
    const body = bodies[req.url];
    res.writeHead(body ? 200 : 404, { 'Content-Type': 'text/plain' });
    res.end(body || 'nope');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal(await manifestDurationSec(`${base}/vod.m3u8`, {}, 'hls'), 15);
    assert.equal(await manifestDurationSec(`${base}/live.m3u8`, {}, 'hls'), null);
    assert.equal(await manifestDurationSec(`${base}/movie.mpd`, {}, 'dash'), 3600);
    assert.equal(await manifestDurationSec(`${base}/missing.m3u8`, {}, 'hls'), null, 'unreachable is a null, not a throw');
  } finally {
    server.close();
  }
});


test('preferredCandidate: Full HD first, then the closest below, a higher one only as a last resort', () => {
  const c = (height, extra = {}) => ({ url: `https://cdn/${height}`, height, ok: true, ...extra });
  assert.equal(preferredCandidate([c(2160), c(1080), c(720)]).height, 1080, 'never 4K when 1080p exists');
  assert.equal(preferredCandidate([c(2160), c(720), c(480)]).height, 720, 'no 1080p → the highest below it');
  assert.equal(preferredCandidate([c(2160), c(1440)]).height, 1440, 'only higher → the closest to 1080p');
  assert.equal(preferredCandidate([{ url: 'q', quality: '2160p', ok: true }, { url: 'r', quality: '1080p', ok: true }]).quality, '1080p', 'height read from the quality label');
  assert.equal(preferredCandidate([{ url: 'p', probe: { video: { height: 1080 } }, ok: true }, c(2160)]).url, 'p', 'height read from the probe');
  assert.equal(preferredCandidate([c(1080, { probe: { video: { bitrate: 2000 } } }), c(1080, { url: 'hi', probe: { video: { bitrate: 8000 } } })]).url, 'hi', 'same height → higher bitrate');
  assert.equal(preferredCandidate([{ url: 'auto', ok: true }, c(720)]).height, 720, 'unknown resolution after a known one');
  assert.equal(preferredCandidate([c(2160), c(1080), c(720)], { preferHeight: 720 }).height, 720, 'another target (the resolution the item already had)');
  assert.equal(preferredCandidate([c(2160), c(1080)], { preferHeight: 720 }).height, 1080, 'target missing → the closest above when nothing below');
  assert.equal(preferredCandidate([]), null);
});
