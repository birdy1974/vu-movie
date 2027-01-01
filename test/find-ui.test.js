/**
 * The Search panel's result list — the three behaviours a user actually sees:
 *
 *   1. a new search never shows the previous answer, not even while it runs;
 *   2. clicking a result resolves the formats of *every* provider on the card,
 *      clicking a provider chip inside the result resolves only that provider;
 *   3. “Filter found title” filters the list — it does not select the title.
 *
 * public/*.js are classic browser scripts sharing one global scope (core.js
 * defines `state`, `$`, `escapeHtml`, `api()`; app.js owns the Search panel),
 * so the test evaluates the *real* files in a vm context — the same trick
 * test/ffmpeg-editor-advice.test.js uses — with a small DOM stub, and drives
 * the real functions. No browser, no jsdom, no network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
const source = (file) => fs.readFileSync(path.join(ROOT, 'public', file), 'utf8');

/* ---------------- DOM stub ---------------- */

function makeElement(selector = '') {
  const classes = new Set();
  const handlers = {};
  return {
    selector,
    innerHTML: '',
    textContent: '',
    value: '',
    checked: false,
    disabled: false,
    hidden: false,
    dataset: {},
    style: {},
    handlers,
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      toggle: (name, on) => {
        const next = on === undefined ? !classes.has(name) : Boolean(on);
        if (next) classes.add(name); else classes.delete(name);
        return next;
      },
      contains: (name) => classes.has(name),
    },
    setAttribute(name, value) { this[name] = String(value); },
    getAttribute(name) { return this[name] ?? null; },
    removeAttribute(name) { delete this[name]; },
    addEventListener(type, fn) { (handlers[type] ||= []).push(fn); },
    removeEventListener(type, fn) { handlers[type] = (handlers[type] || []).filter((entry) => entry !== fn); },
    appendChild() {}, remove() {}, focus() {}, blur() {}, click() {}, select() {}, setSelectionRange() {},
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 }),
  };
}

function makeDom() {
  const elements = new Map();
  const elementFor = (selector) => {
    if (!elements.has(selector)) elements.set(selector, makeElement(selector));
    return elements.get(selector);
  };
  const modalRoot = elementFor('#modal-root');
  modalRoot.querySelector = (selector) => selector === '.modal' ? elementFor('.modal') : null;
  const document = {
    // `loading` (plus a no-op addEventListener) keeps bootstrap() from running:
    // the test drives the panel itself.
    readyState: 'loading',
    hidden: false,
    body: elementFor('body'),
    querySelector: elementFor,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    createElement: () => makeElement(),
    execCommand: () => false,
  };
  return { document, elementFor };
}

/* ---------------- app loader ---------------- */

const json = (data, status = 200) => ({ ok: data?.ok !== false && status < 400, status, json: async () => data });

function deferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function loadApp({ onFetch = () => json({ ok: true }) } = {}) {
  const { document, elementFor } = makeDom();
  const calls = [];
  const store = new Map();
  const sandbox = {
    console,
    document,
    window: { addEventListener() {}, removeEventListener() {}, location: { hash: '' }, innerWidth: 1280, innerHeight: 800 },
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key),
    },
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    AbortController, URL, URLSearchParams, TextEncoder, TextDecoder, Blob, performance,
    // The real playlist module is not loaded here; the mobile helpers only call
    // into it when adding to the playlist.
    VMPlaylist: {
      load: async () => {}, items: () => [], templates: () => [],
      refresh: async () => {}, wire() {}, assignTemplate: async () => {},
    },
    fetch: (url, init = {}) => {
      const request = {
        url: String(url),
        method: init.method || 'GET',
        body: init.body ? JSON.parse(init.body) : null,
        signal: init.signal || null,
      };
      calls.push(request);
      return Promise.resolve(onFetch(request));
    },
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(source('core.js'), context, { filename: 'public/core.js' });
  vm.runInContext(source('app.js'), context, { filename: 'public/app.js' });
  return {
    run: (code) => vm.runInContext(code, context),
    el: elementFor,
    calls,
    resolves: () => calls.filter((call) => call.url.startsWith('/api/find/resolve')),
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Fire the real delegated listener registered on an element. */
function fire(element, type, target) {
  const event = { target, key: '', preventDefault() {}, stopPropagation() {} };
  for (const fn of [...(element.handlers[type] || [])]) fn(event);
}

/* ---------------- fixtures ---------------- */

const SOURCES = [
  { id: 'cinejoy', name: 'Cinejoy', home: 'https://cinejoy.pk', enabled: true },
  { id: 'redflix', name: 'Redflix', home: 'https://redflix.club', enabled: true },
  { id: 'cinevo', name: 'Cinevo', home: 'https://cinevo.nl', enabled: true },
];

const SOURCE_DIRECTORY_FIXTURE = [
  {
    id: 'sample-mirror-group', name: 'Example source', home: 'https://source.example/', enabled: true,
    mirrors: [{ name: 'Example mirror', url: 'https://mirror.example/' }],
  },
  { id: 'flixer-gd', name: 'Flixer.gd', home: 'https://flixer.gd/', enabled: true },
  { id: 'flixer-su', name: 'Flixer.su', home: 'https://flixer.su/', enabled: true },
  { id: 'vidbox', name: 'Vidbox', home: 'https://vidbox.vc/home', enabled: true },
  { id: 'unsafe-test', name: 'Unsafe', home: 'javascript:alert(1)', enabled: true },
];

const SMURFS = [
  { title: 'The Smurfs', year: 2025, kind: 'movie', url: 'https://cinejoy.pk/movie/smurfs-2025', sourceId: 'cinejoy' },
  { title: 'The Smurfs', year: 2025, kind: 'movie', url: 'https://redflix.club/play?id=936108', sourceId: 'redflix' },
  { title: 'The Smurfs', year: 1981, kind: 'series', url: 'https://cinevo.nl/tv/the-smurfs-1981', sourceId: 'cinevo' },
];
const DUNE = [
  { title: 'Dune: Part Two', year: 2024, kind: 'movie', url: 'https://cinejoy.pk/movie/dune-2024', sourceId: 'cinejoy' },
];

/** The API a panel test needs: sources, a search that answers instantly, and resolves. */
function standardFetch({ search = () => json({ ok: true, results: [], providerErrors: [] }) } = {}) {
  return (request) => {
    if (request.url.startsWith('/api/sources')) return json({ ok: true, sources: SOURCES });
    if (request.url.startsWith('/api/find/search')) return search(request);
    if (request.url.startsWith('/api/find/resolve')) {
      return json({
        ok: true,
        candidates: [{ url: `${request.body.url}#1080`, quality: '1080p', label: '1080p', sourceId: request.body.sourceId, ok: true }],
      });
    }
    return json({ ok: true });
  };
}

test('source links are available on Search, Mobile and Dashboard, with unsafe URLs omitted', () => {
  const app = loadApp();
  app.run(`state.sources = ${JSON.stringify(SOURCE_DIRECTORY_FIXTURE)}; renderBrowseLinks(); renderSourceHealth(); renderMobSourceChips();`);

  for (const selector of ['#browse-links', '#mob-source-links', '#dash-sources']) {
    const html = app.el(selector).innerHTML;
    assert.match(html, /https:\/\/source\.example\//, `${selector} should link to the primary domain`);
    assert.match(html, /https:\/\/mirror\.example\//, `${selector} should link to the confirmed mirror`);
    assert.match(html, /https:\/\/flixer\.gd\//, `${selector} should link to Flixer.gd`);
    assert.match(html, /https:\/\/flixer\.su\//, `${selector} should link to Flixer.su`);
    assert.match(html, /rel="noopener noreferrer"/);
    assert.doesNotMatch(html, /javascript:/, 'non-http homepage schemes must not become links');
  }
  const browse = app.el('#browse-links').innerHTML;
  assert.match(browse, /data-source-group="sample-mirror-group"/);
  assert.match(browse, /source\.example/);
  assert.match(browse, /mirror\.example/);
  assert.match(browse, /data-source-group="flixer-gd"/);
  assert.match(browse, /data-source-group="flixer-su"/);
  assert.doesNotMatch(browse, /data-source-group="flixer"/, 'unverified Flixer domains must render as separate entries');
});

test('Search and Mobile source chips link to the source homepage, never a title search', () => {
  const sources = [
    { id: 'vidbox', name: 'Vidbox', home: 'https://vidbox.vc/', enabled: true, search: { kind: 'browser', url: 'https://vidbox.vc/search?q={query}' } },
    { id: 'netmovie', name: 'NetMovie', home: 'https://pc.netmovie.site/', enabled: true, search: { kind: 'browser', url: 'https://pc.netmovie.site/?q={query}', openMode: 'home' } },
    { id: 'overlook', name: 'Overlook', home: 'https://overlook.cx/lobby', enabled: true, search: { kind: 'api', url: 'https://overlook.cx/api/search?q={query}' } },
    { id: 'unsafe', name: 'Unsafe', home: 'javascript:alert(1)', enabled: true, search: { kind: 'browser', url: 'javascript:alert({query})' } },
  ];
  const app = loadApp();
  app.run(`state.sources = ${JSON.stringify(sources)}; state.selectedSources = ['vidbox']; state.mobile.selectedSources = ['vidbox']; $('#q').value = 'Dune: Part Two'; $('#mob-q').value = 'Dune: Part Two'; renderSourceChips(); renderMobSourceChips();`);
  for (const selector of ['#source-chips', '#mob-source-chips']) {
    const html = app.el(selector).innerHTML;
    assert.match(html, /href="https:\/\/vidbox\.vc\/"/);
    assert.match(html, /aria-label="Open Vidbox homepage"/);
    assert.match(html, /href="https:\/\/pc\.netmovie\.site\/"/);
    assert.match(html, /href="https:\/\/overlook\.cx\/lobby"/, 'API search URLs are not exposed as browser pages');
    assert.doesNotMatch(html, /javascript:/, 'unsafe source routes are never rendered as links');
    assert.doesNotMatch(html, /Dune/, 'the typed query must not leak into source links');
  }
  assert.match(app.run(`sourceHomeOpenLink(${JSON.stringify(sources[1])})`), /href="https:\/\/pc\.netmovie\.site\/"/);
  assert.equal(app.run(`sourceHomeOpenLink(${JSON.stringify(sources[3])})`), '');
});

test('the discovery popup feeds selected titles into desktop and Mobile search', async () => {
  const app = loadApp({ onFetch: standardFetch() });
  app.run("openDiscoveryModal('find')");
  const markup = app.el('#modal-body').innerHTML;
  assert.match(markup, /Trending now/);
  assert.match(markup, /Top 10/);
  assert.match(markup, /For you/);
  assert.match(markup, /never playback history/);
  const desktopChoice = {
    dataset: { title: 'Arrival', kind: 'series', year: '2022' },
    closest: (selector) => selector === '[data-discovery-pick]' ? desktopChoice : null,
  };
  fire(app.el('#modal-body'), 'click', desktopChoice);
  await tick();
  assert.equal(app.el('#q').value, 'Arrival');
  assert.equal(app.el('#q-type').value, 'series');
  assert.ok(app.calls.some((call) => call.url.startsWith('/api/find/search') && call.url.includes('q=Arrival')));

  const mobile = loadApp({ onFetch: standardFetch() });
  mobile.run("openDiscoveryModal('mobile')");
  const mobileChoice = {
    dataset: { title: 'Dune: Part Two', kind: 'movie', year: '2024' },
    closest: (selector) => selector === '[data-discovery-pick]' ? mobileChoice : null,
  };
  fire(mobile.el('#modal-body'), 'click', mobileChoice);
  await tick();
  assert.equal(mobile.el('#mob-q').value, 'Dune: Part Two');
  assert.equal(mobile.el('#mob-type').value, 'movie');
  assert.ok(mobile.calls.some((call) => call.url.startsWith('/api/find/search') && call.url.includes('Dune%3A+Part+Two')));
});

test('legacy select-all preferences include newly installed sources without expanding a custom subset', async () => {
  const previousIds = ['overlook', 'cinevo', 'cinejoy', 'flixhub', 'redflix', 'flex1', 'cinezo'];
  const sources = [...previousIds, 'flixer-gd', 'flixer-su', 'vidbox'].map((id) => ({
    id, name: id, home: `https://${id}.example/`, enabled: true,
  }));
  const app = loadApp({ onFetch: (request) => request.url.startsWith('/api/sources')
    ? json({ ok: true, sources })
    : json({ ok: true }) });
  app.run(`state.selectedSources = ${JSON.stringify(previousIds)}; ui.search.sources = ${JSON.stringify(previousIds)};`);
  await app.run('loadSources()');
  assert.deepEqual(JSON.parse(app.run('JSON.stringify(state.selectedSources)')), sources.map((source) => source.id));

  app.run(`state.selectedSources = ['cinezo']; ui.search.sourceIds = ${JSON.stringify(sources.map((source) => source.id))};`);
  await app.run('loadSources()');
  assert.deepEqual(JSON.parse(app.run('JSON.stringify(state.selectedSources)')), ['cinezo']);
});

/* ---------------- 1. no stale results ---------------- */

test('a new search clears the previous answer before the request comes back', async () => {
  const pending = deferred();
  const queries = [];
  const app = loadApp({
    onFetch: standardFetch({
      search: (request) => {
        queries.push(request.url);
        return pending.promise;
      },
    }),
  });
  app.run(`state.sources = ${JSON.stringify(SOURCES)}; state.selectedSources = ${JSON.stringify(SOURCES.map((s) => s.id))};`);
  app.run(`state.results = ${JSON.stringify(SMURFS)}; state.searched = true; renderResults();`);
  assert.match(app.el('#results').innerHTML, /The Smurfs/);

  app.el('#q').value = 'dune part two';
  const searching = app.run('doSearch()');

  // Still in flight: the old cards must be gone and the panel must say what runs.
  assert.doesNotMatch(app.el('#results').innerHTML, /Smurfs/);
  assert.match(app.el('#results').innerHTML, /searching .*dune part two/);
  assert.equal(app.el('#results')['aria-busy'], 'true');
  assert.equal(app.el('#results-count').textContent, 'searching…');
  assert.equal(app.run('state.results.length'), 0);
  assert.equal(queries.length, 1, 'the request went out after the panel was reset');

  pending.resolve(json({ ok: true, results: DUNE, providerErrors: [] }));
  await searching;

  assert.match(app.el('#results').innerHTML, /Dune: Part Two/);
  assert.doesNotMatch(app.el('#results').innerHTML, /Smurfs/);
  assert.equal(app.el('#results')['aria-busy'], 'false');
  assert.equal(app.el('#results-title-filter').value, '');
});

test('results are listed per provider while the search is still running', async () => {
  // A hand-driven SSE body: each push() is one chunk the reader hands out.
  const chunks = [];
  let wake = null;
  let closed = false;
  const encoder = new TextEncoder();
  const push = (event, data) => { chunks.push(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)); wake?.(); };
  const reader = {
    read: async () => {
      for (;;) {
        if (chunks.length) return { value: chunks.shift(), done: false };
        if (closed) return { value: undefined, done: true };
        await new Promise((resolve) => { wake = resolve; });
      }
    },
  };
  const app = loadApp({
    onFetch: standardFetch({
      search: (request) => {
        if (request.url.startsWith('/api/find/search/stream')) return { ok: true, status: 200, body: { getReader: () => reader } };
        throw new Error(`unexpected plain search ${request.url}`);
      },
    }),
  });
  app.run(`state.sources = ${JSON.stringify(SOURCES)}; state.selectedSources = ${JSON.stringify(SOURCES.map((s) => s.id))};`);
  app.el('#q').value = 'smurfs';
  const searching = app.run('doSearch()');
  await tick();
  assert.equal(app.el('#results-count').textContent, 'searching…');

  push('start', { query: 'smurfs' });
  push('source', { sourceId: 'cinejoy', sourceName: 'Cinejoy', pending: 2, results: [SMURFS[0]], error: null });
  await tick(); await tick();
  // The first provider's card is on screen while two providers are still searching.
  assert.match(app.el('#results').innerHTML, /The Smurfs/);
  assert.equal(app.el('#results')['aria-busy'], 'true');
  assert.match(app.el('#results-count').textContent, /searching… 1 title\(s\) so far/);
  assert.match(app.el('#find-hint').textContent, /1 result\(s\) so far · 1 of 3 source\(s\) answered, 2 still searching/);

  push('source', { sourceId: 'redflix', sourceName: 'Redflix', pending: 1, results: [], error: { sourceId: 'redflix', error: 'search page unavailable (HTTP 503)' } });
  await tick(); await tick();
  assert.match(app.el('#find-errors').innerHTML, /HTTP 503/);

  push('source', { sourceId: 'cinevo', sourceName: 'Cinevo', pending: 0, results: [SMURFS[2]], error: null });
  push('done', { ok: true, results: SMURFS, providerErrors: [{ sourceId: 'redflix', error: 'search page unavailable (HTTP 503)' }] });
  closed = true; wake?.();
  await searching;

  // The final answer (merged + sorted by the server) replaces the partial lists.
  assert.equal(app.run('state.results.length'), 3);
  assert.equal(app.el('#results')['aria-busy'], 'false');
  assert.match(app.el('#find-hint').textContent, /3 result\(s\) on 3 provider\(s\)/);
  assert.match(app.el('#results-count').textContent, /2 title\(s\) · 3 hit\(s\)/);
});

test('a failed search reports itself and does not fall back to the old cards', async () => {
  const app = loadApp({ onFetch: standardFetch({ search: () => json({ ok: false, error: 'nothing answered' }, 502) }) });
  app.run(`state.sources = ${JSON.stringify(SOURCES)}; state.selectedSources = [];`);
  app.run(`state.results = ${JSON.stringify(SMURFS)}; state.searched = true; renderResults();`);
  app.el('#q').value = 'dune';
  await app.run('doSearch()');

  assert.doesNotMatch(app.el('#results').innerHTML, /Smurfs/);
  assert.match(app.el('#results').innerHTML, /search failed — nothing answered/);
  assert.match(app.el('#find-errors').innerHTML, /nothing answered/);
});

/* ---------------- 2. card = all providers, chip = one provider ---------------- */

test('clicking a result resolves every provider on the card', async () => {
  const app = loadApp({ onFetch: standardFetch() });
  app.run(`state.sources = ${JSON.stringify(SOURCES)}; state.results = ${JSON.stringify(SMURFS)}; renderResults();`);
  await app.run('selectGroup(visibleGroups().find((group) => group.year === 2025))');

  const calls = app.resolves();
  assert.equal(calls.length, 2, 'one resolve per provider entry');
  assert.deepEqual(
    calls.map((call) => call.body.sourceId).sort(),
    ['cinejoy', 'redflix'],
  );
  assert.equal(app.run('state.selection.activeSource'), '');
  assert.equal(app.run('state.selection.entries.length'), 2);
  assert.match(app.el('#sel-meta').textContent, /2 format\(s\) from 2 provider\(s\)/);
  assert.match(app.el('#sel-note').textContent, /Formats come from every provider on this card/);
  assert.equal(app.run('state.candidates.length'), 2);
});

test('clicking a provider chip resolves only that provider', async () => {
  const app = loadApp({ onFetch: standardFetch() });
  app.run(`state.sources = ${JSON.stringify(SOURCES)}; state.results = ${JSON.stringify(SMURFS)}; renderResults();`);
  await app.run(`selectGroup(visibleGroups().find((group) => group.year === 2025), { sourceId: 'redflix' })`);

  const calls = app.resolves();
  assert.equal(calls.length, 1, 'only the clicked provider is resolved');
  assert.equal(calls[0].body.sourceId, 'redflix');
  assert.equal(calls[0].body.url, 'https://redflix.club/play?id=936108');
  assert.equal(app.run('state.selection.activeSource'), 'redflix');
  assert.equal(app.run('state.selection.entries.length'), 1);
  assert.match(app.el('#sel-meta').textContent, /Redflix only/);
  assert.equal(app.run('state.candidates.length'), 1);
  assert.equal(app.run('state.candidates[0].sourceId'), 'redflix');
});

test('the click on a provider chip in the DOM only resolves that provider', async () => {
  const app = loadApp({ onFetch: standardFetch() });
  app.run('initFind()');
  await tick();
  app.run(`state.results = ${JSON.stringify(SMURFS)}; renderResults();`);
  const key = app.run('visibleGroups().find((group) => group.year === 2025).key');

  const card = { dataset: { group: key } };
  const chip = {
    dataset: { provider: 'cinejoy' },
    closest: (selector) => (selector === '[data-provider]' ? chip : selector === '[data-group]' ? card : null),
  };
  fire(app.el('#results'), 'click', chip);
  await tick();

  const calls = app.resolves();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.sourceId, 'cinejoy');
  assert.equal(app.run('state.selection.activeSource'), 'cinejoy');
});

test('the card markup marks the active provider and keeps the chips clickable', async () => {
  const app = loadApp({ onFetch: standardFetch() });
  app.run(`state.sources = ${JSON.stringify(SOURCES)}; state.results = ${JSON.stringify(SMURFS)}; renderResults();`);
  await app.run(`selectGroup(visibleGroups().find((group) => group.year === 2025), { sourceId: 'redflix' })`);
  app.run('renderResults()');

  const html = app.el('#results').innerHTML;
  const cinejoy = html.match(/<button[^>]*data-provider="cinejoy"[^>]*>/)[0];
  const redflix = html.match(/<button[^>]*data-provider="redflix"[^>]*>/)[0];
  assert.match(cinejoy, /class="chip sm provider-chip"/);
  assert.match(cinejoy, /aria-pressed="false"/);
  assert.match(redflix, /class="chip sm provider-chip on"/);
  assert.match(redflix, /aria-pressed="true"/);
  assert.match(html, /Cinejoy<span class="mut">1<\/span>/);
});

test('the mobile result row narrows to one provider as well', async () => {
  const app = loadApp({ onFetch: standardFetch() });
  app.run(`state.sources = ${JSON.stringify(SOURCES)}; state.mobile.results = buildGroups(${JSON.stringify(SMURFS)});`);
  await app.run('mobileSelect(state.mobile.results[0], { sourceId: "cinevo" })');
  assert.equal(app.resolves().length, 0, 'the 1981 group lives on cinevo, the 2025 group does not');
  assert.match(app.el('#mob-search-hint').textContent, /no Cinevo format/);

  await app.run('mobileSelect(state.mobile.results[0], { sourceId: "redflix" })');
  assert.equal(app.resolves().length, 1);
  assert.equal(app.resolves()[0].body.sourceId, 'redflix');
  assert.equal(app.run('state.mobile.activeSource'), 'redflix');
  assert.match(app.el('#mob-formats').innerHTML, /Redflix/);
});

test('the mobile pane searches, drops the old rows, and can add a format', async () => {
  const pending = deferred();
  let answer = () => pending.promise;
  const app = loadApp({ onFetch: standardFetch({ search: () => answer() }) });
  app.run(`state.sources = ${JSON.stringify(SOURCES)};`);
  await app.run('initMobile()');
  app.el('#mob-q').value = 'smurfs';
  const first = app.run('mobileSearch()');
  pending.resolve(json({ ok: true, results: SMURFS, providerErrors: [] }));
  await first;
  assert.match(app.el('#mob-results').innerHTML, /The Smurfs/);
  assert.match(app.el('#mob-results').innerHTML, /data-mprovider="redflix"/);
  assert.equal(app.run('state.mobile.results.length'), 2);

  // A second search must not show the first answer while it runs…
  const second = deferred();
  answer = () => second.promise;
  app.el('#mob-q').value = 'dune';
  const running = app.run('mobileSearch()');
  assert.doesNotMatch(app.el('#mob-results').innerHTML, /Smurfs/);
  assert.match(app.el('#mob-results').innerHTML, /searching .*dune/);
  second.resolve(json({ ok: true, results: DUNE, providerErrors: [] }));
  await running;
  assert.match(app.el('#mob-results').innerHTML, /Dune: Part Two/);

  // …and a failed search must not leave the old rows either.
  answer = () => json({ ok: false, error: 'no source answered' }, 502);
  app.el('#mob-q').value = 'smurfs';
  await app.run('mobileSearch()');
  assert.doesNotMatch(app.el('#mob-results').innerHTML, /Dune/);
  assert.match(app.el('#mob-results').innerHTML, /search failed — no source answered/);

  // Picking a format still reaches the playlist endpoint.
  answer = () => json({ ok: true, results: DUNE, providerErrors: [] });
  await app.run('mobileSearch()');
  await app.run('mobileSelect(state.mobile.results[0])');
  await app.run('mobileAdd(0)');
  assert.equal(app.calls.filter((call) => call.url === '/api/streams' && call.method === 'POST').length, 1);
});

/* ---------------- 3. “Filter found title” filters ---------------- */

test('“Filter found title” narrows the list instead of selecting the title', () => {
  const app = loadApp({ onFetch: standardFetch() });
  app.run(`state.sources = ${JSON.stringify(SOURCES)}; state.results = ${JSON.stringify([...SMURFS, ...DUNE])}; renderResults();`);
  assert.equal(app.run('visibleGroups().length'), 3);

  const key = app.run('visibleGroups().find((group) => group.year === 1981).key');
  app.run(`applyTitlePick(${JSON.stringify(key)})`);

  assert.equal(app.run('ui.titlePick'), key);
  assert.equal(app.run('visibleGroups().length'), 1);
  assert.match(app.el('#results').innerHTML, /The Smurfs/);
  assert.doesNotMatch(app.el('#results').innerHTML, /Dune: Part Two/);
  assert.match(app.el('#results-count').textContent, /1 of 3 title\(s\)/);
  assert.equal(app.el('#results-title-select').value, key);
  // Filtering must not select: the panel keeps waiting for a card click.
  assert.ok(!app.run('state.selection'));
  assert.doesNotMatch(app.el('#sel-name').textContent, /The Smurfs/);
  // …and the other titles stay reachable from the same box.
  assert.match(app.el('#results-title-select').innerHTML, /Dune: Part Two \(2024\)/);

  // Choosing “All titles” goes back to the whole list.
  app.run('applyTitlePick("")');
  assert.equal(app.run('visibleGroups().length'), 3);
  assert.match(app.el('#results').innerHTML, /Dune: Part Two/);
});

test('the free-text filter and the title pick clear each other', () => {
  const app = loadApp({ onFetch: standardFetch() });
  app.run(`state.sources = ${JSON.stringify(SOURCES)}; state.results = ${JSON.stringify([...SMURFS, ...DUNE])}; renderResults();`);
  const key = app.run('visibleGroups().find((group) => group.year === 1981).key');
  app.run(`applyTitlePick(${JSON.stringify(key)})`);
  assert.equal(app.run('ui.titlePick'), key);

  app.run('applyTitleFilter("dune")');
  assert.equal(app.run('ui.titlePick'), '');
  assert.equal(app.run('ui.titleFilter'), 'dune');
  assert.equal(app.el('#results-title-select').value, '');
  assert.match(app.el('#results').innerHTML, /Dune: Part Two/);
  assert.doesNotMatch(app.el('#results').innerHTML, /The Smurfs/);

  // An empty result set while filtering says so — and mentions no old title.
  app.run('applyTitleFilter("nothing like this")');
  assert.match(app.el('#results').innerHTML, /Nothing matches these filters\./);
});

test('the kind filter narrows the list to movies or series', async () => {
  const app = loadApp({ onFetch: standardFetch() });
  app.run('initFind()');            // the real wiring: the change handlers are registered here
  await tick();
  app.run(`state.results = ${JSON.stringify([...SMURFS, ...DUNE])}; renderResults();`);
  assert.equal(app.run('visibleGroups().length'), 3);

  // (The control's markup — “All / movie / series” — is checked against the real
  // page in scripts/find-panel-smoke.mjs; here the panel's handling is what runs.)
  app.el('#results-kind-filter').value = 'movie';
  fire(app.el('#results-kind-filter'), 'change');
  assert.equal(app.run('ui.kindFilter'), 'movie');
  assert.equal(app.run('visibleGroups().length'), 2, 'the 1981 series is filtered out');
  assert.match(app.el('#results').innerHTML, /Dune: Part Two/);
  assert.doesNotMatch(app.el('#results').innerHTML, /\(1981\)/);
  assert.match(app.el('#results-count').textContent, /2 of 3 title\(s\)/);

  app.el('#results-kind-filter').value = 'series';
  fire(app.el('#results-kind-filter'), 'change');
  assert.equal(app.run('visibleGroups().length'), 1);
  assert.match(app.el('#results').innerHTML, /\(1981\)/);
  assert.doesNotMatch(app.el('#results').innerHTML, /Dune: Part Two/);
  assert.match(app.el('#results-count').textContent, /1 of 3 title\(s\)/);

  app.el('#results-kind-filter').value = '';
  fire(app.el('#results-kind-filter'), 'change');
  assert.equal(app.run('ui.kindFilter'), '');
  assert.equal(app.run('visibleGroups().length'), 3);
  assert.match(app.el('#results-count').textContent, /^3 title\(s\)/);
});

test('a new search and a title pick reset the kind filter too', () => {
  const app = loadApp({ onFetch: standardFetch() });
  app.run(`state.sources = ${JSON.stringify(SOURCES)}; state.results = ${JSON.stringify([...SMURFS, ...DUNE])}; renderResults();`);
  app.run('ui.kindFilter = "series"; renderResults();');
  assert.equal(app.run('visibleGroups().length'), 1);

  // Picking a (movie) title must not leave it hidden by a series-only filter.
  const movie = app.run('state.groups.find((group) => group.year === 2024).key');
  app.run(`applyTitlePick(${JSON.stringify(movie)})`);
  assert.equal(app.run('ui.kindFilter'), '');
  assert.equal(app.el('#results-kind-filter').value, '');
  assert.match(app.el('#results').innerHTML, /Dune: Part Two/);

  app.run('ui.kindFilter = "movie"; renderResults();');
  app.run('beginSearch("smurfs")');
  assert.equal(app.run('ui.kindFilter'), '');
  assert.equal(app.el('#results-kind-filter').value, '');
});

test('picking a title clears a provider filter that would hide it', () => {
  const app = loadApp({ onFetch: standardFetch() });
  app.run(`state.sources = ${JSON.stringify(SOURCES)}; state.results = ${JSON.stringify([...SMURFS, ...DUNE])}; renderResults();`);
  app.el('#results-provider-filter').value = 'cinevo';
  app.run('renderResults()');
  assert.equal(app.run('ui.providerFilter'), 'cinevo');
  assert.equal(app.run('visibleGroups().length'), 1);
  assert.doesNotMatch(app.el('#results').innerHTML, /Dune: Part Two/);

  const key = app.run('state.groups.find((group) => group.year === 2024).key');
  app.run(`applyTitlePick(${JSON.stringify(key)})`);
  assert.equal(app.run('ui.providerFilter'), '');
  assert.equal(app.run('visibleGroups().length'), 1);
  assert.match(app.el('#results').innerHTML, /Dune: Part Two/);
});

test('a series episode is added in Full HD first: 1080p, else the highest below it, a higher one only as a last resort', () => {
  const app = loadApp();
  const pick = (list) => app.run(`seriesPreferredCandidate(${JSON.stringify(list)})?.quality ?? null`);
  assert.equal(pick([{ quality: '4K' }, { quality: '1080p' }, { quality: '720p' }]), '1080p', 'never 4K when 1080p exists');
  assert.equal(pick([{ quality: '2160p' }, { quality: '720p' }, { quality: '480p' }]), '720p', 'no 1080p → the highest below it, not 4K');
  assert.equal(pick([{ quality: '480p' }, { quality: '720p' }]), '720p');
  assert.equal(pick([{ quality: '2160p' }, { quality: '1440p' }]), '1440p', 'only higher ones → the one closest to 1080p');
  assert.equal(pick([{ quality: '1080p', ok: false }, { quality: '720p', ok: true }]), '720p', 'a playable lower format beats an unplayable 1080p');
  assert.equal(pick([{ quality: '1080p', ok: false }]), '1080p', 'an unplayable one is still the last resort');
  assert.equal(pick([{ quality: 'auto' }, { quality: '720p' }]), '720p', 'unknown resolution ranks after a known one');
  assert.equal(pick([{ quality: '1080p', height: 1080 }, { quality: 'FHD', height: 1080 }]), '1080p');
  assert.equal(pick([]), null);
});

test('a selected season resolves every episode in the background, and "+ add season" adds all of them', async () => {
  const resolved = [];
  const created = [];
  const app = loadApp({
    onFetch: (request) => {
      if (request.url.startsWith('/api/find/resolve')) {
        resolved.push(`${request.body.season}:${request.body.episode}`);
        // Episode 3 has 4K + 720p only; the others have 1080p.
        const qualities = request.body.episode === 3 ? ['2160p', '720p'] : ['2160p', '1080p', '720p'];
        return json({ ok: true, candidates: qualities.map((quality) => ({ url: `https://cdn/${request.body.season}/${request.body.episode}/${quality}.mp4`, quality, kind: 'file', ok: true })) });
      }
      if (request.url === '/api/streams') {
        created.push(request.body);
        return json({ ok: true, stream: { id: `s${created.length}`, title: request.body.title } });
      }
      return json({ ok: true });
    },
  });
  // A series selection with one provider entry, and a picker state with two seasons.
  app.run(`
    state.selection = { key: 'tv:the-wire', title: 'The Wire', year: 2002, kind: 'series', activeSource: '', entries: [{ url: 'https://prov/the-wire', sourceId: 'prov', title: 'The Wire', kind: 'series' }] };
    const series = newSeriesState(state.selection);
    series.source = 'tmdb';
    series.seasons = [1, 2].map((season) => ({ season, name: 'Season ' + season, episodes: [1, 2, 3, 4].map((episode) => ({ episode, name: 'Episode ' + episode })) }));
    for (const entry of series.seasons) for (const ep of entry.episodes) series.episodes.set(seriesKey(entry.season, ep.episode), { season: entry.season, episode: ep.episode, name: ep.name, seen: false, selected: false, status: 'idle', candidates: [], error: null, controller: null, open: false });
    state.series = series;
  `);
  // Ticking season 1 starts the background loader for all four episodes.
  app.run("setSeasonSelection(1, true)");
  assert.ok(app.run('Boolean(state.series.loader)'), 'loader running');
  await app.run('state.series.loader');
  assert.deepEqual(resolved.sort(), ['1:1', '1:2', '1:3', '1:4'], 'every episode of the season, nothing of season 2');
  assert.equal(app.run("[...state.series.episodes.values()].filter((g) => g.season === 1 && g.status === 'done' && g.candidates.length).length"), 4);
  assert.equal(app.run("[...state.series.episodes.values()].filter((g) => g.season === 2 && g.status === 'idle').length"), 4);

  // "+ add season" on season 2: resolves it (background loader) and adds all four, 1080p first.
  await app.run('addSeasonBest(2)');
  assert.deepEqual(resolved.filter((key) => key.startsWith('2:')).sort(), ['2:1', '2:2', '2:3', '2:4']);
  assert.equal(created.length, 4, 'four episodes posted');
  assert.deepEqual(created.map((body) => body.title), ['The Wire S02E01', 'The Wire S02E02', 'The Wire S02E03', 'The Wire S02E04']);
  assert.deepEqual(created.map((body) => body.candidate.quality), ['1080p', '1080p', '720p', '1080p'], 'Full HD, else the one below — never 4K');
  assert.deepEqual(created.map((body) => [body.season, body.episode]), [[2, 1], [2, 2], [2, 3], [2, 4]]);
  assert.equal(app.run('state.series.loader'), null, 'loader idle again');
  // Unticking a season drops it from the queue; re-ticking does not re-resolve loaded episodes.
  const before = resolved.length;
  app.run('setSeasonSelection(1, false); setSeasonSelection(1, true)');
  await app.run('state.series.loader || Promise.resolve()');
  assert.equal(resolved.length, before, 'loaded episodes are not resolved again');
});

test('the quality matrix lists an episode in every row it has a format for', () => {
  const app = loadApp();
  const rows = JSON.parse(app.run(`JSON.stringify(seriesMatrixRows([
    { season: 1, episode: 1, candidates: [{ url: 'a', quality: '2160p', ok: true }, { url: 'b', quality: '1080p', ok: true }, { url: 'c', quality: '480p', ok: true }] },
    { season: 1, episode: 2, candidates: [{ url: 'd', quality: '2160p', ok: true }, { url: 'e', quality: '1080p', ok: true }] },
    { season: 1, episode: 3, candidates: [{ url: 'f', quality: '1080p', ok: true }] },
  ]))`));
  const byQuality = Object.fromEntries(rows.map((row) => [row.quality, row.episodes.map((ep) => ep.episode)]));
  assert.deepEqual(byQuality, { '2160p': [1, 2], '1080p': [1, 2, 3], '480p': [1] });
});

test('expanding an HLS master keeps the master URL for separate-audio variants', () => {
  // The Cinezo shape: each quality's playlist is picture-only and the sound
  // is an audio rendition of the master. Picking a quality used to store
  // the variant URL — a silent upstream — so expansion now keeps the
  // master and records the rendition, while muxed variants keep their URL.
  const app = loadApp();
  const master = {
    url: 'https://cdn.example/hls/master.m3u8', quality: '1080p', label: 'source',
    sourceId: 'cinezo', ok: true, headers: { Referer: 'https://cinezo.st/' },
    probe: { video: { codec: 'h264', width: 1920, height: 1080 }, audio: [{ codec: 'aac', channels: 2 }], subtitles: [] },
    variants: [
      { url: 'https://cdn.example/hls/1080/index.m3u8', height: 1080, width: 1920, bandwidth: 6000000, audios: [{ url: 'https://cdn.example/hls/audio/nl.m3u8', name: 'Dutch', language: 'nl', channels: '2' }] },
      { url: 'https://cdn.example/hls/720/index.m3u8', height: 720, width: 1280, bandwidth: 2200000, audios: [{ url: 'https://cdn.example/hls/audio/nl.m3u8', name: 'Dutch', language: 'nl', channels: '2' }] },
    ],
  };
  const muxed = {
    url: 'https://cdn.example/muxed/master.m3u8', quality: '1080p', label: 'source',
    sourceId: 'overlook', ok: true, headers: {},
    probe: { video: { codec: 'h264', width: 1920, height: 1080 }, audio: [{ codec: 'aac', channels: 2 }], subtitles: [] },
    variants: [
      { url: 'https://cdn.example/muxed/1080/index.m3u8', height: 1080, width: 1920, bandwidth: 6000000, audios: [] },
    ],
  };
  const out = JSON.parse(app.run(`JSON.stringify(expandCandidateQualities([${JSON.stringify(master)}, ${JSON.stringify(muxed)}]))`));
  const hd = out.find((c) => c.quality === '1080p' && c.sourceId === 'cinezo');
  const sd = out.find((c) => c.quality === '720p');
  assert.ok(hd && sd, 'both separate-audio qualities survive dedupe (they share the master URL)');
  assert.equal(hd.url, 'https://cdn.example/hls/master.m3u8', 'the upstream stays the master that knows the audio');
  assert.equal(hd.variantUrl, 'https://cdn.example/hls/1080/index.m3u8');
  assert.equal(hd.audios[0].language, 'nl');
  const muxedHd = out.find((c) => c.sourceId === 'overlook');
  assert.equal(muxedHd.url, 'https://cdn.example/muxed/1080/index.m3u8', 'a muxed variant keeps its exact URL');

  // …and the payload posted to /api/streams carries those fields (this is
  // where they used to be dropped on the floor).
  const payload = JSON.parse(app.run(`JSON.stringify(candidatePayload(${JSON.stringify(hd)}, 'cinezo'))`));
  assert.equal(payload.url, 'https://cdn.example/hls/master.m3u8');
  assert.equal(payload.variantUrl, 'https://cdn.example/hls/1080/index.m3u8');
  assert.equal(payload.audioRenditions[0].name, 'Dutch');
});

test('a source the source check switched off is visibly off and no longer searched', async () => {
  // The report: after "Test now" the failing source still looked enabled in
  // the Search tab. It has to read as off, drop out of the ticked set, and stay
  // out of the query the search sends — until the operator ticks it again.
  let sources = [
    { id: 'good', name: 'Good', home: 'https://good.example/', enabled: true },
    { id: 'bad', name: 'Bad', home: 'https://bad.example/', enabled: true },
  ];
  const searches = [];
  const app = loadApp({
    onFetch: (request) => {
      if (request.url.startsWith('/api/sources/check-now')) {
        sources = [
          { id: 'good', name: 'Good', home: 'https://good.example/', enabled: true, health: { ok: true } },
          {
            id: 'bad', name: 'Bad', home: 'https://bad.example/', enabled: false,
            health: { ok: false, autoDisabled: true, message: 'probe failed' },
          },
        ];
        return json({
          ok: true,
          result: { checked: ['good', 'bad'], disabled: ['bad'], failed: [{ sourceId: 'bad', error: 'probe failed' }] },
          sources,
        });
      }
      if (request.url.startsWith('/api/sources/enabled')) {
        const on = request.body.sources[0].enabled;
        sources = sources.map((s) => (s.id === request.body.sources[0].id
          ? { ...s, enabled: on, health: on ? { ok: true } : s.health }
          : s));
        return json({ ok: true, sources });
      }
      if (request.url.startsWith('/api/sources')) return json({ ok: true, sources });
      if (request.url.startsWith('/api/find/search')) {
        searches.push(request.url);
        return json({ ok: true, results: [], providerErrors: [] });
      }
      return json({ ok: true });
    },
  });
  await app.run('loadSources()');
  app.run('wireFind()');
  app.run("state.selectedSources = ['good', 'bad']; renderSourceChips();");
  assert.match(app.el('#source-chips').innerHTML, /class="chip on" data-id="good"/);

  await app.run("testSourcesNow({ currentTarget: { disabled: false, textContent: 'Test now' } })");

  const chips = app.el('#source-chips').innerHTML;
  const bad = chips.match(/<span class="chip([^"]*)" data-id="bad"[^>]*title="([^"]*)"/);
  assert.ok(bad, 'the failing source is still listed');
  assert.match(bad[1], /\boff\b/, 'it is drawn as off, not ticked on');
  assert.doesNotMatch(bad[1], /\bon\b/, 'the tick is gone');
  assert.match(bad[2], /disabled by source check \(no playable stream\)/);
  assert.match(chips, /class="chip on" data-id="good"/, 'a passing source stays ticked');
  assert.deepEqual(JSON.parse(app.run('JSON.stringify(state.selectedSources)')), ['good'],
    'the failing source is no longer ticked');

  // And it is not in the source list the next search asks for.
  app.el('#q').value = 'one battle after another';
  await app.run('doSearch()');
  assert.ok(searches.length >= 1, 'the search went out');
  for (const url of searches) {
    assert.match(url, /sources=good(?:&|$)/);
    assert.doesNotMatch(url, /bad/);
  }

  // Ticking it again asks the server to switch it back on (it cannot be
  // searched while it is disabled), and it is ticked once it is enabled.
  const badChip = { dataset: { id: 'bad' }, closest: () => badChip };
  fire(app.el('#source-chips'), 'click', badChip);
  await tick(); await tick(); await tick();
  assert.ok(app.calls.some((call) => call.url === '/api/sources/enabled'
    && call.body?.sources?.[0]?.id === 'bad' && call.body.sources[0].enabled === true),
  'ticking an off source switches it back on (persisted)');
  assert.match(app.el('#source-chips').innerHTML, /class="chip on" data-id="bad"/,
    'the re-enabled source is ticked again');
  assert.ok(JSON.parse(app.run('JSON.stringify(state.selectedSources)')).includes('bad'));
});

test('"enable all" / "disable all" on the Search tab write the same persisted source enablement as a chip click', async () => {
  // The report: the Search tab buttons only changed the per-session tick, so
  // "enable all" left the sources the source check had switched off out of the
  // search and "disable all" was forgotten on the next page load. They have to
  // be the same setting a source-name click, "Test now" and the schedule change
  // — sources.disabled in config, through POST /api/sources/enabled.
  let sources = [
    { id: 'good', name: 'Good', home: 'https://good.example/', enabled: true, health: { ok: true } },
    { id: 'bad', name: 'Bad', home: 'https://bad.example/', enabled: false, health: { ok: false, autoDisabled: true, message: 'no playable stream' } },
  ];
  const app = loadApp({
    onFetch: (request) => {
      if (request.url.startsWith('/api/sources/enabled')) {
        const wanted = new Map((request.body?.sources || []).map((entry) => [entry.id, entry.enabled]));
        sources = sources.map((s) => (wanted.has(s.id)
          ? { ...s, enabled: wanted.get(s.id), health: wanted.get(s.id) ? { ok: true } : s.health }
          : s));
        return json({ ok: true, sources });
      }
      if (request.url.startsWith('/api/sources')) return json({ ok: true, sources });
      if (request.url.startsWith('/api/find/search')) return json({ ok: true, results: [], providerErrors: [] });
      return json({ ok: true });
    },
  });
  await app.run('loadSources()');
  app.run('wireFind()');
  // The source check switched "bad" off: it is drawn off and is not ticked.
  assert.match(app.el('#source-chips').innerHTML, /class="chip\s+off" data-id="bad"/);
  assert.deepEqual(JSON.parse(app.run('JSON.stringify(state.selectedSources)')), ['good']);

  // "✓ enable all" switches every source back on, for the search and in config.
  fire(app.el('#btn-sources-all'), 'click');
  await tick(); await tick(); await tick();
  const enableAll = app.calls.find((call) => call.url === '/api/sources/enabled' && call.body.sources.every((entry) => entry.enabled));
  assert.ok(enableAll, '"enable all" goes through POST /api/sources/enabled');
  assert.deepEqual(enableAll.body.sources, [
    { id: 'good', enabled: true }, { id: 'bad', enabled: true },
  ], 'it flips every source in one request — the same call a chip click makes');
  assert.match(app.el('#source-chips').innerHTML, /class="chip on" data-id="bad"/, '"bad" is ticked and usable again');
  assert.deepEqual(JSON.parse(app.run('JSON.stringify(state.selectedSources)')), ['good', 'bad']);
  const saved = JSON.parse(app.run("JSON.stringify(JSON.parse(localStorage.getItem('vu-movie.search-state.v2')))"));
  assert.deepEqual(saved.sources, ['good', 'bad'], 'the ticked set is saved with both sources');

  // "✕ disable all" switches them off in config, not merely unticked here.
  app.calls.length = 0;
  fire(app.el('#btn-sources-none'), 'click');
  await tick(); await tick(); await tick();
  const disableAll = app.calls.find((call) => call.url === '/api/sources/enabled' && call.body.sources.every((entry) => entry.enabled === false));
  assert.ok(disableAll, '"disable all" goes through POST /api/sources/enabled too');
  assert.deepEqual(disableAll.body.sources, [
    { id: 'good', enabled: false }, { id: 'bad', enabled: false },
  ]);
  assert.deepEqual(JSON.parse(app.run('JSON.stringify(state.selectedSources)')), [],
    'nothing is ticked after "disable all"');
  assert.match(app.el('#source-chips').innerHTML, /class="chip\s+off" data-id="good"/,
    'a disabled source is drawn off');
});
