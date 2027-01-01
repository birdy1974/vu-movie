/**
 * Search tab "Test now" button — tests the sources the operator ticked the
 * same way the schedule does (a source only passes with a playable stream),
 * reports which ones failed and why, and refreshes the chips.
 *
 * public/*.js are classic browser scripts sharing one global scope, so the
 * real markup and app.js are checked as text — no browser, no network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');

test('the Search tab has a "Test now" button next to "Watcharr watchlist" and names the real criteria', () => {
  assert.match(html, /id="btn-search-test-now"/, 'the button exists in the Search tab');
  assert.ok(html.indexOf('id="btn-search-test-now"') > html.indexOf('id="btn-search-watchlist"'),
    'it sits after the Watcharr watchlist button');
  assert.ok(html.indexOf('id="btn-search-test-now"') < html.indexOf('id="q-moviebox"'),
    'and stays in the same Search action row');
  const button = html.match(/<button[^>]*id="btn-search-test-now"[^>]*>([^<]*)</);
  assert.ok(button, 'the button opens and closes');
  // The tooltip names the criterion; the visible label is "Test now".
  assert.match(button[0].match(/title="([^"]*)"/)?.[1] || '', /playable stream/i,
    'its tooltip states the playable-stream criterion');
  assert.match(button[1], /Test now/, 'the label is the one asked for');
});

test('the button tests the ticked sources and reports pass/fail per source', () => {
  assert.match(app, /\$\('#btn-search-test-now'\)\?\.addEventListener\('click', testSourcesNow\)/,
    'the button is wired to the handler');
  const fn = app.match(/async function testSourcesNow\(event\) \{([\s\S]*?)\n\}/);
  assert.ok(fn, 'testSourcesNow exists');
  assert.match(fn[1], /state\.selectedSources/, 'it uses the ticked sources');
  assert.match(fn[1], /sourceIds: chosen/, 'and sends exactly those ids to the server');
  assert.match(fn[1], /\/api\/sources\/check-now/, 'through the same endpoint the schedule probe uses');
  assert.match(fn[1], /playable stream/, 'the toast states the playable-stream criterion');
  assert.match(fn[1], /loadSources\(\)/, 'the chips are refreshed after the test');
});

test('the dashboard per-source control uses the same stream-based test and wording', () => {
  assert.match(app, /data-source-check="\$\{escapeHtml\(source\.id\)\}"[^>]*>test now</,
    'the dashboard button says "test now" too');
  assert.match(app, /sourceIds: \[sourceId\]/, 'it tests that one source with the stream criteria');
  assert.match(app, /source check \(no playable stream\)/, 'the chip note explains the exclusion');
});
