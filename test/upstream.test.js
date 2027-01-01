/**
 * Tests for the chunked upstream proxy (src/streams/upstream.js) — the
 * MovieBox-TUI-style fetcher that keeps a complete movie playing when the CDN
 * ends chunked transfers early — plus the relay's restart/resume decisions.
 *
 * The integration part runs a fake CDN that supports HTTP Range but destroys
 * every connection after a few hundred KB (the failure the proxy exists for)
 * and asserts that a client of the proxy still receives every byte.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import express from 'express';
import { EventEmitter } from 'node:events';
import {
  createUpstreamProxy, closeUpstreamProxy, rewriteDashManifest, rewriteHlsPlaylist, parseClientRange,
  shouldProxyUpstream, upstreamProxyMiddleware, proxyStats, listUpstreamProxies,
} from '../src/streams/upstream.js';
import { decideRestart, argsWithResume, releaseUpstreamProxy, fatalFfmpegFailure } from '../src/streams/relay.js';
import { getConfig } from '../src/core/config.js';

/* ------------------------------------------------------------------ *
 * pure helpers
 * ------------------------------------------------------------------ */

test('parseClientRange understands the usual shapes (and unknown totals)', () => {
  assert.deepEqual(parseClientRange('bytes=0-499', 1000), { start: 0, end: 499 });
  assert.deepEqual(parseClientRange('bytes=500-', 1000), { start: 500, end: 999 });
  assert.deepEqual(parseClientRange('bytes=999-999', 1000), { start: 999, end: 999 });
  assert.equal(parseClientRange('bytes=1000-', 1000), null); // past EOF
  assert.equal(parseClientRange('bytes=500-400', 1000), null); // inverted
  assert.equal(parseClientRange('items=1-2', 1000), null);
  assert.equal(parseClientRange(undefined, 1000), null);
  // Unknown total (null): the start is all we can validate.
  assert.deepEqual(parseClientRange('bytes=12345-', null), { start: 12345, end: Infinity });
});

test('decideRestart: restarts on errors and on early clean EOFs, not on the real end', () => {
  const base = { clients: 1, restarts: 0, code: 0, signal: null, outTimeMs: null, durationSec: null, maxRestarts: 3 };
  assert.equal(decideRestart({ ...base, clients: 0 }).restart, false, 'nobody watching');
  assert.equal(decideRestart({ ...base, signal: 'SIGTERM' }).restart, false, 'deliberate stop');
  assert.equal(decideRestart({ ...base, restarts: 3 }).restart, false, 'budget exhausted');
  assert.equal(decideRestart({ ...base, code: 1 }).restart, true, 'transient error exit');
  // The chunked-CDN case: "clean" EOF 2 hours before the movie ends.
  assert.equal(decideRestart({ ...base, code: 0, outTimeMs: 180000, durationSec: 7200 }).restart, true);
  // Genuine end: play head at >= 99 % of the known duration.
  assert.equal(decideRestart({ ...base, code: 0, outTimeMs: 7195000, durationSec: 7200 }).restart, false);
  // Unknown duration + clean EOF → better to try once more than go black.
  assert.equal(decideRestart({ ...base, code: 0 }).restart, true);
});

test('fatalFfmpegFailure: deterministic startup errors stop the restart loop', () => {
  // The field failure: an MP4 mov_text track (codec id 94213) copied into
  // Matroska — the muxer refuses the header, ffmpeg exits before one byte is
  // written, and the old restart loop burned its whole budget on it.
  const movText = [
    '[matroska @ 0x55f23a64b700] Subtitle codec 94213 is not supported.',
    'Could not write header for output file #0 (incorrect codec parameters ?): Function not implemented',
    'Error initializing output stream 0:1 -- ',
  ];
  assert.ok(fatalFfmpegFailure(movText, { bytesOut: 0, code: 1 })?.hint, 'the mov_text/matroska header failure');
  assert.equal(fatalFfmpegFailure(movText, { bytesOut: 8192, code: 1 }), null, 'a pipe session that already streamed bytes restarts (mid-stream drop)');
  assert.equal(fatalFfmpegFailure(['Connection timed out'], { bytesOut: 0, code: 1 }), null, 'an unknown error may be transient');
  assert.equal(fatalFfmpegFailure(movText, { bytesOut: 0, code: 0 }), null, 'a clean exit is never fatal');
  assert.ok(fatalFfmpegFailure(
    ['[AVHWDeviceContext] Failed to initialise VAAPI connection: -1 (unknown libva error).', 'Device creation failed: -5.'],
    { bytesOut: 0, code: 1, kind: 'hls' },
  )?.hint, 'a dead VAAPI device cannot recover by restarting');
  // The audio-only rendition crash: the demuxer opens but the mandatory video
  // map cannot match. Restarting repeats it, and the proof must be dropped so
  // the next play re-checks and auto-repairs onto a video-bearing mirror.
  const mapFailure = fatalFfmpegFailure(
    ["Stream map '0:v:0' matches no streams.", "To ignore this, add a trailing '?' to the map."],
    { bytesOut: 0, code: 1, kind: 'hls' },
  );
  assert.ok(mapFailure?.hint, 'a missing video stream is a deterministic startup failure');
  assert.equal(mapFailure.upstream, true, 'it is an upstream-content failure, not a config failure');
  const configFailure = fatalFfmpegFailure(
    ['Error initializing output stream 0:1 -- '],
    { bytesOut: 0, code: 1 },
  );
  assert.equal(configFailure.upstream, false, 'muxer/config failures do not invalidate the upstream proof');
});

test('argsWithResume splices an input-side -ss in front of the first -i', () => {
  const args = ['-hide_banner', '-reconnect', '1', '-i', 'http://x/in', '-f', 'mpegts', 'pipe:1'];
  assert.deepEqual(argsWithResume(args, 63), ['-hide_banner', '-reconnect', '1', '-ss', '63', '-i', 'http://x/in', '-f', 'mpegts', 'pipe:1']);
  assert.deepEqual(argsWithResume(args, 2), args, 'tiny resumes are skipped');
  assert.deepEqual(argsWithResume(args, NaN), args);
});

test('a deliberate stop closes the upstream proxy only after ffmpeg has exited', async (t) => {
  // The regression this guards: stopSession() used to close the proxy in the
  // same tick as the SIGTERM, aborting the in-flight ranged transfer under
  // ffmpeg. ffmpeg then reconnected to a 404, exited with an I/O error and the
  // log showed a crash for what was a clean idle stop.
  const proxy = await createUpstreamProxy({
    streamId: 'stop-test', url: 'https://cdn.example.com/movie.mp4', headers: {}, kind: 'file',
  });
  t.after(() => closeUpstreamProxy(proxy, 'test done'));

  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  const session = { streamId: 'stop-test', child, upProxy: proxy };

  releaseUpstreamProxy(session, 'idle for 45s');
  assert.equal(proxy.closed, false, 'the proxy stays up while ffmpeg may still be reading it');

  child.exitCode = 0;
  child.signalCode = 'SIGTERM';
  child.emit('close', 0, 'SIGTERM');
  assert.equal(proxy.closed, true, 'the proxy is closed once the child is gone');
  assert.ok(!listUpstreamProxies().some((p) => p.id === proxy.id));
});

test('a child that never exits cannot keep the upstream proxy alive forever', async (t) => {
  const proxy = await createUpstreamProxy({
    streamId: 'stuck-test', url: 'https://cdn.example.com/movie.mp4', headers: {}, kind: 'file',
  });
  t.after(() => closeUpstreamProxy(proxy, 'test done'));
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;

  releaseUpstreamProxy({ streamId: 'stuck-test', child, upProxy: proxy }, 'stuck', { graceMs: 20 });
  await new Promise((resolve) => { setTimeout(resolve, 80); });
  assert.equal(proxy.closed, true, 'the grace timer is the safety net');
});

test('releasing a proxy never clears its grace timer across a mocked-clock boundary', async (t) => {
  // Regression guard. node:test MockTimers.reset() drains its queue but leaves
  // a stale priority-queue position on the old timer objects, and its mocked
  // clearTimeout() trusts that field without checking ownership. The old
  // releaseUpstreamProxy cleared its grace timer from the child 'close' event;
  // when that event landed in the next test under a fresh mock, the stale
  // position removed the NEW mock's unrelated timer (a relay idle timer
  // vanished, so its session was never stopped and receiver-channel-change
  // failed). The child-close path must close the proxy without clearTimeout().
  const proxy = await createUpstreamProxy({
    streamId: 'mock-boundary', url: 'https://cdn.example.com/movie.mp4', headers: {}, kind: 'file',
  });
  t.after(() => closeUpstreamProxy(proxy, 'test done'));
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;

  t.mock.timers.enable({ apis: ['setTimeout'] });
  releaseUpstreamProxy({ streamId: 'mock-boundary', child, upProxy: proxy }, 'idle', { graceMs: 3000 });
  t.mock.timers.reset(); // test boundary: the grace timer object lingers

  // A second mocked context, like the next test in the same process.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  let idleStandIn = 0;
  setTimeout(() => { idleStandIn = 1; }, 5000);

  child.emit('close', 0, 'SIGTERM'); // the old proxy's child finally exits
  assert.equal(proxy.closed, true, 'the child-close path still closes the proxy');

  t.mock.timers.tick(5000);
  assert.equal(idleStandIn, 1, "the new mock's timer survives the old proxy cleanup");
});

test('shouldProxyUpstream picks files, DASH and HLS, and honours both switches', () => {
  const on = { transcode: { upstreamProxy: true, upstreamProxyHls: true } };
  const off = { transcode: { upstreamProxy: false } };
  const hlsOff = { transcode: { upstreamProxy: true, upstreamProxyHls: false } };
  assert.equal(shouldProxyUpstream({ url: 'https://cdn/movie.mp4', kind: 'file' }, on), true);
  assert.equal(shouldProxyUpstream({ url: 'https://cdn/dash/index.mpd', kind: 'dash' }, on), true);
  // HLS now goes through the proxy too: a DASH→HLS bridge in front of a
  // cutting CDN otherwise leaves ffmpeg reconnecting at the same offset.
  assert.equal(shouldProxyUpstream({ url: 'https://cdn/hls/master.m3u8', kind: 'hls' }, on), true);
  // The bridge shape from the field (the real m3u8 is nested in ?url=) is
  // recognised even when the stored record carries no explicit kind.
  const bridge = 'https://dash-hls-bridge.example/?url='
    + encodeURIComponent('https://sacdn.example/dash/123/v3.m3u8?Policy=abc') + '&Policy=abc';
  assert.equal(shouldProxyUpstream({ url: bridge }, on), true);
  assert.equal(shouldProxyUpstream({ url: 'https://cdn/hls/master.m3u8', kind: 'hls' }, hlsOff), false);
  assert.equal(shouldProxyUpstream({ url: 'https://cdn/movie.mp4', kind: 'file' }, off), false);
  assert.equal(shouldProxyUpstream({ url: 'not-a-url' }, on), false);
});

/* ------------------------------------------------------------------ *
 * MPD rewriting
 * ------------------------------------------------------------------ */

const MPD_RELATIVE = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT2H">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <Representation id="0" bandwidth="2000000">
        <SegmentTemplate initialization="init-stream$RepresentationID$.m4s"
                         media="chunk-stream$RepresentationID$-$Number%05d$.m4s" startNumber="1"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

test('rewriteDashManifest reroutes relative templates and keeps the $Tokens$', () => {
  const registered = [];
  const out = rewriteDashManifest(MPD_RELATIVE, {
    mpdUrl: 'https://cdn.example/dash/movie/index.mpd?sig=abc',
    localPrefix: 'http://127.0.0.1:8080/up/secret1',
    register: (entry) => { registered.push(entry); return `r${registered.length}`; },
  });
  assert.match(out, /initialization="http:\/\/127\.0\.0\.1:8080\/up\/secret1\/dash\/t\/r1\/init-stream\$RepresentationID\$\.m4s"/);
  assert.match(out, /media="http:\/\/127\.0\.0\.1:8080\/up\/secret1\/dash\/t\/r2\/chunk-stream\$RepresentationID\$-\$Number%05d\$\.m4s"/);
  assert.equal(registered.length, 2);
  assert.equal(registered[0].type, 'template');
  assert.equal(registered[0].dir, 'https://cdn.example/dash/movie/?sig=abc', 'template keeps the MPD query for signed CDNs');
  // The proxy resolves template r2 + an expanded filename back to the CDN URL.
  // (resolveRef is internal; the integration test below exercises it end-to-end.)
});

test('rewriteDashManifest handles absolute media URLs, BaseURL stacks and single quotes', () => {
  const mpd = `<MPD><BaseURL>https://cdn.example/prefix/</BaseURL>
  <Period><AdaptationSet>
    <SegmentTemplate media='seg-$Number$.m4s'/>
    <Representation><BaseURL>https://other.example/alt/</BaseURL></Representation>
  </AdaptationSet></Period></MPD>`;
  const registered = [];
  const out = rewriteDashManifest(mpd, {
    mpdUrl: 'https://cdn.example/index.mpd',
    localPrefix: 'http://127.0.0.1:8080/up/s2',
    register: (entry) => { registered.push(entry); return `r${registered.length}`; },
  });
  // First BaseURL becomes a local prefix; the template that follows it is
  // registered against that base (the rewriter normalises attribute quotes to
  // double quotes, which is equally valid XML). The second BaseURL becomes a
  // second local prefix for whatever would follow it.
  assert.match(out, /<BaseURL>http:\/\/127\.0\.0\.1:8080\/up\/s2\/dash\/b\/r1\/<\/BaseURL>/);
  assert.match(out, /media="http:\/\/127\.0\.0\.1:8080\/up\/s2\/dash\/t\/r2\/seg-\$Number\$\.m4s"/);
  assert.equal(registered[0].type, 'base');
  assert.equal(registered[0].url, 'https://cdn.example/prefix/');
  assert.equal(registered[1].type, 'template');
  assert.equal(registered[1].dir, 'https://cdn.example/prefix/', 'the template belongs to the base in scope at its position');
  assert.equal(registered[2].type, 'base');
  assert.equal(registered[2].url, 'https://other.example/alt/');

  const registered2 = [];
  const absolute = rewriteDashManifest('<SegmentTemplate media="https://seg.example/a/b-00001.m4s" initialization="https://seg.example/a/init.mp4"/>', {
    mpdUrl: 'https://cdn.example/x.mpd',
    localPrefix: 'http://127.0.0.1:8080/up/s3',
    register: (entry) => { registered2.push(entry); return `r${registered2.length}`; },
  });
  assert.match(absolute, /media="http:\/\/127\.0\.0\.1:8080\/up\/s3\/dash\/u\/r1"/);
  assert.match(absolute, /initialization="http:\/\/127\.0\.0\.1:8080\/up\/s3\/dash\/u\/r2"/);
  assert.equal(registered2[0].url, 'https://seg.example/a/b-00001.m4s');
  assert.equal(registered2[1].url, 'https://seg.example/a/init.mp4');
});

/* ------------------------------------------------------------------ *
 * HLS playlist rewriting
 * ------------------------------------------------------------------ */

/** Collect register() calls like the DASH tests do. */
function hlsRegister() {
  const entries = [];
  const register = (entry) => {
    const existing = entries.findIndex((e) => e.type === entry.type && e.url === entry.url);
    if (existing >= 0) return `r${existing + 1}`;
    entries.push(entry);
    return `r${entries.length}`;
  };
  return { entries, register };
}

test('rewriteHlsPlaylist reroutes EXT-X-MAP, keys and every segment URI', () => {
  const playlist = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-TARGETDURATION:10',
    '#EXT-X-MAP:URI="https://cdn.example/dash/m/init-stream3.m4s?Policy=sig"',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example/dash/m/key.bin?Policy=sig"',
    '#EXTINF:9.96,',
    'https://cdn.example/dash/m/chunk-stream3-00001.m4s?Policy=sig',
    '#EXTINF:9.96,',
    'https://cdn.example/dash/m/chunk-stream3-00002.m4s?Policy=sig',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const { entries, register } = hlsRegister();
  const out = rewriteHlsPlaylist(playlist, {
    playlistUrl: 'https://cdn.example/dash/m/v3.m3u8?Policy=sig',
    localPrefix: 'http://127.0.0.1:8080/up/secret1',
    register,
  });
  const lines = out.split('\n');
  const bareLines = lines.filter((l) => l && !l.startsWith('#')).join('\n');
  assert.ok(!/cdn\.example/.test(bareLines), 'no CDN host left on a bare URI line');
  assert.match(lines[3], /^#EXT-X-MAP:URI="http:\/\/127\.0\.0\.1:8080\/up\/secret1\/hls\/u\/r\d+"$/);
  assert.match(lines[4], /^#EXT-X-KEY:METHOD=AES-128,URI="http:\/\/127\.0\.0\.1:8080\/up\/secret1\/hls\/u\/r\d+"$/);
  assert.match(lines[6], /^http:\/\/127\.0\.0\.1:8080\/up\/secret1\/hls\/u\/r\d+$/);
  // The non-URI attributes on the key tag survive untouched.
  assert.match(lines[4], /METHOD=AES-128/);
  // Every registered reference is an absolute CDN URL.
  assert.ok(entries.every((e) => e.type === 'url' && /^https:\/\//.test(e.url)));
  assert.equal(entries.length, 4, 'init, key and two segments');
});

test('rewriteHlsPlaylist handles master playlists, relative URIs and query inheritance', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a1",NAME="nl",URI="audio/main.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080',
    'video/1080/main.m3u8',
    '#EXT-X-I-FRAME-STREAM-INF:URI="iframe/main.m3u8"',
  ].join('\n');
  const { entries, register } = hlsRegister();
  const out = rewriteHlsPlaylist(master, {
    // A signed playlist: relative references must keep this Policy query.
    playlistUrl: 'https://cdn.example/dash/m/v3.m3u8?Policy=sig123',
    localPrefix: 'http://127.0.0.1:8080/up/s2',
    register,
  });
  const registeredUrls = entries.map((e) => e.url);
  assert.ok(registeredUrls.includes('https://cdn.example/dash/m/audio/main.m3u8?Policy=sig123'), 'relative EXT-X-MEDIA URI inherits the playlist query');
  assert.ok(registeredUrls.includes('https://cdn.example/dash/m/video/1080/main.m3u8?Policy=sig123'), 'relative variant line inherits the playlist query');
  assert.ok(registeredUrls.includes('https://cdn.example/dash/m/iframe/main.m3u8?Policy=sig123'));
  assert.ok(!out.includes('cdn.example'), 'every URI was rerouted');
});

test('rewriteHlsPlaylist neutralises XML-escaped ampersands emitted by a DASH→HLS bridge', () => {
  // The field failure: the worker wrote &amp; into the m3u8, so ffmpeg asked
  // the CDN for amp;Signature and never got a valid signed segment.
  const playlist = [
    '#EXTM3U',
    '#EXT-X-MAP:URI="https://cdn.example/dash/m/init.m4s?Policy=eyJ&amp;Signature=abc&amp;Key-Pair-Id=K1"',
    '#EXTINF:9.9,',
    'https://cdn.example/dash/m/chunk-1.m4s?Policy=eyJ&amp;Signature=abc&amp;Key-Pair-Id=K1',
  ].join('\n');
  const { entries } = hlsRegister();
  rewriteHlsPlaylist(playlist, {
    playlistUrl: 'https://bridge.example/?url=https%3A%2F%2Fcdn.example%2Fv3.m3u8',
    localPrefix: 'http://127.0.0.1:8080/up/s3',
    register: (e) => `r${entries.push(e)}`,
  });
  for (const entry of entries) {
    assert.ok(entry.url.includes('&Signature=abc'), `raw & restored in ${entry.url}`);
    assert.ok(!entry.url.includes('&amp;'), `no XML entity left in ${entry.url}`);
  }
});

test('rewriteHlsPlaylist dedupes repeated segment URLs and leaves other tags alone', () => {
  const playlist = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:10',
    '#EXTINF:9.9,',
    'https://cdn.example/seg-1.m4s',
    '#EXTINF:9.9,',
    'https://cdn.example/seg-1.m4s',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:9.9,',
    'https://cdn.example/seg-2.m4s',
    '#EXT-X-ENDLIST',
  ].join('\r\n'); // CRLF must be accepted
  const seen = new Map();
  const register = (entry) => {
    if (seen.has(entry.url)) return seen.get(entry.url);
    const id = `r${seen.size + 1}`;
    seen.set(entry.url, id);
    return id;
  };
  const out = rewriteHlsPlaylist(playlist, {
    playlistUrl: 'https://cdn.example/v3.m3u8',
    localPrefix: 'http://127.0.0.1:8080/up/s4',
    register,
  });
  const lines = out.split('\n');
  assert.equal(lines[3], lines[5], 'the repeated segment keeps one local id');
  assert.equal(lines[6], '#EXT-X-DISCONTINUITY', 'plain tags pass through');
  assert.equal(seen.size, 2);
});

/* ------------------------------------------------------------------ *
 * integration: a CDN that cuts every connection early
 * ------------------------------------------------------------------ */

/** Deterministic pseudo-random bytes (so failures are reproducible). */
function pseudoBytes(n, seed = 42) {
  const buf = Buffer.alloc(n);
  let x = seed >>> 0;
  for (let i = 0; i < n; i += 1) {
    x = (x * 1664525 + 1013904223) >>> 0;
    buf[i] = x & 0xff;
  }
  return buf;
}

/**
 * A CDN that honours Range but destroys the socket after `cutAfterBytes`
 * bytes of every response — the exact "chunked transfer ends early" failure.
 * `files` maps pathname → { buf: Buffer, type: string }.
 */
function startTruncatingCdn(files, { cutAfterBytes = Infinity, supportRange = true, countResponseSizes = false } = {}) {
  const stats = { requests: 0, bytes: 0 };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://cdn.local');
    const file = files.get(u.pathname);
    stats.requests += 1;
    if (!file) { res.writeHead(404, { 'Content-Length': 0 }); return res.end(); }
    const { buf, type = 'application/octet-stream' } = file;
    let start = 0;
    let end = buf.length - 1;
    const range = supportRange ? req.headers.range : null;
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      if (!m) { res.writeHead(416, { 'Content-Range': `bytes */${buf.length}` }); return res.end(); }
      start = Number(m[1]);
      if (m[2]) end = Math.min(Number(m[2]), buf.length - 1);
      if (start >= buf.length) { res.writeHead(416, { 'Content-Range': `bytes */${buf.length}` }); return res.end(); }
      res.writeHead(206, {
        'Content-Type': type,
        'Content-Range': `bytes ${start}-${end}/${buf.length}`,
        'Content-Length': String(end - start + 1),
      });
    } else {
      res.writeHead(200, {
        'Content-Type': type,
        ...(countResponseSizes ? { 'Content-Length': String(buf.length) } : {}),
      });
    }
    let pos = start;
    let sent = 0;
    // `cutAfterBytes` may be a number or a function of the request number.
    const cut = typeof cutAfterBytes === 'function' ? cutAfterBytes(stats.requests) : cutAfterBytes;
    const tick = () => {
      if (req.socket.destroyed) return;
      if (sent >= cut) return req.socket.destroy(); // the CDN "ends the chunked transfer"
      if (pos > end) return res.end();
      const slice = buf.subarray(pos, Math.min(pos + 16384, end + 1));
      pos += slice.length;
      sent += slice.length;
      stats.bytes += slice.length;
      res.write(slice, () => setTimeout(tick, 1));
    };
    tick();
    return undefined;
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, stats, port: server.address().port }));
  });
}

/** The vu-movie side: express app with the /up/ middleware on an ephemeral port. */
function startProxyApp() {
  const app = express();
  app.use(upstreamProxyMiddleware);
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
  });
}

function get(url, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

/** Like get(), but the reader waits before it starts reading — a player that is slow to start. */
function getDelayed(url, { startDelayMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks = [];
      res.pause();
      setTimeout(() => res.resume(), startDelayMs);
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

test('file source: the complete file arrives even though the CDN cuts every 300 KB', { timeout: 60000 }, async () => {
  const source = pseudoBytes(3 * 1024 * 1024);
  const cdn = await startTruncatingCdn(new Map([['/movie.mp4', { buf: source, type: 'video/mp4' }]]), { cutAfterBytes: 300 * 1024 });
  const proxy = await startProxyApp();
  const cfg = getConfig();
  cfg.transcode.upstreamChunkBytes = 1024 * 1024;
  cfg.transcode.upstreamRequestTimeoutMs = 10000;
  cfg.transcode.upstreamCacheMb = 8;

  const session = await createUpstreamProxy({
    streamId: 'test-file',
    url: `http://127.0.0.1:${cdn.port}/movie.mp4`,
    headers: { Cookie: 'Edge-Cache-Cookie=urlprefix=x', Referer: 'https://moviebox.example/' },
    kind: 'file',
    baseOverride: proxy.base,
  });

  try {
    // The header the CDN demands must arrive on every ranged request.
    let missingHeaders = 0;
    const origListeners = cdn.server.listeners('request');
    cdn.server.removeAllListeners('request');
    cdn.server.on('request', (req, res) => {
      if (!req.headers.cookie || !req.headers.referer) missingHeaders += 1;
      origListeners[0](req, res);
    });

    const res = await get(session.inputUrl);
    assert.equal(res.status, 200);
    assert.equal(res.body.length, source.length, 'every byte of the movie arrived');
    assert.ok(res.body.equals(source), 'bytes are identical to the source');
    assert.equal(res.headers['accept-ranges'], 'bytes');
    assert.ok(cdn.stats.requests >= 10, `expected many small ranged requests, saw ${cdn.stats.requests}`);
    assert.equal(missingHeaders, 0, 'the signed headers were replayed on every request');
    assert.ok(session.stats.truncations >= 5, `expected the proxy to notice the cuts (${session.stats.truncations})`);

    // A second client reading a middle range is served from cache / re-fetch.
    const mid = await get(session.inputUrl, { headers: { Range: 'bytes=1048576-2097151' } });
    assert.equal(mid.status, 206);
    assert.equal(mid.headers['content-range'], `bytes 1048576-2097151/${source.length}`);
    assert.ok(mid.body.equals(source.subarray(1048576, 2097152)));
    const stats = proxyStats(session);
    assert.equal(stats.mode, 'file');
    assert.equal(stats.total, source.length);
  } finally {
    closeUpstreamProxy(session, 'test done');
    cdn.server.close();
    proxy.server.close();
  }
});

test('file source: a range-less CDN (plain 200) still plays to the end', { timeout: 60000 }, async () => {
  const source = pseudoBytes(700 * 1024, 7);
  const cdn = await startTruncatingCdn(new Map([['/plain.mp4', { buf: source, type: 'video/mp4' }]]), { supportRange: false, countResponseSizes: true });
  const proxy = await startProxyApp();
  const cfg = getConfig();
  cfg.transcode.upstreamChunkBytes = 256 * 1024;

  const session = await createUpstreamProxy({
    streamId: 'test-plain',
    url: `http://127.0.0.1:${cdn.port}/plain.mp4`,
    headers: {},
    kind: 'file',
    baseOverride: proxy.base,
  });
  try {
    const res = await get(session.inputUrl);
    assert.equal(res.status, 200);
    assert.equal(res.body.length, source.length);
    assert.ok(res.body.equals(source));
  } finally {
    closeUpstreamProxy(session, 'test done');
    cdn.server.close();
    proxy.server.close();
  }
});

test('file source: a range-less CDN that streams chunked (no Content-Length) still plays to the end', { timeout: 60000 }, async () => {
  // Many CDNs ignore Range AND send no Content-Length (chunked 200). The
  // background capture used to keep only a fraction of the bytes and then
  // report a clean EOF, so ffmpeg reconnected at the same offset forever.
  const source = pseudoBytes(900 * 1024, 11);
  const cdn = await startTruncatingCdn(new Map([['/chunked.mp4', { buf: source, type: 'video/mp4' }]]), { supportRange: false, countResponseSizes: false });
  const proxy = await startProxyApp();
  const cfg = getConfig();
  cfg.transcode.upstreamChunkBytes = 256 * 1024;

  const session = await createUpstreamProxy({
    streamId: 'test-chunked',
    url: `http://127.0.0.1:${cdn.port}/chunked.mp4`,
    headers: {},
    kind: 'file',
    baseOverride: proxy.base,
  });
  try {
    const res = await get(session.inputUrl);
    assert.equal(res.status, 200);
    assert.equal(res.body.length, source.length, 'every byte arrives, not just the first few hundred KB');
    assert.ok(res.body.equals(source), 'bytes are identical to the source');
  } finally {
    closeUpstreamProxy(session, 'test done');
    cdn.server.close();
    proxy.server.close();
  }
});

test('file source: a range-less chunked CDN that cuts every connection still delivers every byte', { timeout: 60000 }, async () => {
  // Each plain GET is cut after a growing amount (300 KB, 600 KB, …). The
  // capture must reopen the GET and read past the bytes it already holds —
  // storing that head a second time would shift the rest of the movie.
  const source = pseudoBytes(1100 * 1024, 13);
  const cdn = await startTruncatingCdn(new Map([['/cut.mp4', { buf: source, type: 'video/mp4' }]]), {
    supportRange: false,
    countResponseSizes: false,
    cutAfterBytes: (n) => n * 300 * 1024,
  });
  const proxy = await startProxyApp();
  const cfg = getConfig();
  cfg.transcode.upstreamChunkBytes = 256 * 1024;

  const session = await createUpstreamProxy({
    streamId: 'test-cut-chunked',
    url: `http://127.0.0.1:${cdn.port}/cut.mp4`,
    headers: {},
    kind: 'file',
    baseOverride: proxy.base,
  });
  try {
    const res = await get(session.inputUrl);
    assert.equal(res.status, 200);
    assert.equal(res.body.length, source.length, 'every byte arrives across the reopened GETs');
    assert.ok(res.body.equals(source), 'no byte was stored twice or out of place');
    assert.ok(cdn.stats.requests >= 3, `expected several reopened GETs, saw ${cdn.stats.requests}`);
    assert.ok(proxyStats(session).retries >= 2, 'the capture noticed each cut');
  } finally {
    closeUpstreamProxy(session, 'test done');
    cdn.server.close();
    proxy.server.close();
  }
});

test('file source: a range-less CDN is read only as far as the probe needs, not to the end first', { timeout: 60000 }, async () => {
  // The probe used to pull the whole object into memory before playback could
  // start, and the background capture then downloaded it a second time.
  const source = pseudoBytes(3 * 1024 * 1024, 17);
  const cdn = await startTruncatingCdn(new Map([['/big.mp4', { buf: source, type: 'video/mp4' }]]), {
    supportRange: false,
    countResponseSizes: false,
  });
  const proxy = await startProxyApp();
  const cfg = getConfig();
  cfg.transcode.upstreamChunkBytes = 256 * 1024;

  const session = await createUpstreamProxy({
    streamId: 'test-big-chunked',
    url: `http://127.0.0.1:${cdn.port}/big.mp4`,
    headers: {},
    kind: 'file',
    baseOverride: proxy.base,
  });
  try {
    const res = await get(session.inputUrl);
    assert.equal(res.status, 200);
    assert.ok(res.body.equals(source), 'bytes are identical to the source');
    // Count what the CDN actually sent: one pass over the object plus the
    // 256 KB probe — not two full passes (a 2.0× download before the fix).
    assert.ok(cdn.stats.bytes < 1.5 * source.length, `the CDN sent ${(cdn.stats.bytes / source.length).toFixed(2)}× the object, expected ~1.1×`);
  } finally {
    closeUpstreamProxy(session, 'test done');
    cdn.server.close();
    proxy.server.close();
  }
});

test('file source: a range-less CDN bigger than the RAM cache still plays to the end', { timeout: 60000 }, async () => {
  // The capture runs ahead of a player that reads slowly (ffmpeg -re). With
  // only a RAM cache, the bytes the player has not read yet are the oldest and
  // are evicted first, so a movie larger than the cache stalled. The capture is
  // kept in a temp file instead.
  const source = pseudoBytes(24 * 1024 * 1024, 19);
  const cdn = await startTruncatingCdn(new Map([['/huge.mp4', { buf: source, type: 'video/mp4' }]]), {
    supportRange: false,
    countResponseSizes: false,
  });
  const proxy = await startProxyApp();
  const cfg = getConfig();
  cfg.transcode.upstreamChunkBytes = 256 * 1024;
  cfg.transcode.upstreamCacheMb = 8;

  const session = await createUpstreamProxy({
    streamId: 'test-huge-chunked',
    url: `http://127.0.0.1:${cdn.port}/huge.mp4`,
    headers: {},
    kind: 'file',
    baseOverride: proxy.base,
  });
  try {
    const res = await getDelayed(session.inputUrl, { startDelayMs: 2000 });
    assert.equal(res.status, 200);
    assert.equal(res.body.length, source.length, 'the whole object arrives, not just what fit in the cache');
    assert.ok(res.body.equals(source));
  } finally {
    closeUpstreamProxy(session, 'test done');
    cdn.server.close();
    proxy.server.close();
  }
});

test('file source: a range-less capture can be read back from any offset, and is removed with the session', { timeout: 60000 }, async () => {
  // A moov atom at the end of an MP4 makes the player seek back to the start
  // and into the middle once the download has finished.
  const source = pseudoBytes(12 * 1024 * 1024, 23);
  const cdn = await startTruncatingCdn(new Map([['/seek.mp4', { buf: source, type: 'video/mp4' }]]), {
    supportRange: false,
    countResponseSizes: false,
  });
  const proxy = await startProxyApp();
  const cfg = getConfig();
  cfg.transcode.upstreamChunkBytes = 256 * 1024;
  cfg.transcode.upstreamCacheMb = 8;

  const session = await createUpstreamProxy({
    streamId: 'test-seek-chunked',
    url: `http://127.0.0.1:${cdn.port}/seek.mp4`,
    headers: {},
    kind: 'file',
    baseOverride: proxy.base,
  });
  try {
    const whole = await get(session.inputUrl);
    assert.ok(whole.body.equals(source), 'sequential read is byte-exact');
    const file = session.linear?.file;
    assert.ok(file, 'the capture is written to a temp file');
    assert.ok(fs.existsSync(file));

    for (const [start, end] of [[0, 1023], [600_000, 601_023], [source.length - 4096, source.length - 1]]) {
      const ranged = await get(session.inputUrl, { headers: { Range: `bytes=${start}-${end}` } });
      assert.equal(ranged.status, 206);
      assert.ok(ranged.body.equals(source.subarray(start, end + 1)), `bytes ${start}-${end} read back exactly`);
    }

    closeUpstreamProxy(session, 'test done');
    assert.equal(fs.existsSync(file), false, 'the temp file is removed with the session');
  } finally {
    closeUpstreamProxy(session, 'test done');
    cdn.server.close();
    proxy.server.close();
  }
});

test('file source: a Range request that arrives while a range-less capture is still running gets the real size', { timeout: 60000 }, async () => {
  // ffmpeg asks for the end of an MP4 (the moov atom) right after it starts.
  // The size is only known once the capture has finished, so the request must
  // be held until then — answering it from byte 0 makes ffmpeg give up.
  const source = pseudoBytes(12 * 1024 * 1024, 29);
  const cdn = await startTruncatingCdn(new Map([['/tail.mp4', { buf: source, type: 'video/mp4' }]]), {
    supportRange: false,
    countResponseSizes: false,
  });
  const proxy = await startProxyApp();
  const cfg = getConfig();
  cfg.transcode.upstreamChunkBytes = 256 * 1024;

  const session = await createUpstreamProxy({
    streamId: 'test-tail-chunked',
    url: `http://127.0.0.1:${cdn.port}/tail.mp4`,
    headers: {},
    kind: 'file',
    baseOverride: proxy.base,
  });
  try {
    const whole = get(session.inputUrl);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(session.meta.total, null, 'the capture is still running');
    const start = source.length - 65536;
    const tail = await get(session.inputUrl, { headers: { Range: `bytes=${start}-` } });
    assert.equal(tail.status, 206, 'a Range request is answered as a Range, not from byte 0');
    assert.equal(tail.headers['content-range'], `bytes ${start}-${source.length - 1}/${source.length}`);
    assert.ok(tail.body.equals(source.subarray(start)), 'the tail is byte-exact');
    assert.ok((await whole).body.equals(source));
  } finally {
    closeUpstreamProxy(session, 'test done');
    cdn.server.close();
    proxy.server.close();
  }
});

const TEST_MPD = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT1H30M">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <Representation id="0" bandwidth="2000000" width="1920" height="1080">
        <SegmentTemplate initialization="init-stream$RepresentationID$.m4s" media="chunk-stream$RepresentationID$-$Number%05d$.m4s" startNumber="1" duration="4000" timescale="1000"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

test('dash source: the rewritten MPD plus chunked segment fetches deliver every byte', { timeout: 60000 }, async () => {
  const init = pseudoBytes(120 * 1024, 1);
  const seg1 = pseudoBytes(400 * 1024, 2);
  const seg2 = pseudoBytes(400 * 1024, 3);
  const files = new Map([
    ['/dash/movie/index.mpd', { buf: Buffer.from(TEST_MPD), type: 'application/dash+xml' }],
    ['/dash/movie/init-stream0.m4s', { buf: init, type: 'video/mp4' }],
    ['/dash/movie/chunk-stream0-00001.m4s', { buf: seg1, type: 'video/mp4' }],
    ['/dash/movie/chunk-stream0-00002.m4s', { buf: seg2, type: 'video/mp4' }],
  ]);
  // Cut every connection at 64 KB — smaller than one 95 KB sub-request would
  // fetch, so the segment assembly must resume repeatedly.
  const cdn = await startTruncatingCdn(files, { cutAfterBytes: 64 * 1024 });
  const proxy = await startProxyApp();
  const cfg = getConfig();
  cfg.transcode.upstreamSegmentChunkBytes = 95 * 1024;
  cfg.transcode.upstreamParallel = 4;
  cfg.transcode.upstreamCacheMb = 8;

  const session = await createUpstreamProxy({
    streamId: 'test-dash',
    url: `http://127.0.0.1:${cdn.port}/dash/movie/index.mpd`,
    headers: { Cookie: 'CloudFront-Policy=abc; CloudFront-Signature=def' },
    kind: 'dash',
    baseOverride: proxy.base,
  });

  try {
    const mpdRes = await get(session.inputUrl);
    assert.equal(mpdRes.status, 200);
    assert.match(mpdRes.headers['content-type'], /dash\+xml/);
    const rewritten = mpdRes.body.toString('utf8');
    assert.ok(!/https?:\/\/127\.0\.0\.1:\d+\/dash\/movie/.test(rewritten), 'no CDN URLs remain in the manifest');

    const initMatch = /initialization="([^"]+)"/.exec(rewritten);
    const mediaMatch = /media="([^"]+)"/.exec(rewritten);
    assert.ok(initMatch && mediaMatch, 'both template attributes were rewritten');
    assert.match(initMatch[1], /\/up\/[0-9a-f]+\/dash\/t\/r\d+\/init-stream\$RepresentationID\$\.m4s$/);

    // Expand the tokens the way ffmpeg would and fetch through the proxy.
    const dir = mediaMatch[1].slice(0, mediaMatch[1].lastIndexOf('/') + 1);
    const initUrl = initMatch[1].replace('$RepresentationID$', '0');
    const segUrl = (n) => `${dir}chunk-stream0-${String(n).padStart(5, '0')}.m4s`;

    const initRes = await get(initUrl);
    assert.equal(initRes.status, 200);
    assert.ok(initRes.body.equals(init), 'init segment reassembled byte-exactly');

    const r1 = await get(segUrl(1));
    const r2 = await get(segUrl(2));
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.ok(r1.body.equals(seg1), 'segment 1 reassembled byte-exactly');
    assert.ok(r2.body.equals(seg2), 'segment 2 reassembled byte-exactly');

    // The segment cache serves a Range request out of the assembled bytes.
    const ranged = await get(segUrl(1), { headers: { Range: 'bytes=100-199' } });
    assert.equal(ranged.status, 206);
    assert.ok(ranged.body.equals(seg1.subarray(100, 200)));
    assert.equal(ranged.headers['content-range'], `bytes 100-199/${seg1.length}`);

    assert.ok(cdn.stats.requests >= 10, `expected many small ranged requests, saw ${cdn.stats.requests}`);
    const stats = proxyStats(session);
    assert.equal(stats.mode, 'dash');
    assert.ok(stats.truncations >= 3);
  } finally {
    closeUpstreamProxy(session, 'test done');
    cdn.server.close();
    proxy.server.close();
  }
});

test('dash source: a range-less CDN (plain chunked 200s) still delivers whole segments', { timeout: 60000 }, async () => {
  const init = pseudoBytes(120 * 1024, 1);
  const seg1 = pseudoBytes(400 * 1024, 2);
  const files = new Map([
    ['/dash/movie/index.mpd', { buf: Buffer.from(TEST_MPD), type: 'application/dash+xml' }],
    ['/dash/movie/init-stream0.m4s', { buf: init, type: 'video/mp4' }],
    ['/dash/movie/chunk-stream0-00001.m4s', { buf: seg1, type: 'video/mp4' }],
  ]);
  const cdn = await startTruncatingCdn(files, { supportRange: false, countResponseSizes: false });
  const proxy = await startProxyApp();
  const cfg = getConfig();
  cfg.transcode.upstreamSegmentChunkBytes = 95 * 1024;

  const session = await createUpstreamProxy({
    streamId: 'test-dash-plain',
    url: `http://127.0.0.1:${cdn.port}/dash/movie/index.mpd`,
    headers: {},
    kind: 'dash',
    baseOverride: proxy.base,
  });
  try {
    const mpdRes = await get(session.inputUrl);
    assert.equal(mpdRes.status, 200);
    const rewritten = mpdRes.body.toString('utf8');
    const initMatch = /initialization="([^"]+)"/.exec(rewritten);
    const mediaMatch = /media="([^"]+)"/.exec(rewritten);
    assert.ok(initMatch && mediaMatch, 'both template attributes were rewritten');

    const initRes = await get(initMatch[1].replace('$RepresentationID$', '0'));
    assert.equal(initRes.status, 200);
    assert.ok(initRes.body.equals(init), 'init segment arrives whole from a range-less CDN');

    const dir = mediaMatch[1].slice(0, mediaMatch[1].lastIndexOf('/') + 1);
    const segRes = await get(`${dir}chunk-stream0-00001.m4s`);
    assert.equal(segRes.status, 200);
    assert.ok(segRes.body.equals(seg1), 'segment arrives whole from a range-less CDN');
  } finally {
    closeUpstreamProxy(session, 'test done');
    cdn.server.close();
    proxy.server.close();
  }
});

test('unknown proxy secrets and wrong routes are refused', async () => {
  const proxy = await startProxyApp();
  try {
    const res = await get(`${proxy.base}/up/deadbeef/f`);
    assert.equal(res.status, 404);
  } finally {
    proxy.server.close();
  }
});

/* ------------------------------------------------------------------ *
 * HLS integration — the field failure: ffmpeg reconnects at the same
 * byte offset forever because every CDN transfer is cut early.
 * ------------------------------------------------------------------ */

const HLS_MIME = 'application/vnd.apple.mpegurl';

function hlsFiles(cdnPort, { init, seg1, seg2 }) {
  const root = `http://127.0.0.1:${cdnPort}/hls/movie`;
  const master = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080',
    `${root}/media.m3u8`,
    '',
  ].join('\n');
  const media = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-TARGETDURATION:10',
    `#EXT-X-MAP:URI="${root}/init.m4s"`,
    '#EXTINF:9.96,',
    `${root}/chunk-00001.m4s`,
    '#EXTINF:9.96,',
    `${root}/chunk-00002.m4s`,
    '#EXT-X-ENDLIST',
    '',
  ].join('\n');
  return new Map([
    ['/hls/movie/master.m3u8', { buf: Buffer.from(master), type: HLS_MIME }],
    ['/hls/movie/media.m3u8', { buf: Buffer.from(media), type: HLS_MIME }],
    ['/hls/movie/init.m4s', { buf: init, type: 'video/mp4' }],
    ['/hls/movie/chunk-00001.m4s', { buf: seg1, type: 'video/mp4' }],
    ['/hls/movie/chunk-00002.m4s', { buf: seg2, type: 'video/mp4' }],
  ]);
}

/** Follow the rewritten playlists the way ffmpeg's HLS demuxer would. */
async function fetchRewrittenHls(session, proxyBase, cdnOrigin) {
  const root = await get(session.inputUrl);
  assert.equal(root.status, 200);
  assert.match(root.headers['content-type'], /mpegurl/);
  assert.ok(!root.body.toString('utf8').includes(cdnOrigin), 'no direct CDN URL in the master');
  const variant = root.body.toString('utf8').split(/\r?\n/).find((l) => l && !l.startsWith('#'));
  assert.ok(variant.startsWith(`${proxyBase}/up/`), 'the variant loops back through the proxy');

  const media = await get(variant);
  assert.equal(media.status, 200);
  const text = media.body.toString('utf8');
  assert.ok(!text.includes(cdnOrigin), 'no direct CDN URL leaks into the media playlist');
  const lines = text.split(/\r?\n/);
  const initUrl = /URI="([^"]+)"/.exec(lines.find((l) => l.startsWith('#EXT-X-MAP')))[1];
  const segmentUrls = lines.filter((l) => l && !l.startsWith('#'));
  assert.ok(initUrl.startsWith(`${proxyBase}/up/`));
  assert.ok(segmentUrls.every((u) => u.startsWith(`${proxyBase}/up/`)), 'segments loop back through the proxy');
  return { initUrl, segmentUrls };
}

test('hls source: rewritten playlists and chunked fetches deliver every byte despite early cuts', { timeout: 60000 }, async () => {
  const init = pseudoBytes(120 * 1024, 31);
  const seg1 = pseudoBytes(400 * 1024, 32);
  const seg2 = pseudoBytes(400 * 1024, 33);
  // The CDN binds an ephemeral port: start it on an empty map, then fill the
  // map with port-absolute playlist URLs (the handler looks the map up per request).
  const files = new Map();
  const realCdn = await startTruncatingCdn(files, { cutAfterBytes: 64 * 1024 });
  for (const [name, value] of hlsFiles(realCdn.port, { init, seg1, seg2 })) files.set(name, value);
  const proxy = await startProxyApp();
  const cfg = getConfig();
  cfg.transcode.upstreamSegmentChunkBytes = 95 * 1024;
  cfg.transcode.upstreamParallel = 4;
  cfg.transcode.upstreamCacheMb = 8;

  const session = await createUpstreamProxy({
    streamId: 'test-hls',
    url: `http://127.0.0.1:${realCdn.port}/hls/movie/master.m3u8`,
    headers: { Cookie: 'CloudFront-Policy=abc', Referer: 'https://moviebox.example/' },
    kind: 'hls',
    baseOverride: proxy.base,
  });
  try {
    let missingHeaders = 0;
    const origListeners = realCdn.server.listeners('request');
    realCdn.server.removeAllListeners('request');
    realCdn.server.on('request', (req, res) => {
      if (!req.headers.cookie || !req.headers.referer) missingHeaders += 1;
      origListeners[0](req, res);
    });

    const { initUrl, segmentUrls } = await fetchRewrittenHls(session, proxy.base, `http://127.0.0.1:${realCdn.port}`);

    const initRes = await get(initUrl);
    assert.equal(initRes.status, 200);
    assert.ok(initRes.body.equals(init), 'init section reassembled byte-exactly');

    const [r1, r2] = await Promise.all(segmentUrls.map((u) => get(u)));
    assert.ok(r1.body.equals(seg1), 'segment 1 reassembled byte-exactly');
    assert.ok(r2.body.equals(seg2), 'segment 2 reassembled byte-exactly');

    // The segment cache answers Range requests out of the assembled bytes.
    const ranged = await get(segmentUrls[0], { headers: { Range: 'bytes=100-199' } });
    assert.equal(ranged.status, 206);
    assert.ok(ranged.body.equals(seg1.subarray(100, 200)));

    assert.ok(realCdn.stats.requests >= 10, `expected many small ranged requests, saw ${realCdn.stats.requests}`);
    assert.equal(missingHeaders, 0, 'the signed headers were replayed on every request');
    const stats = proxyStats(session);
    assert.equal(stats.mode, 'hls');
    assert.ok(stats.truncations >= 3, `the proxy noticed the cuts (${stats.truncations})`);
  } finally {
    closeUpstreamProxy(session, 'test done');
    realCdn.server.close();
    proxy.server.close();
  }
});

test('hls source: a range-less CDN that cuts every connection still delivers whole objects', { timeout: 60000 }, async () => {
  // The exact field symptom: plain chunked 200s, each cut after a growing
  // amount. ffmpeg reconnects at the same offset forever; the proxy's
  // range-less fallback reopens the GET and keeps the longest prefix until a
  // clean end. The 1.2 MB segment stays truncated through fetchObjectChunked's
  // three internal tries (the three earlier playlist/init requests already
  // advanced the global cut schedule), so fetchLinearObject is what has to
  // finish it.
  const init = pseudoBytes(60 * 1024, 41);
  const seg1 = pseudoBytes(1200 * 1024, 42);
  const seg2 = pseudoBytes(1200 * 1024, 43);
  const files = new Map();
  const realCdn = await startTruncatingCdn(files, {
    supportRange: false,
    countResponseSizes: false,
    cutAfterBytes: (n) => n * 128 * 1024,
  });
  for (const [name, value] of hlsFiles(realCdn.port, { init, seg1, seg2 })) files.set(name, value);
  const proxy = await startProxyApp();
  const cfg = getConfig();
  cfg.transcode.upstreamSegmentChunkBytes = 95 * 1024;

  const session = await createUpstreamProxy({
    streamId: 'test-hls-plain',
    url: `http://127.0.0.1:${realCdn.port}/hls/movie/master.m3u8`,
    headers: {},
    kind: 'hls',
    baseOverride: proxy.base,
  });
  try {
    const { initUrl, segmentUrls } = await fetchRewrittenHls(session, proxy.base, `http://127.0.0.1:${realCdn.port}`);
    const initRes = await get(initUrl);
    assert.ok(initRes.body.equals(init), 'init arrives whole from a range-less cutting CDN');
    const segRes = await get(segmentUrls[0]);
    assert.equal(segRes.status, 200);
    assert.ok(segRes.body.equals(seg1), 'segment reassembled across reopened GETs');
    assert.ok(realCdn.stats.requests >= 4, `expected reopened GETs, saw ${realCdn.stats.requests}`);
  } finally {
    closeUpstreamProxy(session, 'test done');
    realCdn.server.close();
    proxy.server.close();
  }
});

test('hls routes refuse the wrong proxy kind and unknown references', async () => {
  const files = new Map();
  const cdn = await startTruncatingCdn(files, { cutAfterBytes: 64 * 1024 });
  for (const [name, value] of hlsFiles(cdn.port, {
    init: pseudoBytes(1024, 1), seg1: pseudoBytes(1024, 2), seg2: pseudoBytes(1024, 3),
  })) files.set(name, value);
  const proxy = await startProxyApp();
  const fileSession = await createUpstreamProxy({
    streamId: 'test-hls-wrong-kind',
    url: `http://127.0.0.1:${cdn.port}/hls/movie/master.m3u8`,
    headers: {},
    kind: 'file',
    baseOverride: proxy.base,
  });
  const hlsSession = await createUpstreamProxy({
    streamId: 'test-hls-routes',
    url: `http://127.0.0.1:${cdn.port}/hls/movie/master.m3u8`,
    headers: {},
    kind: 'hls',
    baseOverride: proxy.base,
  });
  try {
    const wrongKind = await get(`${proxy.base}/up/${fileSession.secret}/h`);
    assert.equal(wrongKind.status, 404);
    const unknownRef = await get(`${proxy.base}/up/${hlsSession.secret}/hls/u/r9999`);
    assert.equal(unknownRef.status, 404);
  } finally {
    closeUpstreamProxy(fileSession, 'test done');
    closeUpstreamProxy(hlsSession, 'test done');
    cdn.server.close();
    proxy.server.close();
  }
});

test('hls proxy filters the master to the chosen rendition — with its audio group', async () => {
  // A separate-audio master (Cinezo shape): the stored upstream is the
  // master and the picked quality is recorded as the rendition. The proxy
  // must hand ffmpeg only that variant, plus the audio rendition it
  // references — filtering the variant out replaced the sound with silence.
  const seg720 = pseudoBytes(2048, 72);
  const seg1080 = pseudoBytes(2048, 73);
  const audioSeg = pseudoBytes(1024, 74);
  const files = new Map();
  const cdn = await startTruncatingCdn(files);
  const root = `http://127.0.0.1:${cdn.port}/hls/movie`;
  const masterText = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Dutch",LANGUAGE="nl",URI="audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,AUDIO="aud"',
    '1080.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2200000,RESOLUTION=1280x720,AUDIO="aud"',
    '720.m3u8',
    '',
  ].join('\n');
  const mediaFor = (seg) => [
    '#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:10',
    '#EXTINF:9.0,', seg, '#EXT-X-ENDLIST', '',
  ].join('\n');
  files.set('/hls/movie/master.m3u8', { buf: Buffer.from(masterText), type: HLS_MIME });
  files.set('/hls/movie/720.m3u8', { buf: Buffer.from(mediaFor('seg720.m4s')), type: HLS_MIME });
  files.set('/hls/movie/1080.m3u8', { buf: Buffer.from(mediaFor('seg1080.m4s')), type: HLS_MIME });
  files.set('/hls/movie/audio.m3u8', { buf: Buffer.from(mediaFor('audio-seg.m4s')), type: HLS_MIME });
  files.set('/hls/movie/seg720.m4s', { buf: seg720, type: 'video/mp4' });
  files.set('/hls/movie/seg1080.m4s', { buf: seg1080, type: 'video/mp4' });
  files.set('/hls/movie/audio-seg.m4s', { buf: audioSeg, type: 'audio/mp4' });

  const proxy = await startProxyApp();
  const session = await createUpstreamProxy({
    streamId: 'test-hls-variant-filter',
    url: `${root}/master.m3u8`,
    headers: {},
    kind: 'hls',
    baseOverride: proxy.base,
    variantUrl: `${root}/720.m3u8`,
  });
  try {
    const rootRes = await get(session.inputUrl);
    assert.equal(rootRes.status, 200);
    const text = rootRes.body.toString('utf8');
    assert.equal((text.match(/#EXT-X-STREAM-INF/g) || []).length, 1, 'one variant survives the filter');
    assert.ok(text.includes('TYPE=AUDIO'), 'the audio rendition stays in the filtered master');
    const bareLines = text.split(/\r?\n/).filter((l) => l && !l.startsWith('#'));
    assert.equal(bareLines.length, 1, 'exactly the chosen variant playlist is referenced');
    // The chosen variant's segments are the 720 ones, and the audio
    // rendition resolves to its own segment bytes.
    const variantPlaylist = await get(bareLines[0]);
    const segUrl = variantPlaylist.body.toString('utf8').split(/\r?\n/).find((l) => l && !l.startsWith('#'));
    const segRes = await get(segUrl);
    assert.ok(segRes.body.equals(seg720), 'the 720 rendition is the one being played');
    const audioUri = /URI="([^"]+)"/.exec(text.split(/\r?\n/).find((l) => l.includes('#EXT-X-MEDIA')))[1];
    const audioPlaylist = await get(audioUri);
    const audioSegUrl = audioPlaylist.body.toString('utf8').split(/\r?\n/).find((l) => l && !l.startsWith('#'));
    const audioSegRes = await get(audioSegUrl);
    assert.ok(audioSegRes.body.equals(audioSeg), 'the audio rendition is reachable through the proxy');
  } finally {
    closeUpstreamProxy(session, 'test done');
    cdn.server.close();
    proxy.server.close();
  }
});

test('hls proxy keeps the audio rendition of a bridge master whose variant names only SUBTITLES', async () => {
  // Field failure (Redflix-family series "Trinity"): the master has an AUDIO
  // rendition that no variant references with AUDIO= — the variant names only
  // its SUBTITLES group (the bridge shape parseHlsMaster treats as "this sound
  // belongs to every variant"). The filtered master the proxy handed ffmpeg
  // dropped the TYPE=AUDIO line, so `-map 0:a?` mapped nothing and the episode
  // played picture-only although the source stream had sound.
  const seg = pseudoBytes(2048, 81);
  const audioSeg = pseudoBytes(1024, 82);
  const files = new Map();
  const cdn = await startTruncatingCdn(files);
  const root = `http://127.0.0.1:${cdn.port}/hls/bridge`;
  const masterText = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",URI="subs.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,SUBTITLES="subs"',
    '1080.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2200000,RESOLUTION=1280x720,SUBTITLES="subs"',
    '720.m3u8',
    '',
  ].join('\n');
  const mediaFor = (segment) => [
    '#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:10',
    '#EXTINF:9.0,', segment, '#EXT-X-ENDLIST', '',
  ].join('\n');
  files.set('/hls/bridge/master.m3u8', { buf: Buffer.from(masterText), type: HLS_MIME });
  files.set('/hls/bridge/1080.m3u8', { buf: Buffer.from(mediaFor('seg1080.m4s')), type: HLS_MIME });
  files.set('/hls/bridge/720.m3u8', { buf: Buffer.from(mediaFor('seg720.m4s')), type: HLS_MIME });
  files.set('/hls/bridge/audio.m3u8', { buf: Buffer.from(mediaFor('audio-seg.m4s')), type: HLS_MIME });
  files.set('/hls/bridge/subs.m3u8', { buf: Buffer.from(mediaFor('subs-seg.m4s')), type: HLS_MIME });
  files.set('/hls/bridge/seg1080.m4s', { buf: seg, type: 'video/mp4' });
  files.set('/hls/bridge/seg720.m4s', { buf: seg, type: 'video/mp4' });
  files.set('/hls/bridge/audio-seg.m4s', { buf: audioSeg, type: 'audio/mp4' });
  files.set('/hls/bridge/subs-seg.m4s', { buf: audioSeg, type: 'text/vtt' });

  const proxy = await startProxyApp();
  const session = await createUpstreamProxy({
    streamId: 'test-hls-bridge-master-audio',
    url: `${root}/master.m3u8`,
    headers: {},
    kind: 'hls',
    baseOverride: proxy.base,
    variantUrl: `${root}/720.m3u8`,
  });
  try {
    const rootRes = await get(session.inputUrl);
    assert.equal(rootRes.status, 200);
    const text = rootRes.body.toString('utf8');
    assert.equal((text.match(/#EXT-X-STREAM-INF/g) || []).length, 1, 'one variant survives the filter');
    assert.ok(text.includes('TYPE=AUDIO'), 'the audio rendition survives: the stream keeps its sound');
    assert.ok(text.includes('TYPE=SUBTITLES'), 'the subtitle group the variant names survives');
    const audioLine = text.split(/\r?\n/).find((line) => line.includes('TYPE=AUDIO'));
    const audioUri = /URI="([^"]+)"/.exec(audioLine)[1];
    const audioPlaylist = await get(audioUri);
    const audioSegUrl = audioPlaylist.body.toString('utf8').split(/\r?\n/).find((line) => line && !line.startsWith('#'));
    const audioSegRes = await get(audioSegUrl);
    assert.ok(audioSegRes.body.equals(audioSeg), 'the audio rendition is reachable through the proxy');
  } finally {
    closeUpstreamProxy(session, 'test done');
    cdn.server.close();
    proxy.server.close();
  }
});
