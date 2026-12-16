import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const core = fs.readFileSync(new URL('../public/core.js', import.meta.url), 'utf8');
const source = fs.readFileSync(new URL('../public/history.js', import.meta.url), 'utf8');

test('the History tab is wired: nav button, page section, script, and a page id the router knows', () => {
  assert.match(html, /<button data-p="hist" title="History">/);
  assert.match(html, /<section id="p-hist" class="hide">/);
  assert.match(html, /<script src="\/history\.js"><\/script>/);
  assert.match(core, /APP_PAGES = \[[^\]]*'hist'[^\]]*\]/);
  for (const view of ['seen', 'played', 'removed', 'all']) assert.match(html, new RegExp(`data-hist-view="${view}"`));
  assert.match(html, /id="btn-list-removed"/, 'the Playlist tab still links to the removed titles');
});

test('history rows: seen / played / removed views, bar and actions', async () => {
  const calls = [];
  const context = {
    window: {}, console,
    $: () => null, $$: () => [],
    escapeHtml: (v) => String(v ?? ''),
    tag: (text, kind = '') => `<span class="tag ${kind}">${text}</span>`,
    api: async (url) => {
      calls.push(url);
      return {
        ok: true, watchedPercent: 75, counts: { titles: 3, seen: 1, played: 1, removed: 1, hidden: 1 },
        rows: [
          { key: 'a', title: 'Heat', year: 1995, kind: 'movie', state: 'in-playlist', watch: { plays: 2, percent: 91, seen: true } },
          { key: 'b', title: 'Thief', year: 1981, kind: 'movie', state: 'removed', removal: { eventId: 'e1', forgotten: false }, watch: { plays: 1, percent: 20, seen: false } },
          { key: 'c', title: 'Ali', year: 2001, kind: 'movie', state: 'gone', watch: null },
        ],
      };
    },
    toast: () => {}, go: async () => {}, ui: { search: {} }, doSearch: () => {},
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  const VMHistory = context.window.VMHistory;
  assert.ok(VMHistory, 'exposes window.VMHistory');
  assert.deepEqual(Object.keys(VMHistory).sort(), ['init', 'refresh', 'render', 'rowsFor', 'setView']);
  assert.equal(VMHistory.rowsFor('seen').length, 0, 'empty before the first load');
  await VMHistory.refresh();
  assert.deepEqual(calls, ['/api/playlist/viewing']);
  assert.deepEqual([...VMHistory.rowsFor('seen')].map((row) => row.title), ['Heat']);
  assert.deepEqual([...VMHistory.rowsFor('played')].map((row) => row.title), ['Thief']);
  assert.deepEqual([...VMHistory.rowsFor('removed')].map((row) => row.title), ['Thief']);
  assert.equal(VMHistory.rowsFor('all').length, 3);
});
