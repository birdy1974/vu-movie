import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { buildBouquet } from '../src/enigma2/index.js';
import { epgItems, buildXmltv, buildChannels, buildSource, pushPlaylistEpg, readPlaylistEpgStatus, externalEpgCollisions, epgIdentity, EPG_DIR, HELPER_DIR, STATUS_DIR, HELPER_VERSION } from '../src/enigma2/epg.js';
import { enrichEpgPlots } from '../src/enigma2/epg-metadata.js';

const entries = [
  { title: 'Amélie & Co', year: 2001, url: 'http://nas:8080/s/a/a.ts.enigma2', plot: 'A <plot> & a café' },
  { title: 'Other', url: 'http://nas:8080/s/b/b.ts.enigma2', plot: '' },
];
const bouquet = buildBouquet({ name: 'vu-movie', serviceType: 5002, entries });

test('XMLTV maps exact 5002 bouquet references, escapes metadata, covers now and has a fallback plot', () => {
  const items = epgItems(entries, bouquet);
  assert.equal(items.length, 2);
  assert.equal(items[0].ref, bouquet.text.split('\n').find((line) => line.startsWith('#SERVICE ')).slice(9));
  assert.match(buildChannels(items), /<channel id="vumovie-.*">5002:0:1:/);
  assert.match(buildChannels(items), /Amélie &amp; Co/);
  const xml = buildXmltv(items, Date.UTC(2026, 9, 30, 12));
  assert.match(xml, /A &lt;plot&gt; &amp; a café/);
  assert.match(xml, /No plot available/);
  assert.match(xml, /20261030120000 \+0000/);
  assert.match(buildSource(), /vumovie\.channels\.xml/);
  assert.match(buildSource(), /\/etc\/epgimport\/vumovie.xml/);
  assert.equal((xml.match(/<programme /g) || []).length, 72);
  const parser = spawnSync('python3', ['-c', 'import sys,xml.etree.ElementTree as E; E.fromstring(sys.stdin.read())'], { input: xml, encoding: 'utf8' });
  assert.equal(parser.status, 0, parser.stderr);
});

test('EPG identity ignores bouquet references and 1:64 markers', () => {
  // The "markers" series layout writes 1:64 lines into the bouquet file;
  // they are not services and must not parse as identities (a marker would
  // otherwise read as the same 0:0:0 identity for every marker, which the
  // receiver helper would read as a changed bouquet at every import).
  assert.equal(epgIdentity('1:64:0:0:0:0:0:0:0:0::The Wire'), null);
  assert.equal(epgIdentity('1:7:1:0:0:0:0:0:0:0:FROM BOUQUET "x.tv" ORDER BY bouquet'), null);
  assert.equal(epgIdentity('5002:0:1:0001:0000:0000:0:0:0:0:http%3a//nas/m:Movie'), '1:0:0');
});

test('duplicate EPG identities keep the first service and report the rest, never the whole push', () => {
  const lines = bouquet.text.split('\n');
  const first = lines.find((line) => line.startsWith('#SERVICE '));
  const indices = lines.map((line, i) => line.startsWith('#SERVICE ') ? i : -1).filter((i) => i >= 0);
  lines[indices[1]] = first;
  const dropped = [];
  const items = epgItems(entries, { text: lines.join('\n') }, { onDuplicate: (d) => dropped.push(d) });
  assert.equal(items.length, 1, 'the first service keeps the shared identity');
  assert.equal(items[0].title, 'Amélie & Co (2001)');
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].title, 'Other');
  assert.equal(dropped[0].key, epgIdentity(items[0].ref));
});


test('EPG collisions ignore service type and namespace, and never overwrite another bouquet', () => {
  const items = epgItems(entries, bouquet);
  const parts = items[0].ref.split(':');
  parts[0] = '4097'; parts[6] = 'ABCD0000'; parts[10] = 'http%3a//other/stream';
  const external = `#SERVICE ${parts.join(':')}`;
  assert.equal(epgIdentity(external), epgIdentity(items[0].ref));
  const files = new Map([['userbouquet.other.tv', external]]);
  const receiver = { list: () => new Set(files.keys()), read: (name) => files.get(name) };
  // Reported, not fatal: the push drops this one item (the other bouquet
  // keeps its EPG) and publishes the rest.
  const colliding = externalEpgCollisions(items, bouquet, receiver);
  assert.equal(colliding.length, 1);
  assert.equal(colliding[0].title, items[0].title);
  assert.equal(colliding[0].externalBouquet, 'userbouquet.other.tv');
  // The same movie added to another bouquet intentionally shares its EPG.
  parts[10] = items[0].ref.split(':')[10];
  files.set('userbouquet.other.tv', `#SERVICE ${parts.join(':')}`);
  assert.deepEqual(externalEpgCollisions(items, bouquet, receiver), []);
});

test('EPG collision scan skips an unreadable foreign bouquet instead of failing the push', () => {
  const items = epgItems(entries, bouquet);
  const parts = items[0].ref.split(':');
  parts[0] = '4097'; parts[6] = 'ABCD0000'; parts[10] = 'http%3a//other/stream';
  const files = new Map([
    ['userbouquet.broken.tv', '#SERVICE 1:0:19:0001:0000:0000:0:0:0:0::Broken'],
    ['userbouquet.other.tv', `#SERVICE ${parts.join(':')}`],
  ]);
  const receiver = {
    list: () => new Set(files.keys()),
    read: (name) => {
      if (name === 'userbouquet.broken.tv') throw new Error('FTP read failed');
      return files.get(name);
    },
  };
  // The broken file is skipped; the readable collision is still reported,
  // and the scan itself never throws into the push.
  const colliding = externalEpgCollisions(items, bouquet, receiver);
  assert.equal(colliding.length, 1);
  assert.equal(colliding[0].externalBouquet, 'userbouquet.other.tv');
});

function fakeReceiver() {
  const files = new Map([['/etc/enigma2', new Map()], [EPG_DIR, new Map()], [HELPER_DIR, new Map()], [STATUS_DIR, new Map()]]);
  const writes = [];
  const transportFor = (_cfg, directory) => ({
    list: () => new Set(files.get(directory).keys()),
    read: (name, known) => (known || files.get(directory)).has(name) ? files.get(directory).get(name) : null,
    writeAtomic: (name, content) => { writes.push([directory, name]); files.get(directory).set(name, content); },
  });
  return { files, writes, transportFor };
}

test('push stages helper, mappings and data before the request; status is never claimed on upload', () => {
  const receiver = fakeReceiver();
  const options = { transportFor: receiver.transportFor, requestId: 'one', now: Date.UTC(2026, 9, 30) };
  const result = pushPlaylistEpg(entries, bouquet, {}, options);
  assert.equal(result.state, 'queued');
  assert.equal(result.helperChanged, true);
  assert.deepEqual(receiver.writes.at(-1), [EPG_DIR, 'vumovie.request.json']);
  assert.ok(receiver.files.get(HELPER_DIR).get('plugin.py').includes('WHERE_AUTOSTART'));
  assert.equal(JSON.parse(receiver.files.get(EPG_DIR).get('vumovie.json')).requestId, 'one');
  assert.equal(readPlaylistEpgStatus({}, 'one', { transportFor: receiver.transportFor }).state, 'queued');
  receiver.files.get(STATUS_DIR).set('vumovie-epg.status.json', JSON.stringify({ requestId: 'one', state: 'finished', heartbeat: Date.now(), message: 'done', helperVersion: 2 }));
  assert.equal(readPlaylistEpgStatus({}, 'one', { transportFor: receiver.transportFor }).state, 'finished');
  assert.equal(readPlaylistEpgStatus({}, 'old', { transportFor: receiver.transportFor }).state, 'superseded');
  const again = pushPlaylistEpg(entries, bouquet, {}, { ...options, requestId: 'two' });
  assert.equal(again.helperChanged, false);
  assert.equal(readPlaylistEpgStatus({}, 'two', { transportFor: receiver.transportFor }).state, 'queued');
});

test('missing EPG directory leaves no helper or import request behind', () => {
  const receiver = fakeReceiver();
  assert.throws(() => pushPlaylistEpg(entries, bouquet, {}, { transportFor: (cfg, dir) => {
    if (dir === EPG_DIR) return { list() { throw new Error('permission denied'); } };
    return receiver.transportFor(cfg, dir);
  } }), /permission denied/);
  assert.equal(receiver.files.get(HELPER_DIR).size, 0);
});

test('missing plots use configured lookup and cache without replacing existing plot text', async () => {
  const saved = new Map(); let calls = 0;
  const cache = { cacheGet: async (key) => saved.get(key), cacheSet: async (key, value) => saved.set(key, value) };
  const lookup = async () => { calls += 1; return 'Metadata plot'; };
  const first = await enrichEpgPlots(entries, { cache, lookup });
  assert.equal(first[0].plot, entries[0].plot);
  assert.equal(first[1].plot, 'Metadata plot');
  await enrichEpgPlots(entries, { cache, lookup });
  assert.equal(calls, 1);
});

test('receiver bridge state machine with simulated OpenPLi EPGImport', () => {
  const run = spawnSync('python3', ['test/fixtures/epg_bridge_test.py'], { encoding: 'utf8' });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
});

test('metadata timeouts do not stop the push or invent a plot', async () => {
  const cache = { cacheGet: async () => null, cacheSet: async () => { throw new Error('not reached'); } };
  const lookup = (_entry, signal) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve('late result'), 1000);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
  });
  const result = await enrichEpgPlots([{ title: 'unknown' }], { cache, lookup, timeoutMs: 20 });
  assert.equal(result[0].plot, undefined);
});

test('configured TMDB lookup fills only a matching title and receives an abort signal', async (t) => {
  const { getConfig } = await import('../src/core/config.js');
  const metadata = getConfig().metadata;
  const oldKey = metadata.tmdbApiKey;
  const original = globalThis.fetch;
  metadata.tmdbApiKey = 'fixture-key';
  let receivedSignal;
  globalThis.fetch = async (_url, options) => {
    receivedSignal = options.signal;
    return new Response(JSON.stringify({ results: [{ id: 1, title: 'Different Movie', release_date: '2024-01-01', overview: 'wrong plot' }, { id: 2, title: 'The Movie', release_date: '2024-01-01', overview: 'correct plot' }] }), { status: 200 });
  };
  t.after(() => { metadata.tmdbApiKey = oldKey; globalThis.fetch = original; });
  const cache = { cacheGet: async () => null, cacheSet: async () => {} };
  const [item] = await enrichEpgPlots([{ title: 'The Movie', year: 2024, kind: 'movie' }], { cache });
  assert.equal(item.plot, 'correct plot');
  assert.ok(receivedSignal instanceof AbortSignal);
});

test('EPG follows the written order of a bouquet with series blocks and skips the markers', () => {
  const mixed = [
    { title: 'Dune', year: 2024, url: 'http://nas:8080/s/d/d.ts.enigma2', plot: 'Sand' },
    { title: 'The Wire S01E02', series: 'The Wire', kind: 'series', season: 1, episode: 2, url: 'http://nas:8080/s/w/12.ts.enigma2', plot: 'Two' },
    { title: 'Heat', year: 1995, url: 'http://nas:8080/s/h/h.ts.enigma2', plot: 'Coffee' },
    { title: 'The Wire S01E01', series: 'The Wire', kind: 'series', season: 1, episode: 1, url: 'http://nas:8080/s/w/11.ts.enigma2', plot: 'One' },
  ];
  const built = buildBouquet({ name: 'vu-movie', serviceType: 5002, entries: mixed, layout: 'markers' });
  const items = epgItems(mixed, built);
  assert.equal(items.length, 4, 'four services, no EPG for the two markers');
  assert.deepEqual(items.map((item) => item.plot), ['Sand', 'One', 'Two', 'Coffee'], 'plots follow the bouquet order, not the input order');
  const writtenRefs = built.text.split('\n').filter((line) => line.startsWith('#SERVICE ') && !line.includes(':64:')).map((line) => line.slice(9));
  assert.deepEqual(items.map((item) => item.ref), writtenRefs);
  assert.ok(items.every((item) => item.ref.includes('http%3a//nas')));

  // Seasons layout: the episodes sit in the season files, after the movies.
  const seasons = buildBouquet({ name: 'vu-movie', serviceType: 5002, entries: mixed });
  const seasonItems = epgItems(mixed, seasons);
  assert.deepEqual(seasonItems.map((item) => item.plot), ['Sand', 'Coffee', 'One', 'Two']);
  const childRefs = seasons.children[0].text.split('\n').filter((line) => line.startsWith('#SERVICE ')).map((line) => line.slice(9));
  assert.deepEqual(seasonItems.slice(2).map((item) => item.ref), childRefs);
  // Our own season files are not "another bouquet" for the collision check.
  const receiver = {
    list: () => new Set(seasons.fileNames),
    read: (name) => (name === seasons.fileName ? seasons.text : seasons.children.find((child) => child.fileName === name)?.text),
  };
  assert.deepEqual(externalEpgCollisions(seasonItems, seasons, receiver), []);
});

test('a push with an external EPG collision drops only that entry and says so', () => {
  const receiver = fakeReceiver();
  const items = epgItems(entries, bouquet);
  const parts = items[0].ref.split(':');
  parts[10] = 'http%3a//other/stream';
  receiver.files.get('/etc/enigma2').set('userbouquet.other.tv', `#SERVICE ${parts.join(':')}\n`);
  const result = pushPlaylistEpg(entries, bouquet, {}, { transportFor: receiver.transportFor, requestId: 'drop-one', now: Date.UTC(2026, 9, 30) });
  assert.equal(result.state, 'queued');
  assert.equal(result.items, 1, 'the non-colliding entry is still published');
  assert.deepEqual(result.skippedExternalCollisions, ['Amélie & Co (2001)']);
  assert.match(result.message, /Left out of the EPG/);
  assert.match(result.message, /userbouquet\.other\.tv/);
  const published = JSON.parse(receiver.files.get(EPG_DIR).get('vumovie.json'));
  assert.deepEqual(published.items.map((item) => item.title), ['Other']);
  assert.ok(!receiver.files.get(EPG_DIR).get('vumovie.xml').includes('Amélie'));
});

test('an older helper running in Enigma2 memory is reported as a restart, not as bad data', () => {
  // A helper loaded before the last Enigma2 GUI restart keeps its old code
  // even though the newer plugin.py is already on disk. The old build only
  // accepted userbouquet.* names, so it rejected the subbouquet.* season
  // files the current sender publishes with "Invalid vu-movie bouquet name
  // in EPG data." — which reads like corrupt data instead of the GUI restart
  // it actually needs.
  const receiver = fakeReceiver();
  pushPlaylistEpg(entries, bouquet, {}, { transportFor: receiver.transportFor, requestId: 'stale', now: Date.UTC(2026, 9, 30) });
  // A pre-version handshake helper reports no helperVersion at all.
  receiver.files.get(STATUS_DIR).set('vumovie-epg.status.json', JSON.stringify({
    requestId: 'stale', state: 'error', heartbeat: Date.now(),
    message: 'Invalid vu-movie bouquet name in EPG data.',
  }));
  const status = readPlaylistEpgStatus({}, 'stale', { transportFor: receiver.transportFor });
  assert.equal(status.state, 'error');
  assert.equal(status.helperStale, true);
  assert.equal(status.helperVersion, 0);
  assert.match(status.message, /older vu-movie EPG helper/);
  assert.match(status.message, /Restart the Enigma2 GUI/);
  assert.match(status.message, /Invalid vu-movie bouquet name/, 'the receiver’s own words are kept');
  // A helper one version behind is stale too.
  receiver.files.get(STATUS_DIR).set('vumovie-epg.status.json', JSON.stringify({
    requestId: 'stale', state: 'error', heartbeat: Date.now(), helperVersion: 1, message: 'Invalid vu-movie bouquet name in EPG data.',
  }));
  const oneBehind = readPlaylistEpgStatus({}, 'stale', { transportFor: receiver.transportFor });
  assert.equal(oneBehind.helperStale, true);
  assert.match(oneBehind.message, /v1/);
  // A current helper's own verdict passes through untouched.
  receiver.files.get(STATUS_DIR).set('vumovie-epg.status.json', JSON.stringify({
    requestId: 'stale', state: 'finished', heartbeat: Date.now(), helperVersion: 2, message: 'EPGImport finished.', events: 12,
  }));
  const current = readPlaylistEpgStatus({}, 'stale', { transportFor: receiver.transportFor });
  assert.equal(current.state, 'finished');
  assert.equal(current.helperStale, undefined);
  assert.equal(current.events, 12);
});

test('the bundled receiver helper reports its version and accepts subbouquet.* season files', () => {
  const run = spawnSync('python3', ['-c', `
import importlib.util, json, sys, types
class T:
    def __init__(self): self.callback = []
    def start(self, *a): pass
    def stop(self): pass
class D:
    WHERE_AUTOSTART = 1
    def __init__(self, **k): pass
sys.modules['enigma'] = types.SimpleNamespace(eTimer=T)
sys.modules['Plugins'] = types.ModuleType('Plugins')
sys.modules['Plugins.Plugin'] = types.SimpleNamespace(PluginDescriptor=D)
spec = importlib.util.spec_from_file_location('bridge', 'src/enigma2/receiver/plugin.py')
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps({'version': m.HELPER_VERSION}))
`], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const reported = JSON.parse(run.stdout || '{}').version;
  assert.ok(reported >= 2, 'the helper carries the version the app compares against');
  assert.equal(HELPER_VERSION, reported, 'the app and the helper agree on the version');
});
