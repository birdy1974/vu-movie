/**
 * Separate-audio HLS masters (the Cinezo-family shape): the picture and the
 * sound are different playlists, the variant referencing its audio group
 * with `AUDIO=`. The whole path is pinned here, source → probe → stored
 * stream → playlist/bouquet label + web-preview decision:
 *
 *   - probing the *variant* media playlist (the old behaviour) reports a
 *     silent movie, so the prober now opens the master and merges the
 *     audio rendition into the probe;
 *   - storing a picked quality must keep the master as the upstream (with
 *     the variant recorded as the chosen rendition), because the variant's
 *     own playlist has no sound to play;
 *   - a sniffed variant candidate standing next to its master in the same
 *     candidate list is repointed at the master instead of going silent.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vu-movie-separate-audio-'));
process.env.CONFIG_FILE = path.join(tempDir, 'vumovie.json');
process.env.LOG_LEVEL = 'error';

const stub = path.join(tempDir, 'ffprobe-stub.sh');
// The master and the video renditions answer video-only (their segments
// carry no audio); the audio rendition answers audio-only AAC — exactly
// what ffprobe sees when it opens each playlist on its own.
fs.writeFileSync(stub, `#!/bin/sh
if [ "$1" = "-version" ]; then
  echo "ffprobe version 5.1.9-0+deb12u1"
  exit 0
fi
for arg do last="$arg"; done
case "$last" in
  *audio/nl*)
    cat <<'JSON'
{"format":{"format_name":"hls","duration":"6000.000000"},"streams":[{"index":0,"codec_type":"audio","codec_name":"aac","channels":2,"tags":{"language":"nl"}}]}
JSON
    ;;
  *720/m3u8*|*720/index*)
    cat <<'JSON'
{"format":{"format_name":"hls","duration":"6000.000000"},"streams":[{"index":0,"codec_type":"video","codec_name":"h264","width":1280,"height":720,"r_frame_rate":"25/1"}]}
JSON
    ;;
  *)
    cat <<'JSON'
{"format":{"format_name":"hls","duration":"6000.000000"},"streams":[{"index":0,"codec_type":"video","codec_name":"h264","width":1920,"height":1080,"r_frame_rate":"25/1"}]}
JSON
    ;;
esac
exit 0
`, { mode: 0o755 });
process.env.FFMPEG_PATH = stub;
process.env.FFPROBE_PATH = stub;

const config = await import('../src/core/config.js');
config.loadConfig();
config.saveConfig({
  enigma2: { autoPush: false, ftpEnabled: false, serviceType: 4097 },
  playlist: { autoRepairEnabled: false },
});
const { probeCandidates } = await import('../src/scrapers/registry.js');
const store = await import('../src/streams/store.js');
const playlist = await import('../src/playlist/index.js');
const { decideWebProfile } = await import('../src/streams/web-preview.js');

const MEDIA = '#EXTM3U\n#EXT-X-VERSION:7\n#EXTINF:6.0,\nseg-1.m4s\n#EXTINF:6.0,\nseg-2.m4s\n#EXT-X-ENDLIST\n';
const master = [
  '#EXTM3U',
  '#EXT-X-VERSION:7',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Dutch",LANGUAGE="nl",DEFAULT=YES,CHANNELS="2",URI="audio/nl.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud"',
  '1080/index.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=2200000,RESOLUTION=1280x720,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud"',
  '720/index.m3u8',
  '',
].join('\n');

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
  res.end(url.endsWith('/master.m3u8') ? master : MEDIA);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
test.after(() => server.close());
const base = `http://127.0.0.1:${server.address().port}`;
const MASTER = `${base}/hls/master.m3u8`;
const V720 = `${base}/hls/720/index.m3u8`;

test('probing a separate-audio master finds its sound (and keeps the master)', async () => {
  const [probed] = await probeCandidates([
    { url: MASTER, kind: 'hls', label: 'source', sourceId: 'cinezo', headers: {} },
  ]);
  assert.equal(probed.ok, true);
  assert.equal(probed.url, MASTER, 'the upstream stays the master that knows the audio rendition');
  assert.equal(probed.probe.audio.length, 1, 'the audio rendition was merged into the probe');
  assert.equal(probed.probe.audio[0].codec, 'aac');
  assert.equal(probed.probe.audio[0].channels, 2);
  assert.equal(probed.probe.audio[0].language, 'nl');
  assert.equal(probed.variants.length, 2);
  assert.equal(probed.variants[0].audios.length, 1);
  assert.equal(probed.variants[0].audios[0].url, `${base}/hls/audio/nl.m3u8`);
  assert.equal(probed.audios.length, 1, 'the renditions ride on the candidate for the UI/store');

  // The stored stream keeps master + chosen rendition, and every label
  // surface (playlist M3U, bouquet) shows the sound.
  const stream = await store.createStream({
    title: 'Separate Audio Film', year: 2024, kind: 'movie',
    candidate: {
      ...probed, url: MASTER, masterUrl: MASTER, variantUrl: V720,
      audios: probed.variants[1].audios, audioRenditions: probed.variants[1].audios,
      quality: '720p', height: 720, width: 1280, variants: null,
    },
  });
  assert.equal(stream.upstream.url, MASTER);
  assert.equal(stream.upstream.variantUrl, V720);
  assert.equal(stream.upstream.audioRenditions.length, 1);
  assert.equal(store.audioLabelFor(stream), 'AAC Stereo (NL)');

  await playlist.addItems([stream.id]);
  const { text } = await playlist.playlistText('http://nas:8080');
  assert.ok(text.includes('[AAC Stereo (NL)]'), 'the playlist entry carries the audio');
  const built = await playlist.bouquets('http://nas:8080');
  assert.ok(built.movie.text.includes('[AAC Stereo (NL)]'), 'the bouquet entry carries the audio');

  // A re-save (subtitle attach, profile change) must not drop the master
  // reference the way a hand-picked {url, headers, probe} candidate did.
  const resaved = await store.createStream({
    ...stream,
    candidate: store.candidateFromStream(stream),
    profile: stream.profile, title: stream.title, year: stream.year, kind: stream.kind,
  });
  assert.equal(resaved.upstream.url, MASTER);
  assert.equal(resaved.upstream.variantUrl, V720);
  assert.equal(store.audioLabelFor(resaved), 'AAC Stereo (NL)');

  // The web preview decides on the real sound, not on the variant-only probe.
  const decision = decideWebProfile({
    probe: { ...stream.upstream.probe, audio: [] },
    audioRenditions: store.audioTracksFor(stream),
    videoCodecs: ['avc1'], audioCodecs: ['mp4a'],
  });
  assert.equal(decision.decisions.audio.tracks, 1);
  assert.equal(decision.decisions.audio.action, 'copy', 'browser plays AAC: remux keeps the sound');
});

test('a sniffed video-only variant next to its master is repointed at the master', async () => {
  const probed = await probeCandidates([
    { url: MASTER, kind: 'hls', label: 'master', sourceId: 'cinezo', headers: {} },
    { url: V720, kind: 'hls', label: '720p', sourceId: 'cinezo', headers: {} },
  ]);
  const variant = probed.find((c) => c.variantUrl === V720);
  assert.ok(variant, 'the variant candidate is still offered');
  assert.equal(variant.url, MASTER, 'but its upstream is the master, not the silent variant playlist');
  assert.ok(variant.probe.audio.length, 'and its probe carries the merged audio');
  assert.equal(variant.audios.length, 1);
});

test('a stored silent variant is reported audioMissing and the audio repair hands it the master', async () => {
  // The field report verbatim: the Playlist check tag
  //   "working 1920×1080 h264 · 34m 56s · no audio found"
  // for a series episode whose source stream has sound. The stored upstream is
  // the bare video variant (picked before separate-audio masters were kept),
  // so the check probe is honestly video-without-audio; the manual check's
  // audio repair is what has to re-resolve it — and for a series episode that
  // re-resolve used to search for "Show S01E05" and match nothing.
  const recovery = await import('../src/streams/recovery.js');
  const { checkStreams } = await import('../src/playlist/check.js');
  const stream = await store.createStream({
    id: 'trinity-s01e05', token: 'stable-token-trinity-s01e05',
    title: 'Trinity S01E05', year: 2025, kind: 'series', sourceId: 'redflix',
    season: 1, episode: 5,
    candidate: {
      url: V720, sourceId: 'redflix', kind: 'hls', headers: {}, quality: '720p', height: 720,
    },
  });

  // The check on its own: picture, no sound, flagged for the UI's tag.
  const { results } = await checkStreams(
    [{ streamId: stream.id, title: stream.title, sourceId: 'redflix', url: V720, headers: {}, kind: 'hls' }],
    { concurrency: 1 },
  );
  assert.equal(results[0].state, 'working');
  assert.equal(results[0].audioMissing, true, 'a bare variant media playlist probes silent');
  assert.equal(results[0].probe.audio.length, 0);

  // The manual check with the audio repair: the source is asked for the SHOW
  // (no catalogue lists "Trinity S01E05"), the episode is resolved, and the
  // master with its audio rendition becomes the upstream.
  const asked = [];
  const outcome = await recovery.ensureStreamReady(stream, {
    reason: 'manual-playlist-check', autoRepair: true, audioRepair: true,
    initialCheck: results[0],
    searchSource: async (source, query) => {
      asked.push(query);
      return [{ title: 'Trinity', year: 2018, kind: 'series', sourceId: 'redflix', url: 'https://redflix.club/play?id=5687&type=tv' }];
    },
    searchAll: async () => ({ results: [] }),
    resolveTarget: async (request) => {
      assert.equal(request.season, 1, 'the episode in the record is the one resolved');
      assert.equal(request.episode, 5);
      return { candidates: [{ url: MASTER, sourceId: 'redflix', kind: 'hls', headers: {} }] };
    },
  });
  assert.deepEqual(asked, ['Trinity'], 'the provider is searched for the show');
  assert.equal(outcome.ok, true);
  assert.equal(outcome.repaired, true, 'the silent episode was repaired');
  assert.equal(outcome.result.audioMissing, false, 'the tag no longer says "no audio found"');
  assert.equal(outcome.stream.upstream.url, MASTER, 'the master (with its audio rendition) is the upstream');
  assert.equal(outcome.stream.token, stream.token, 'the public stream token stays stable');

  // And the repaired upstream re-checks with sound.
  const again = await checkStreams(
    [{ streamId: outcome.stream.id, title: outcome.stream.title, sourceId: 'redflix', url: outcome.stream.upstream.url, headers: {}, kind: 'hls' }],
    { concurrency: 1 },
  );
  assert.equal(again.results[0].state, 'working');
  assert.equal(again.results[0].audioMissing, false);
  assert.ok(again.results[0].probe.audio.length > 0, 'the probe hears the rendition');
});
