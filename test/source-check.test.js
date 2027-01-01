/**
 * Periodic source check — a source only counts as good when it hands out a
 * stream that actually plays; a search page that answers but yields no
 * playable stream disables the source, and it comes back when a stream plays
 * again. A source that errors during a normal search sits out exactly the
 * next one.
 *
 * The verify pipeline (resolve + ffprobe) is replaced with stubs through
 * `registry._setVerifyDepsForTest`: this is a unit test of the criteria, so
 * it must not need Chromium or ffprobe.
 *
 * Runs against a local fake API source and a throwaway config file, so no
 * test touches the network or the operator's real settings. `node --test`
 * gives this file its own process, which is what makes the import-time
 * CONFIG_FILE switch safe.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vu-movie-source-check-'));
const CONFIG = path.join(dir, 'vumovie.json');
fs.writeFileSync(CONFIG, '{}');
process.env.CONFIG_FILE = CONFIG;
delete process.env.SOURCE_CHECK_INTERVAL_MINUTES;

const config = await import('../src/core/config.js');
const registry = await import('../src/scrapers/registry.js');
const sourceCheck = await import('../src/scrapers/source-scheduler.js');

/**
 * A fake API-kind source whose answers the test flips between modes.
 * `state.mode`: 'ok' (search returns a row) | 'empty' (no rows) | 'error'.
 */
async function fakeSource(t, id) {
  const state = { mode: 'ok', hits: 0 };
  const server = createServer((req, res) => {
    if (!req.url.startsWith('/search')) { res.writeHead(404); res.end(); return; }
    state.hits += 1;
    if (state.mode === 'error') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'provider maintenance' }));
      return;
    }
    const items = state.mode === 'ok' ? [{ title: 'The Movie', url: '/watch/1', year: 2024 }] : [];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ results: items }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const home = `http://127.0.0.1:${server.address().port}`;
  const recipe = {
    id, name: id, home,
    search: { kind: 'api', url: `${home}/search?q={query}`, items: 'results', map: { title: 'title', url: 'url' } },
  };
  const current = config.getConfig().scraper.customSources || [];
  config.saveConfig({ scraper: { customSources: [...current, recipe] } });
  registry.loadSources({ force: true });
  t.after(async () => {
    config.saveConfig({ scraper: { customSources: config.getConfig().scraper.customSources.filter((s) => s.id !== id) } });
    config.saveConfig({ sources: { disabled: [], enabled: [] } });
    registry.loadSources({ force: true });
    registry.resetSourceHealth(id);
    registry._setVerifyDepsForTest(null);
    sourceCheck._setTargetsForTest(null);
    sourceCheck.stop();
    await new Promise((resolve) => server.close(resolve));
  });
  return { state, recipe, home };
}

/**
 * Install the verify stubs: a resolved stream exists only when `streams.ok`
 * says so, and ffprobe only finds video when `playable.ok` says so.
 */
function stubVerify({ streams = true, playable = true, error = null, sourceOf = null } = {}) {
  const calls = { resolved: 0, probed: 0 };
  registry._setVerifyDepsForTest({
    resolve: async ({ sourceId }) => {
      calls.resolved += 1;
      if (!streams) return { candidates: [], error };
      return {
        candidates: [{
          url: 'http://cdn.test/movie.mp4',
          sourceId: sourceOf || sourceId,
          kind: 'file',
        }],
      };
    },
    prober: async (candidates) => {
      calls.probed += 1;
      return candidates.map((candidate) => ({
        ...candidate,
        ok: playable,
        probe: playable ? { video: { height: 1080, codec: 'h264' }, audio: [{ codec: 'aac' }] } : null,
        error: playable ? null : (error || 'probe failed (dead mirror, expired token, geo-block or unsupported container)'),
      }));
    },
  });
  return calls;
}

const searchOnly = (id) => registry.searchAll('the movie', {
  sources: [id], includeMoviebox: false, detailed: true,
});

test('the check defaults to every 15 minutes and 0 turns it off', () => {
  assert.equal(config.getConfig().scraper.sourceCheckIntervalMinutes, 15);
  assert.equal(sourceCheck.settings().intervalMinutes, 15);
  assert.equal(sourceCheck.start(), true);
  assert.equal(sourceCheck.status().enabled, true);
  assert.ok(sourceCheck.status().nextRunAt, 'a next run is scheduled');
  sourceCheck.stop();
  assert.equal(sourceCheck.status().nextRunAt, null);

  config.saveConfig({ scraper: { sourceCheckIntervalMinutes: 0 } });
  try {
    assert.equal(sourceCheck.settings().intervalMinutes, 0);
    assert.equal(sourceCheck.start(), false);
    assert.equal(sourceCheck.status().enabled, false);
  } finally {
    config.saveConfig({ scraper: { sourceCheckIntervalMinutes: 15 } });
  }
});

test('a source whose stream does not play is disabled and re-enabled when one plays again', async (t) => {
  const { state } = await fakeSource(t, 'check-empty-test');
  state.mode = 'ok';
  // The search page answers (a row comes back), but nothing behind it plays.
  const broken = stubVerify({ playable: false });

  const first = await sourceCheck.checkNow({ sourceId: 'check-empty-test' });
  assert.deepEqual(first.disabled, ['check-empty-test']);
  assert.equal(registry.healthOf('check-empty-test').autoDisabled, true);
  assert.equal(registry.healthOf('check-empty-test').ok, false);
  assert.ok(broken.resolved > 0, 'the result was resolved');
  assert.ok(broken.probed > 0, 'and its candidate was probed');
  assert.equal(first.details['check-empty-test'].playable, 0);
  assert.match(first.details['check-empty-test'].error, /probe failed|no playable stream/);
  // The verdict is written to config, not just kept in memory: the Search tab
  // reads `enabled` from the registry, so a source that failed the check has
  // to be switched OFF there (what the report asked for).
  assert.equal(registry.listSources().find((s) => s.id === 'check-empty-test').enabled, false,
    'a source without a playable stream is disabled in the registry');
  assert.ok(config.getConfig().sources.disabled.includes('check-empty-test'),
    'the disablement is persisted in config');
  const hitsAfterProbe = state.hits;

  // Search skips it without asking the provider again.
  const skipped = await searchOnly('check-empty-test');
  assert.deepEqual(skipped.results, []);
  assert.deepEqual(skipped.providerErrors, [], 'a disabled source is not part of the search at all');
  assert.equal(state.hits, hitsAfterProbe, 'a disabled source is not searched');

  // A source that returns no rows at all is no better: it stays out of Search
  // (it is already excluded, so the sweep does not report it as newly disabled).
  state.mode = 'empty';
  const none = await sourceCheck.checkNow({ sourceId: 'check-empty-test' });
  assert.deepEqual(none.failed.map((entry) => entry.sourceId), ['check-empty-test']);
  assert.equal(registry.healthOf('check-empty-test').autoDisabled, true);
  assert.deepEqual(none.disabled, []);

  // Now a candidate passes the probe: the source comes back.
  state.mode = 'ok';
  stubVerify({ playable: true });
  const second = await sourceCheck.checkNow({ sourceId: 'check-empty-test' });
  assert.deepEqual(second.reenabled, ['check-empty-test']);
  assert.equal(registry.healthOf('check-empty-test').autoDisabled, false);
  assert.equal(second.details['check-empty-test'].playable, 1);
  assert.equal(registry.listSources().find((s) => s.id === 'check-empty-test').enabled, true,
    'a playable stream enables the source again in the registry');

  const back = await searchOnly('check-empty-test');
  assert.equal(back.results.length, 1);
  assert.equal(back.providerErrors.length, 0);
});

test('a search page that answers is not enough — only a playable stream counts', async (t) => {
  const { state } = await fakeSource(t, 'check-answer-only-test');
  state.mode = 'ok';
  // The site answers its search (and its page), but the candidate never probes
  // — the exact case a "is the website reachable" criterion would wrongly pass.
  const calls = stubVerify({ streams: true, playable: false });
  const outcome = await registry.verifySource('check-answer-only-test', 'the');
  assert.equal(outcome.ok, false);
  assert.equal(outcome.results, 1, 'the search did return a result');
  assert.equal(calls.probed, 1, 'the candidate was actually probed');
  assert.equal(registry.healthOf('check-answer-only-test').ok, false);

  // Candidates handed out by another layer (MovieBox/external) do not count
  // for this source's verdict.
  stubVerify({ streams: true, playable: true, sourceOf: 'moviebox' });
  const borrowed = await registry.verifySource('check-answer-only-test', 'the');
  assert.equal(borrowed.ok, false, 'a stream from another layer is not this source delivering');
  assert.match(borrowed.error, /no stream from this source|no playable stream/);
  assert.equal(registry.healthOf('check-answer-only-test').ok, false);
});

test('a source erroring during a normal search sits out the next search only', async (t) => {
  const { state } = await fakeSource(t, 'check-error-test');
  state.mode = 'error';

  const first = await searchOnly('check-error-test');
  assert.equal(first.providerErrors.length, 1);
  assert.ok(!first.providerErrors[0].skipped, 'the failing search itself is reported as an error');
  assert.equal(registry.healthOf('check-error-test').skipNextSearch, true);

  const hits = state.hits;
  const second = await searchOnly('check-error-test');
  assert.equal(second.providerErrors.length, 1);
  assert.match(second.providerErrors[0].error, /errored on the previous search/);
  assert.equal(state.hits, hits, 'disabled for the next search: the provider is not asked');
  assert.equal(registry.healthOf('check-error-test').skipNextSearch, false, 'the one-search skip is spent');

  // The search after that tries the source again (and re-arms the skip).
  // (The API client retries a 503 once, so count "asked again", not hits.)
  const third = await searchOnly('check-error-test');
  assert.ok(state.hits > hits, 'the third search asks the provider again');
  assert.equal(registry.healthOf('check-error-test').skipNextSearch, true);

  // The re-armed skip still applies to the very next search…
  state.mode = 'ok';
  const fourth = await searchOnly('check-error-test');
  assert.equal(fourth.results.length, 0);
  assert.match(fourth.providerErrors[0].error, /errored on the previous search/);

  // …and the one after that reaches the recovered provider cleanly.
  const fifth = await searchOnly('check-error-test');
  assert.equal(fifth.results.length, 1);
  assert.equal(fifth.providerErrors.length, 0);
  assert.equal(registry.healthOf('check-error-test').skipNextSearch, false);
  assert.equal(registry.healthOf('check-error-test').autoDisabled, false);
});

test('a clean empty search does not disable the source for the next search', async (t) => {
  const { state } = await fakeSource(t, 'check-clean-test');
  state.mode = 'empty';

  const first = await searchOnly('check-clean-test');
  assert.deepEqual(first.providerErrors, []);
  assert.equal(registry.healthOf('check-clean-test').skipNextSearch, false);

  const second = await searchOnly('check-clean-test');
  assert.deepEqual(second.providerErrors, []);
  assert.equal(state.hits, 2, 'both searches actually asked the provider');
});

test('a sweep leaves a source in circuit-breaker cooldown alone', async (t) => {
  const { state } = await fakeSource(t, 'check-cooldown-test');
  state.mode = 'ok';
  stubVerify({ playable: true });
  // Two hard-pattern failures trip the breaker's first real cooldown (60 s).
  registry.noteSourceError('check-cooldown-test', 'captcha challenge');
  registry.noteSourceError('check-cooldown-test', 'captcha challenge');
  assert.equal(registry.isSourceCoolingDown('check-cooldown-test'), true);

  sourceCheck._setTargetsForTest(['check-cooldown-test']);
  const result = await sourceCheck.checkNow();
  assert.deepEqual(result.coolingDown, ['check-cooldown-test']);
  assert.deepEqual(result.checked, []);
  assert.equal(state.hits, 0, 'a cooling-down source is not probed');
  assert.equal(registry.healthOf('check-cooldown-test').autoDisabled, false, 'cooldown alone does not disable');
});

test('a disabled source is tested too: no playable stream leaves it disabled, one enables it', async (t) => {
  const { state } = await fakeSource(t, 'check-disabled-test');
  config.saveConfig({ sources: { disabled: ['check-disabled-test'] } });
  registry.loadSources({ force: true });
  const entry = () => registry.listSources().find((s) => s.id === 'check-disabled-test');
  assert.equal(entry().enabled, false);

  sourceCheck._setTargetsForTest(['check-disabled-test']);
  state.mode = 'ok';
  stubVerify({ playable: false });
  let result = await sourceCheck.checkNow();
  assert.ok(result.checked.includes('check-disabled-test'), 'the disabled source was probed');
  assert.ok(state.hits > 0, 'the provider was actually asked');
  assert.equal(entry().enabled, false, 'no playable stream: still disabled');
  assert.ok(config.getConfig().sources.disabled.includes('check-disabled-test'));
  assert.equal(registry.healthOf('check-disabled-test').autoDisabled, false, 'already disabled: nothing extra to exclude');
  assert.deepEqual(result.reenabled, []);

  // A playable stream switches it back on in config.
  state.mode = 'ok';
  stubVerify({ playable: true });
  result = await sourceCheck.checkNow();
  assert.deepEqual(result.reenabled, ['check-disabled-test']);
  assert.equal(entry().enabled, true, 'a playable stream enables the source');
  assert.ok(!config.getConfig().sources.disabled.includes('check-disabled-test'), 'the enablement is persisted');
  assert.equal(result.details['check-disabled-test'].playable, 1);

  const back = await searchOnly('check-disabled-test');
  assert.equal(back.results.length, 1);
});

test('a failing test now switches the source off everywhere a search reads it', async (t) => {
  await fakeSource(t, 'check-now-off-test');
  stubVerify({ playable: false });
  const result = await sourceCheck.checkNow({ sourceIds: ['check-now-off-test'] });
  assert.deepEqual(result.disabled, ['check-now-off-test']);

  // The registry list is what GET /api/sources (and so the Search tab chips and
  // the dashboard) renders: the source has to read `enabled: false` there.
  assert.equal(registry.listSources().find((s) => s.id === 'check-now-off-test').enabled, false);
  assert.equal(registry.getSource('check-now-off-test').enabled, false);
  assert.ok(config.getConfig().sources.disabled.includes('check-now-off-test'));

  // With it out of the enabled set it is not part of a default search either.
  const everything = await registry.searchAll('the movie', { includeMoviebox: false, detailed: true });
  assert.ok(!everything.results.some((r) => r.sourceId === 'check-now-off-test'));
  assert.ok(!everything.providerErrors.some((e) => e.sourceId === 'check-now-off-test'));

  // Ticking it again (POST /sources/enabled) brings it back, and a passing
  // check keeps it there.
  registry.setSourcesEnabled(['check-now-off-test']);
  assert.equal(registry.listSources().find((s) => s.id === 'check-now-off-test').enabled, true);
  stubVerify({ playable: true });
  const again = await sourceCheck.checkNow({ sourceIds: ['check-now-off-test'] });
  assert.deepEqual(again.failed, []);
  assert.equal(registry.listSources().find((s) => s.id === 'check-now-off-test').enabled, true);
});

test('a manual test of explicit sourceIds only probes those sources', async (t) => {
  await fakeSource(t, 'check-one-test');
  await fakeSource(t, 'check-two-test');
  const calls = stubVerify({ playable: true });
  const result = await sourceCheck.checkNow({ sourceIds: ['check-one-test'] });
  assert.deepEqual(result.checked, ['check-one-test']);
  assert.equal(result.details['check-two-test'], undefined);
  assert.equal(calls.resolved, 1);
  assert.deepEqual(result.failed, []);
});
