/**
 * The Playlist tab shows a season of a series as ONE line (show · Season N,
 * every episode inside) and moves it as a block. Evaluates the real
 * public/core.js + public/playlist.js in a vm context with a small DOM stub
 * (same trick as test/find-ui.test.js). No browser, no network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
const source = (file) => fs.readFileSync(path.join(ROOT, 'public', file), 'utf8');

function makeElement(selector = '') {
  const classes = new Set();
  return {
    selector, innerHTML: '', textContent: '', value: '', checked: false, disabled: false, dataset: {}, style: {},
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      toggle: (name, on) => { const next = on === undefined ? !classes.has(name) : Boolean(on); if (next) classes.add(name); else classes.delete(name); return next; },
      contains: (name) => classes.has(name),
    },
    setAttribute() {}, getAttribute: () => null, addEventListener() {}, removeEventListener() {},
    closest: () => null, querySelector: () => null, querySelectorAll: () => [],
    appendChild() {}, remove() {},
  };
}

function loadPlaylist(items) {
  const elements = new Map();
  const elementFor = (selector) => { if (!elements.has(selector)) elements.set(selector, makeElement(selector)); return elements.get(selector); };
  const calls = [];
  const document = {
    readyState: 'loading', hidden: false, body: elementFor('body'),
    querySelector: elementFor, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {},
    createElement: () => makeElement(),
  };
  const sandbox = {
    console, document,
    window: { addEventListener() {}, removeEventListener() {}, location: { hash: '', href: 'http://nas:8080/' }, confirm: () => true },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, URL, URLSearchParams, performance,
    fetch: (url, init = {}) => {
      const request = { url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null };
      calls.push(request);
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, items }) });
    },
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(source('core.js'), context, { filename: 'public/core.js' });
  vm.runInContext(source('playlist.js'), context, { filename: 'public/playlist.js' });
  vm.runInContext(`state.playlist = { ...(state.playlist || {}), items: ${JSON.stringify(items)}, templates: [{ id: 'tpl-a', name: 'Box safe' }], summary: { enabled: ${items.filter((i) => i.enabled).length}, total: ${items.length} } };`, context);
  return { run: (code) => vm.runInContext(code, context), el: elementFor, calls };
}

const wire = (episode, enabled = true) => ({
  streamId: `w1${episode}`, title: `The Wire S01E0${episode}`, year: 2002, kind: 'series', season: 1, episode, enabled, templateId: 'tpl-a',
  group: { key: 'season:the wire|2002|s1', show: 'The Wire', season: 1, episode }, sourceId: 'src',
});
const ITEMS = [
  { streamId: 'dune', title: 'Dune', year: 2024, kind: 'movie', enabled: true, group: null },
  wire(1), wire(2, false), wire(3),
  { streamId: 'heat', title: 'Heat', year: 1995, kind: 'movie', enabled: true, group: null },
];

test('lines(): a season is one line, episodes inside; movies keep their place', () => {
  const app = loadPlaylist(ITEMS);
  const lines = JSON.parse(app.run('JSON.stringify(VMPlaylist.lines())'));
  assert.deepEqual(lines.map((line) => line.kind), ['item', 'season', 'item']);
  assert.equal(lines[1].show, 'The Wire');
  assert.equal(lines[1].season, 1);
  assert.equal(lines[1].year, 2002);
  assert.deepEqual(lines[1].items.map((item) => item.streamId), ['w11', 'w12', 'w13']);
});

test('renderTab(): one season row with a season switch, template select and season actions; episodes only when expanded', () => {
  const app = loadPlaylist(ITEMS);
  app.run('VMPlaylist.renderTab()');
  const html = app.el('#playlist-items').innerHTML;
  assert.equal((html.match(/class="pl-row pl-season/g) || []).length, 1, 'one season line');
  assert.equal((html.match(/data-pl-row="/g) || []).length, 3, 'three top-level rows (movie, season, movie)');
  assert.match(html, /The Wire <span class="mut">\(2002\)<\/span> <span class="mut">·<\/span> Season 1/);
  assert.match(html, /3 episodes \(E01–E03\) · 2 of 3 enabled/);
  assert.match(html, /data-pl-season-enabled="season:the wire\|2002\|s1"[^>]*data-indeterminate/, 'partially enabled → indeterminate switch');
  assert.match(html, /data-pl-season-template="season:the wire\|2002\|s1"/);
  assert.match(html, /data-pl-season-remove=/);
  assert.match(html, /data-pl-season-delete=/);
  assert.match(html, /data-pl-season-check="w11,w12,w13"/);
  assert.ok(!html.includes('The Wire S01E02'), 'episodes hidden until expanded');
  assert.match(app.el('#list-summary').textContent, /1 season \(3 episodes\)/);

  // Expand: the episode rows appear nested, without their own order/drag handle.
  app.run("state.playlist.expandedSeasons = new Set(['season:the wire|2002|s1']); VMPlaylist.renderTab()");
  const open = app.el('#playlist-items').innerHTML;
  assert.match(open, /data-pl-episodes="season:the wire\|2002\|s1"/);
  assert.equal((open.match(/data-pl-nested="1"/g) || []).length, 3);
  assert.match(open, /The Wire S01E02/);
  assert.equal((open.match(/data-pl-up="/g) || []).length, 3, 'only the three lines have move buttons');
});

test('moving a season line moves every episode as a block; season routes are called with the group key', async () => {
  const app = loadPlaylist(ITEMS);
  app.run('VMPlaylist.renderTab()');
  await app.run('(async () => { const order = VMPlaylist.lines(); [order[0], order[1]] = [order[1], order[0]]; await VMPlaylist.reorder(order.flatMap((line) => line.kind === "season" ? line.items.map((item) => item.streamId) : [line.id])); })()');
  const put = app.calls.find((call) => call.method === 'PUT' && call.url === '/api/playlist');
  assert.deepEqual([...put.body.streamIds], ['w11', 'w12', 'w13', 'dune', 'heat']);

  await app.run("VMPlaylist.patchSeason('season:the wire|2002|s1', { enabled: false })");
  const patch = app.calls.find((call) => call.method === 'PATCH');
  assert.equal(patch.url, '/api/playlist/groups/season%3Athe%20wire%7C2002%7Cs1');
  assert.deepEqual({ ...patch.body }, { enabled: false });
});
