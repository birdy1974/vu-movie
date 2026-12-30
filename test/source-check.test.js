/**
 * Periodic source check — a source that stops answering leaves Search and
 * comes back when it answers again; a source that errors during a normal
 * search sits out exactly the next one.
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

/** A fake API-kind source whose answers the test flips between modes. */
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
    sourceCheck._setTargetsForTest(null);
    sourceCheck.stop();
    await new Promise((resolve) => server.close(resolve));
  });
  return { state, recipe };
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

test('a source giving no results is disabled by the check and re-enabled when it answers again', async (t) => {
  const { state } = await fakeSource(t, 'check-empty-test');
  state.mode = 'empty';

  const first = await sourceCheck.checkNow({ sourceId: 'check-empty-test' });
  assert.deepEqual(first.disabled, ['check-empty-test']);
  assert.equal(registry.healthOf('check-empty-test').autoDisabled, true);
  const hitsAfterProbe = state.hits;

  // Search skips it without asking the provider again, and says why.
  const skipped = await searchOnly('check-empty-test');
  assert.deepEqual(skipped.results, []);
  assert.equal(skipped.providerErrors.length, 1);
  assert.match(skipped.providerErrors[0].error, /source check found no results/);
  assert.equal(state.hits, hitsAfterProbe, 'an excluded source is not searched');

  state.mode = 'ok';
  const second = await sourceCheck.checkNow({ sourceId: 'check-empty-test' });
  assert.deepEqual(second.reenabled, ['check-empty-test']);
  assert.equal(registry.healthOf('check-empty-test').autoDisabled, false);

  const back = await searchOnly('check-empty-test');
  assert.equal(back.results.length, 1);
  assert.equal(back.providerErrors.length, 0);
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

test('a disabled source is tested too: no result leaves it disabled, a result enables it', async (t) => {
  const { state } = await fakeSource(t, 'check-disabled-test');
  config.saveConfig({ sources: { disabled: ['check-disabled-test'] } });
  registry.loadSources({ force: true });
  const entry = () => registry.listSources().find((s) => s.id === 'check-disabled-test');
  assert.equal(entry().enabled, false);

  sourceCheck._setTargetsForTest(['check-disabled-test']);
  state.mode = 'empty';
  let result = await sourceCheck.checkNow();
  assert.ok(result.checked.includes('check-disabled-test'), 'the disabled source was probed');
  assert.ok(state.hits > 0, 'the provider was actually asked');
  assert.equal(entry().enabled, false, 'no result: still disabled');
  assert.ok(config.getConfig().sources.disabled.includes('check-disabled-test'));
  assert.equal(registry.healthOf('check-disabled-test').autoDisabled, false, 'already disabled: nothing extra to exclude');
  assert.deepEqual(result.reenabled, []);

  state.mode = 'ok';
  result = await sourceCheck.checkNow();
  assert.deepEqual(result.reenabled, ['check-disabled-test']);
  assert.equal(entry().enabled, true, 'a result enables the source');
  assert.ok(!config.getConfig().sources.disabled.includes('check-disabled-test'), 'the enablement is persisted');

  const back = await searchOnly('check-disabled-test');
  assert.equal(back.results.length, 1);
});
