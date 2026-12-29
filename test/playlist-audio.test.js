/**
 * The playlist and the Enigma2 bouquet carry each stream's audio channels:
 * the M3U EXTINF line shows them after the resolution, the bouquet service
 * label and description carry them, and the label helper derives them from
 * the probe's audio tracks.
 *
 * The relay always plays the first audio track, so this is metadata the
 * operator reads — a title with 5.1 audio says so in VLC and on the box.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vu-movie-playlist-audio-'));
process.env.CONFIG_FILE = path.join(directory, 'vumovie.json');
process.env.LOG_LEVEL = 'error';

const config = await import('../src/core/config.js');
config.loadConfig();
config.saveConfig({
  enigma2: { autoPush: false, ftpEnabled: false, serviceType: 4097 },
  playlist: { autoRepairEnabled: false },
});
const store = await import('../src/streams/store.js');
const playlist = await import('../src/playlist/index.js');
const enigma2 = await import('../src/enigma2/index.js');
const { buildM3U } = await import('../src/streams/export.js');

const BASE = 'http://nas:8080';

/** A probe whose audio is the common case: one 5.1 AC-3 track in Dutch. */
const probe51 = {
  container: 'matroska',
  durationSec: 7200,
  video: { codec: 'h264', width: 1920, height: 1080, fps: 25 },
  audio: [{ index: 1, codec: 'ac3', channels: 6, channelLayout: '5.1', bitrate: 384000, language: 'nl', title: null }],
  subtitles: [],
};

test('audioLabelFor derives a human-readable label from the probe audio', () => {
  const label = (probe) => store.audioLabelFor({ upstream: { probe } });

  assert.equal(label(probe51), 'AC-3 5.1 (NL)');
  // A single object (not wrapped in an array) is the same thing.
  assert.equal(label({ audio: { codec: 'aac', channels: 2, language: 'en' } }), 'AAC Stereo (EN)');
  // Channels only, no codec or language known.
  assert.equal(label({ audio: [{ channels: 6 }] }), '5.1');
  // An unmapped channel count falls back to the ffprobe channel layout.
  assert.equal(label({ audio: [{ channels: 4, channelLayout: 'quad' }] }), 'Quad');
  // Unknown codecs are skipped, not shown verbatim.
  assert.equal(label({ audio: [{ codec: 'wavpack', channels: 8 }] }), '7.1');
  // PCM has no short codec name of its own.
  assert.equal(label({ audio: [{ codec: 'pcm_s16le', channels: 6 }] }), 'PCM 5.1');
  // Several tracks are listed, deduplicated.
  assert.equal(
    label({ audio: [
      { codec: 'ac3', channels: 6, language: 'nl' },
      { codec: 'aac', channels: 2, language: 'en' },
      { codec: 'aac', channels: 2, language: 'en' },
    ] }),
    'AC-3 5.1 (NL) + AAC Stereo (EN)',
  );
  // A missing probe, an empty one and a non-object audio value yield nothing.
  assert.equal(store.audioLabelFor({}), '');
  assert.equal(label({}), '');
  assert.equal(label({ audio: [] }), '');
  assert.equal(label({ audio: 'aac' }), '');
  // "und" is ffprobe's undefined tag — it must not leak into the label.
  assert.equal(label({ audio: [{ codec: 'ac3', channels: 6, language: 'und' }] }), 'AC-3 5.1');
});

test('buildM3U renders the audio label after the quality bracket', () => {
  const m3u = buildM3U([
    { title: 'Dune Part Two (2024)', url: 'http://nas:8080/s/a/x.ts', quality: '1080p', audio: 'AC-3 5.1 (NL)' },
    { title: 'Shōgun S01E01', url: 'http://nas:8080/s/b/y.ts' },
    { title: 'Audio only', url: 'http://nas:8080/s/c/z.ts', audio: '5.1' },
  ]);
  assert.ok(m3u.includes('Dune Part Two (2024) [1080p] [AC-3 5.1 (NL)]'), 'quality then audio');
  assert.ok(m3u.includes(',Shōgun S01E01\n'), 'no audio field leaves the title untouched');
  assert.ok(m3u.includes('Audio only [5.1]'), 'audio without quality');
});

test('playlistText puts the audio channels in every M3U entry of a stream', async () => {
  const stream = await store.createStream({
    title: 'Dune Part Two', year: 2024, kind: 'movie',
    candidate: { url: 'https://cdn.example/dune.mkv', kind: 'file', headers: {}, probe: probe51 },
  });
  await playlist.addItems([stream.id]);

  const { text } = await playlist.playlistText(BASE);
  const extinfLines = text.split('\n').filter((line) => line.startsWith('#EXTINF'));
  assert.equal(extinfLines.length, 2, 'a file movie gets a relay entry and a seekable one');
  assert.ok(extinfLines[0].includes(',Dune Part Two (2024) [1920×1080] [AC-3 5.1 (NL)]'),
    'the relay entry carries the resolution and the audio channels');

  // A file movie's seekable entry is the same title with the same metadata.
  assert.ok(text.includes('Dune Part Two (2024) (seekable) [1920×1080] [AC-3 5.1 (NL)]'),
    'the seekable entry carries the audio channels too');

  // A stream whose probe has no audio gets no audio bracket.
  const silent = await store.createStream({
    title: 'Silent Film', year: 1920, kind: 'movie',
    candidate: { url: 'https://cdn.example/silent.mp4', kind: 'file', headers: {}, probe: { video: { codec: 'h264', width: 1280, height: 720 } } },
  });
  await playlist.addItems([silent.id]);
  const withSilent = await playlist.playlistText(BASE);
  assert.ok(withSilent.text.includes(',Silent Film (1920) [1280×720]\n'),
    'no probe audio → no audio bracket, quality unchanged');
});

test('the bouquet entries carry the audio channels in the label and the description', async () => {
  const movie = await store.createStream({
    title: 'Dune Part Two', year: 2024, kind: 'movie',
    candidate: { url: 'https://cdn.example/dune.mkv', kind: 'file', headers: {}, probe: probe51 },
  });
  const episode = await store.createStream({
    title: 'Shōgun S01E02', year: 2024, kind: 'series', season: 1, episode: 2,
    candidate: { url: 'https://cdn.example/shogun.mkv', kind: 'file', headers: {}, probe: probe51 },
  });
  await playlist.addItems([movie.id, episode.id]);

  const built = await playlist.bouquets(BASE);
  // The movie bouquet: the service label and the description both carry it.
  assert.ok(built.movie.text.includes('#DESCRIPTION Dune Part Two (2024) — AC-3 5.1 (NL)'),
    'the movie description names the audio channels');
  assert.ok(built.movie.text.includes(':Dune Part Two (2024) [AC-3 5.1 (NL)]'),
    'the service label carries them as a bracket');

  // The series bouquet: the episode label in the season file carries them.
  const seasonFile = built.series.children[0];
  assert.ok(seasonFile.text.includes(':Shōgun S01E02 [AC-3 5.1 (NL)]'),
    'the episode service label carries the audio channels');
  assert.ok(seasonFile.text.includes('#DESCRIPTION Shōgun S01E02 [AC-3 5.1 (NL)]'),
    'and the episode description (the label) carries them too');
});

test('buildBouquet appends the audio bracket to labels, whatever the entry shape', () => {
  const bouquet = enigma2.buildBouquet({
    name: 'vu-movie',
    entries: [
      { title: 'Dune Part Two', year: 2024, url: 'http://nas:8080/s/a/x.ts', description: 'Dune Part Two (2024)', audio: 'AC-3 5.1 (NL)' },
      { title: 'Shōgun', series: 'Shōgun', season: 1, episode: 1, url: 'http://nas:8080/s/b/e1.ts', audio: 'AAC Stereo (EN)' },
      // A caller that brings its own label still gets the audio appended.
      { title: 'Heat', url: 'http://nas:8080/s/c/h.ts', label: 'Heat (custom)', audio: '5.1' },
    ],
  });
  // Movies go to the main file; the series episode to its season file.
  const serviceNames = bouquet.text.split('\n')
    .filter((line) => line.startsWith('#SERVICE') && !line.includes('FROM BOUQUET'))
    .map((line) => line.slice(line.lastIndexOf(':') + 1));
  assert.deepEqual(serviceNames, [
    'Dune Part Two (2024) [AC-3 5.1 (NL)]',
    'Heat (custom) [5.1]',
  ]);
  // The description the caller supplied is kept verbatim; the audio lives in
  // the label (and the caller's description when it has one).
  assert.ok(bouquet.text.includes('#DESCRIPTION Dune Part Two (2024)'));
  const child = bouquet.children[0];
  assert.ok(child.text.includes(':Shōgun S01E01 [AAC Stereo (EN)]'));
  assert.ok(child.text.includes('#DESCRIPTION Shōgun S01E01 [AAC Stereo (EN)]'));
});

test('the direct bouquet push (API entries) carries the audio channels too', () => {
  const entries = [{
    title: 'Dune Part Two', year: 2024,
    url: 'http://nas:8080/s/a/x.ts.enigma2',
    description: 'Dune Part Two (2024) — 1920×1080 · AC-3 5.1 (NL)',
    audio: 'AC-3 5.1 (NL)',
  }];
  const bouquet = enigma2.buildBouquet({ name: 'vu-movie', entries });
  assert.ok(bouquet.text.includes(':Dune Part Two (2024) [AC-3 5.1 (NL)]'), 'the service label');
  assert.ok(bouquet.text.includes('#DESCRIPTION Dune Part Two (2024) — 1920×1080 · AC-3 5.1 (NL)'), 'the description');
});
