/* vu-movie — the app shell: tab controllers, routing and bootstrap.
 *
 * This file is the last script on the page, so core.js, playlist.js and
 * ffmpeg-editor.js are already loaded. It owns every tab except the three that
 * have their own module:
 *
 *   core.js          helpers, shared `state`, `api()`, `toast()`, modal, copy
 *   playlist.js      the Playlist tab (and the client copy of the playlist)
 *   ffmpeg-editor.js the Transcode + Test tabs (one parameter editor)
 *   app.js           Mobile, Dashboard, Search, Subtitles, Stream, Logs,
 *                    Settings, navigation, health polling and bootstrap
 *
 * Source recipes and their home/mirror links arrive through the existing
 * /api/sources endpoint; GUI state and rendering stay in this plain script.
 */
'use strict';

const SEARCH_STATE_KEY = 'vu-movie.search-state.v2';
const RESULT_VIEW_KEY = 'vu-movie.search-results-view';
const RESULT_SORT_KEY = 'vu-movie.search-results-sort';
const SELECTED_STREAM_KEY = 'vu-movie.selected-stream';
// Set by Stream → “test template” so the Test tab opens on the same stream.
const TEST_SOURCE_KEY = 'vu-movie.test-source';
const FIND_TABS = ['title', 'url', 'browse'];
const RESULT_VIEWS = ['list', 'poster', 'thumbnails'];

const ui = {
  search: { q: '', type: '', tabs: 'title', moviebox: true, includeKnown: false, url: '', urlTitle: '', urlYear: '', urlKind: 'movie', urlSeason: '', urlEpisode: '' },
  resultsView: 'poster',
  resultsSort: 'year-desc',
  titleFilter: '',
  /* Exact-title filter: the key of one group, set by the “Filter found title”
     box. Independent of `titleFilter` (the free-text one) — picking a title
     narrows the list, it never selects or resolves it. */
  titlePick: '',
  providerFilter: '',
  /* “All / movie / series” — filters the cards by their kind. */
  kindFilter: '',
  providers: [],
  selection: null,
  groups: [],
  candidates: [],
  resolving: false,
  seasons: null,
  /* Series picker state (series selections only; movies ignore it). */
  series: null,
};
// The Mobile tab's state lives on the shared `state` object (core.js), because
// every mobile helper — search, formats, add, subtitles — reads it from there.

let searchSeq = 0;
let resolveSeq = 0;
let searchAbort = null;
let resolveAbort = null;
const initialized = new Set();
let currentPage = 'dash';
let healthTimer = null;
let logStream = null;

/* ====================================================================== *
 * routing
 * ====================================================================== */

function pageFromHash() {
  const raw = String(window.location.hash || '').replace(/^#\/?/, '').split('?')[0];
  return APP_PAGES.includes(raw) ? raw : '';
}

async function go(page, { hash = true, force = false } = {}) {
  if (!APP_PAGES.includes(page)) page = 'dash';
  currentPage = page;
  $$('.nav button').forEach((button) => button.classList.toggle('on', button.dataset.p === page));
  APP_PAGES.forEach((name) => $(`#p-${name}`)?.classList.toggle('hide', name !== page));
  document.body.dataset.page = page;
  if (typeof CustomEvent === 'function') document.dispatchEvent(new CustomEvent('vumovie:page', { detail: { page } }));
  if (hash && pageFromHash() !== page) {
    // `hash = page` keeps the back button working without a scroll jump.
    window.location.hash = `#${page}`;
  }
  try {
    await openPage(page, { force });
  } catch (error) {
    toast(error.message, 'err');
  }
}

async function openPage(page, { force = false } = {}) {
  const once = async (name, fn) => {
    if (!initialized.has(name) || force) {
      initialized.add(name);
      try {
        await fn();
      } catch (error) {
        // A failed first load must not lock the tab: forget it so opening the
        // page again retries instead of showing an empty pane for ever.
        initialized.delete(name);
        throw error;
      }
    }
  };
  switch (page) {
    case 'mobile':
      await once('mobile', initMobile);
      refreshMobile();
      break;
    case 'dash':
      loadHealth();
      loadJobs();
      loadStreams();
      await once('dash-sources', loadSources);
      break;
    case 'find':
      await once('find', initFind);
      break;
    case 'subs':
      await once('subs', initSubtitles);
      refreshSubTargets();
      break;
    case 'tpl':
      // Refresh on every visit. A title can be added in Search after this editor
      // was first opened, and its test-source picker must reflect the playlist
      // immediately instead of staying empty until a full page reload.
      await Promise.all([VMPlaylist.load({ silent: false }), loadStreams()]);
      await once('tpl', async () => {
        await VMFfmpegEditor.initLibrary();
        VMFfmpegEditor.wireLibraryTab();
      });
      VMFfmpegEditor.renderLibrary();
      // the editor's own test pane offers the playlist + saved streams as input
      VMFfmpegEditor.renderTestSources(VMFfmpegEditor.libraryEditor);
      break;
    case 'list':
      await VMPlaylist.refresh();
      break;
    case 'hist':
      await once('hist', () => VMHistory.init());
      await VMHistory.refresh();
      break;
    case 'stream':
      await once('stream', initStream);
      await refreshStream();
      break;
    case 'tpl-test':
      await Promise.all([VMPlaylist.load({ silent: false }), loadStreams()]);
      await once('tpl-test', async () => {
        await VMFfmpegEditor.initTestTab();
        wireTestSourcePicker();
        wireTestControls();
      });
      renderTestSourcePicker();
      break;
    case 'logs':
      await once('logs', initLogs);
      loadLogs();
      break;
    case 'set':
      await once('set', initSettings);
      break;
    default:
      break;
  }
}

/* ====================================================================== *
 * dashboard (kept as it was — same cards, same data, new markup)
 * ====================================================================== */

const dot = (value) => (value === true ? 'ok' : value === false ? 'err' : 'warn');

/**
 * `POST /api/streams` with the duplicate question: when the film is already in
 * the playlist through another stream the server answers 409 and the user is
 * asked whether a second copy (another source or quality) is wanted.
 */
async function createStreamChecked(body, opts = {}) {
  try {
    return await api('/api/streams', { ...opts, method: 'POST', body, silent: true });
  } catch (error) {
    if (error?.data?.code !== 'duplicate') {
      if (!opts.silent) toast(`/api/streams: ${error.message}`, 'err');
      throw error;
    }
    const existing = error.data.duplicate?.existing || [];
    const lines = existing.slice(0, 4).map((item) => `  • ${item.title}${item.year ? ` (${item.year})` : ''}${item.sourceId ? ` — source ${item.sourceId}` : ''}${item.enabled === false ? ' (disabled)' : ''}`);
    const ok = window.confirm(`${error.message}.\n\nAlready in the playlist:\n${lines.join('\n')}\n\nAdd this second copy anyway? (Another source or quality of the same film — it shows up as “duplicate” on the Playlist tab, and Watcharr gets the title once.)`);
    if (!ok) throw Object.assign(new Error('not added — already in the playlist'), { data: error.data, cancelled: true });
    return api('/api/streams', { ...opts, method: 'POST', body: { ...body, allowDuplicate: true }, silent: true });
  }
}

/**
 * Is the Watcharr sync on? Drives the "Watcharr watchlist" button in Search
 * and the Watcharr tab of the Discover dialog; refreshed after Settings saves.
 */
async function refreshWatcharrPresence() {
  try {
    const data = await api('/api/watcharr/status', { silent: true });
    state.watcharr = data;
  } catch { state.watcharr = { enabled: false }; }
  const on = Boolean(state.watcharr?.enabled);
  $$('[data-watcharr-only]').forEach((el) => el.classList.toggle('hide', !on));
  return state.watcharr;
}

async function loadHealth() {
  try {
    const h = await api('/api/health', { silent: true });
    state.health = h;
    const hwPending = Boolean(h.hwaccelPending || h.hwaccel?.pending);
    $('#h-ffmpeg').className = `dot ${dot(h.ffmpeg?.ok)}`;
    $('#h-hw').className = `dot ${dot(hwPending ? null : h.hwaccel?.available)}`;
    $('#h-db').className = `dot ${h.postgres ? 'ok' : 'warn'}`;
    $('#h-box').className = `dot ${h.enigma2?.configured ? dot(h.enigma2.ok) : 'warn'}`;
    $('#side-info').innerHTML = `v${escapeHtml(h.version)} · up ${escapeHtml(String(h.uptimeSec))}s<br>`
      + `${escapeHtml(hwPending ? 'hardware self-test running…' : h.hwaccel?.available ? `${h.hwaccel.driver || 'vaapi'} (H.264 enc)` : (h.hwaccel?.reason || 'no hardware accel'))}<br>`
      + `${h.postgres ? 'postgres connected' : 'in-memory store'}`;

    const ffmpegRow = h.ffmpeg?.ok
      ? `${h.ffmpeg.version}${h.ffmpeg.elapsedMs >= 1000 ? ` (${h.ffmpeg.elapsedMs} ms)` : ''}`
      : h.ffmpeg?.pending ? 'checking…'
        : h.ffmpeg?.kind === 'timeout'
          ? `not answering (timeout — retrying automatically; ${h.ffmpeg.error || ''})`
          : `MISSING (${h.ffmpeg?.error || 'not found'})`;

    const cards = [
      {
        title: 'Hardware transcode',
        rows: [
          ['/dev/dri device', hwPending ? 'checking…' : (h.hwaccel?.devicePresent ? 'present' : 'missing'), hwPending ? null : h.hwaccel?.devicePresent],
          ['vaapi', hwPending ? 'self-test running…' : (h.hwaccel?.available ? `yes (variant ${h.hwaccel.fpsVariant})` : (h.hwaccel?.reason || 'unavailable')), hwPending ? null : h.hwaccel?.available],
          ['H.264 encode', h.hwaccel?.h264Encode ? 'yes' : 'unknown', h.hwaccel?.h264Encode],
          ['HEVC encode', h.hwaccel?.hevcEncode ? 'yes' : 'no (decode only)', h.hwaccel?.hevcEncode],
          ['libva driver', h.hwaccel?.libvaDriver || h.hwaccel?.driver || '—', null],
        ],
      },
      {
        title: 'Runtime',
        rows: [
          ['ffmpeg', ffmpegRow, h.ffmpeg?.pending ? null : h.ffmpeg?.ok],
          ['ffprobe', h.ffprobe?.ok ? 'ok' : (h.ffprobe?.pending ? 'checking…' : 'missing'), h.ffprobe?.pending ? null : h.ffprobe?.ok],
          ['chromium', h.browser?.available ? `running (${h.browser.activePages} page)` : (h.browser?.executable ? 'idle, ready' : 'not installed'), Boolean(h.browser?.executable)],
          ['external extractor', h.externalExtractor ? 'configured' : 'not used', null],
          ['node', h.node, null],
        ],
      },
      {
        title: 'Storage & database',
        rows: [
          ['postgres', h.postgres ? 'connected (tables migrated)' : 'memory fallback', h.postgres],
          ['database url', h.db?.lastError ? `error: ${h.db.lastError}` : 'ok', h.db?.lastError ? false : null],
          ['live sessions', String(h.streamSessions?.length ?? 0), null],
        ],
      },
      {
        title: 'VU+ Duo2 (Enigma2)',
        rows: [
          ['configured', h.enigma2?.configured ? 'yes' : 'no (set host in Settings)', h.enigma2?.configured],
          ['reachable', h.enigma2?.message || '—', h.enigma2?.ok === null ? null : h.enigma2?.ok],
          ['model', h.enigma2?.model || '—', null],
          ['last checked', h.enigma2?.checked ? `${h.enigma2.ageMs != null ? Math.round(h.enigma2.ageMs / 1000) : '?'}s ago (on demand only)` : 'never', null],
        ],
      },
    ];
    $('#dash-cards').innerHTML = cards.map((card) => `
      <div class="card">
        <h3>${escapeHtml(card.title)}</h3>
        ${card.rows.map(([key, value, ok]) => `<div class="kv"><span>${escapeHtml(key)}</span>
          <span>${ok === null ? '' : `<i class="dot ${dot(ok)}" style="margin-right:6px"></i>`}${escapeHtml(String(value))}</span></div>`).join('')}
      </div>`).join('');

    renderSessions(h.streamSessions || []);
    const healthById = Object.fromEntries((h.sources || []).map((source) => [source.id, source.health]));
    state.sources.forEach((source) => { source.health = healthById[source.id] || source.health; });
    if (currentPage === 'dash' && state.sources.length) renderSourceHealth();
  } catch (error) {
    const cards = $('#dash-cards');
    if (cards) cards.innerHTML = `<div class="card"><h3>Backend unreachable</h3><div class="meta">${escapeHtml(error.message)}</div></div>`;
  }
}

function renderSessions(sessions) {
  state.sessions = sessions;
  state.sessionsKnown = true;
  const host = $('#dash-sessions');
  if (host) {
    // A preview runs as its own session next to a VLC one (a running pipe
    // cannot change its output), so the row has to say which is which.
    host.innerHTML = sessions.length
      ? sessions.map((s) => `<div class="kv"><span>${escapeHtml(s.streamId)} <span class="mut">${escapeHtml(s.mode || '')}/${escapeHtml(s.encoder || '')}</span>${s.web ? ` ${tag(OUTPUT_LABELS.web || 'web preview', 'alt')}` : ''}</span>
          <span>${s.clients} client(s) · ${s.bytesOut ? fmtBytes(s.bytesOut) : '0'} ${s.stats?.speed ? `· ${escapeHtml(s.stats.speed)}` : ''}</span></div>`).join('')
      : '<div class="meta">none</div>';
  }
  if ($('#st-monitor') && !$('#p-stream')?.classList.contains('hide')) renderStreamMonitor();
  renderMobileSessions();
}

/**
 * The Mobile tab's live sessions. The list is the one renderSessions gets from
 * /api/events every 4 s, so the card follows the relay without polling of its own.
 */
function renderMobileSessions() {
  const host = $('#mob-sessions');
  if (!host) return;
  const count = $('#mob-sessions-count');
  const button = $('#btn-mob-stop-all');
  if (!state.sessionsKnown) {
    host.innerHTML = '<div class="meta">checking…</div>';
    if (count) count.textContent = '';
    if (button) button.disabled = true;
    return;
  }
  const sessions = state.sessions || [];
  if (count) count.textContent = sessions.length ? `· ${sessions.length} running` : '· none running';
  host.innerHTML = sessions.length
    ? sessions.map((s) => {
      const title = VMPlaylist.itemFor(s.streamId)?.title || s.streamId;
      return `<div class="kv"><span>${escapeHtml(title)}${s.web ? ' <span class="mut">(web preview)</span>' : ''}</span><span class="mut">${Number(s.clients) || 0} client(s)</span></div>`;
    }).join('')
    : '<div class="meta">Nothing is playing through the relay.</div>';
  if (button) button.disabled = sessions.length === 0;
}

/** Stop every running relay session. Nothing is kept: the next play of each movie starts from the beginning. */
async function stopAllSessions() {
  const sessions = state.sessionsKnown ? (state.sessions || []) : [];
  if (!sessions.length) return;
  const titles = sessions.map((s) => VMPlaylist.itemFor(s.streamId)?.title || s.streamId);
  const plural = sessions.length === 1 ? 'session' : 'sessions';
  if (!window.confirm(`Stop ${sessions.length} running ${plural}?\n\n${titles.join('\n')}\n\nAnyone watching is disconnected. Nothing is kept, so the next play of each movie starts from the beginning.`)) return;
  const button = $('#btn-mob-stop-all');
  if (button) button.disabled = true;
  try {
    const data = await api('/api/sessions/stop-all', { method: 'POST', body: {}, silent: true });
    const stopped = Number(data.stopped) || 0;
    // The server has just stopped everything: show that now, on the card and the
    // dashboard, rather than waiting for the next /api/events tick.
    renderSessions([]);
    toast(`Stopped ${stopped} ${stopped === 1 ? 'session' : 'sessions'}`, 'ok');
  } catch (error) {
    renderMobileSessions();
    toast(`Could not stop the sessions: ${error.message}`, 'err');
  }
}

function sourceHomeEntries(source) {
  const mirrors = Array.isArray(source?.mirrors) ? source.mirrors : [];
  const candidates = [{ name: source?.name || '', url: source?.home || '' }, ...mirrors.map((mirror) => (
    typeof mirror === 'string' ? { name: '', url: mirror } : mirror || {}
  ))];
  const seen = new Set();
  return candidates.flatMap((candidate) => {
    try {
      const url = new URL(String(candidate.url || candidate.home || ''));
      if (!['http:', 'https:'].includes(url.protocol)) return [];
      const href = url.href;
      const key = href.replace(/\/$/, '').toLowerCase();
      if (!url.hostname || seen.has(key)) return [];
      seen.add(key);
      return [{ href, label: url.hostname.replace(/^www\./i, ''), name: candidate.name || url.hostname }];
    } catch { return []; }
  });
}

/**
 * The ↗ beside a source chip always opens the source's own website (primary
 * homepage) — never a title search for whatever is in the search box.
 * Unsafe/non-http homepages render no link at all.
 */
function sourceHomeOpenLink(source) {
  const entry = sourceHomeEntries(source)[0];
  if (!entry) return '';
  const title = `Open ${source?.name || 'source'} homepage`;
  return `<a class="source-home-open" href="${escapeHtml(entry.href)}" target="_blank" rel="noopener noreferrer"
    aria-label="${escapeHtml(title)}" title="${escapeHtml(title)}">↗</a>`;
}

function sourceLinkButtons(source, className = 'source-open-link') {
  return sourceHomeEntries(source).map((entry) => `<a class="btn sm ghost ${className}" href="${escapeHtml(entry.href)}" target="_blank" rel="noopener noreferrer"
    aria-label="Open ${escapeHtml(source.name)} at ${escapeHtml(entry.label)}" title="${escapeHtml(entry.href)}">${escapeHtml(entry.label)} ↗</a>`).join('');
}

function sourceDirectoryMarkup(source) {
  const entries = sourceHomeEntries(source);
  return `<div class="source-directory-group" data-source-group="${escapeHtml(source.id)}">
    <div class="source-directory-heading"${source.notes ? ` title="${escapeHtml(source.notes)}"` : ''}>
      <span>${escapeHtml(source.name)}</span>${entries.length > 1 ? `<span class="source-directory-count">${entries.length} domains</span>` : ''}
    </div>
    <div class="source-directory-links">${sourceLinkButtons(source, 'source-directory-link') || '<span class="meta">no homepage URL</span>'}</div>
  </div>`;
}

function renderSourceHealth() {
  const host = $('#dash-sources');
  if (host) {
    host.innerHTML = state.sources.map((source) => {
      const health = source.health;
      const badge = !source.enabled
        ? (health?.autoDisabled
          ? tag(`disabled by source check${health.message ? ` — ${health.message}` : ''}`, 'err')
          : tag('disabled', 'warn'))
        : health?.autoDisabled
          ? tag(`auto-disabled${health.message ? ` — ${health.message}` : ''}`, 'err')
          : health?.ok === true ? tag(health.message || 'ok', 'ok')
            : health?.checks ? tag(health.message || 'failing', 'err')
              : tag('unused');
      return `
      <div class="srcrow">
        <div class="srcrow-info"><b>${escapeHtml(source.name)}</b> <span class="mut" style="font-size:11px">${escapeHtml(source.kind || '')}</span></div>
        <div class="srcrow-actions">
          <span>${badge}</span>
          <button class="btn sm ghost" data-source-check="${escapeHtml(source.id)}" title="Test this source now — it passes only when it returns a playable stream; no stream disables it, a stream re-enables it">test now</button>
          <button class="btn sm ghost" data-source-toggle="${escapeHtml(source.id)}" title="${source.enabled ? 'Exclude from Search (saved)' : 'Include in Search again (saved)'}">${source.enabled ? 'disable' : 'enable'}</button>
          <div class="source-health-links">${sourceLinkButtons(source, 'source-health-link')}</div>
        </div>
      </div>`;
    }).join('') || '<div class="meta">no sources</div>';
  }
  if (host) host.dataset.loaded = '1';
  const chips = $('#source-chips');
  if (chips && state.sources.length) renderSourceChips();
}

async function loadJobs() {
  try {
    const { jobs } = await api('/api/jobs?limit=25', { silent: true });
    state.jobs = jobs;
    const host = $('#dash-jobs');
    if (!host) return;
    host.innerHTML = jobs.length ? `<table>
      <thead><tr><th>Job</th><th>Type</th><th>Progress</th><th>State</th><th></th></tr></thead><tbody>
      ${jobs.map((job) => `<tr>
        <td>${escapeHtml(job.title)}<div class="meta">${escapeHtml(job.message || '')}</div></td>
        <td>${tag(job.type, job.type === 'download' ? 'info' : 'alt')}</td>
        <td><div class="bars" style="height:10px">${Array.from({ length: 12 }, (_, i) => `<i style="height:${i < Math.round(job.progress / 8.4) ? 10 : 3}px"></i>`).join('')}</div>
          <div class="meta">${job.progress}%</div></td>
        <td>${tag(job.status, job.status === 'failed' ? 'err' : job.status === 'done' ? 'ok' : job.status === 'running' ? 'info' : '')}</td>
        <td>${job.status === 'running' || job.status === 'queued' ? `<button class="btn sm ghost" data-cancel="${escapeHtml(job.id)}">cancel</button>` : ''}</td>
      </tr>`).join('')}</tbody></table>` : '<div class="meta" style="padding:14px">no jobs</div>';
  } catch { /* the toast from api() is enough */ }
}

async function loadStreams() {
  const { streams } = await api('/api/streams', { silent: true });
  state.streams = streams;
  const count = $('#dash-stream-count');
  if (count) count.textContent = `${streams.length} saved`;
  const host = $('#dash-streams');
  if (host) {
    host.innerHTML = streams.length ? `<table>
      <thead><tr><th>Title</th><th>Source</th><th>Resolution</th><th>Mode</th><th>Created</th><th></th></tr></thead><tbody>
      ${streams.map((stream) => `<tr>
        <td>${escapeHtml(stream.title)}${stream.year ? ` <span class="mut">(${stream.year})</span>` : ''}</td>
        <td>${tag(stream.sourceId || '—')}</td><td>${tag(fmtResolution(stream) || '—', 'ok')}</td>
        <td>${tag(stream.transcode ? 'transcode' : 'copy', stream.transcode ? 'alt' : 'ok')}</td>
        <td class="mut">${fmtTime(stream.createdAt)}</td>
        <td><button class="btn sm" data-open-stream="${escapeHtml(stream.id)}">open</button></td>
      </tr>`).join('')}</tbody></table>` : '<div class="meta" style="padding:14px">no streams yet</div>';
  }
}

/* ====================================================================== *
 * search — sources, grouped results, metadata + formats
 * ====================================================================== */

const LEGACY_BUILTIN_SOURCE_IDS = ['overlook', 'cinevo', 'cinejoy', 'flixhub', 'redflix', 'flex1', 'cinezo'];

async function loadSources() {
  const { sources = [] } = await api('/api/sources');
  state.sources = sources;
  const currentIds = sources.map((source) => source.id);
  const enabledIds = sources.filter((source) => source.enabled).map((source) => source.id);
  if (!state.selectedSources.length) {
    state.selectedSources = enabledIds;
  } else {
    const savedCatalog = Array.isArray(ui.search.sourceIds) ? ui.search.sourceIds : null;
    const wasSelectAll = savedCatalog?.length
      ? savedCatalog.every((id) => state.selectedSources.includes(id))
        && state.selectedSources.every((id) => savedCatalog.includes(id))
      : LEGACY_BUILTIN_SOURCE_IDS.every((id) => state.selectedSources.includes(id));
    const selected = state.selectedSources.filter((id) => currentIds.includes(id));
    // An old v2 preference with every original built-in selected means “all”;
    // include newly installed sources without overriding a saved custom subset.
    state.selectedSources = wasSelectAll
      ? [...new Set([...selected, ...enabledIds])]
      : [...new Set(selected)];
  }
  // A source that was switched off (in config, or by the source check that
  // just ran) must not stay ticked: the chip is drawn off and it is not sent
  // to the search. Ticking it again is what switches it back on.
  state.selectedSources = state.selectedSources.filter((id) => {
    const source = sources.find((entry) => entry.id === id);
    return Boolean(source) && !sourceIsOff(source);
  });
  ui.search.sourceIds = currentIds;
  renderSourceChips();
  renderSourceHealth();
  renderBrowseLinks();
  renderMobileSourceLinks();
  renderMobSourceChips();
}

/**
 * A source counts as off — never searched, chip drawn hollow — when the config
 * says so (a manual disable, or the source check that switched it off) or when
 * the source check excluded it in this process (`health.autoDisabled`).
 */
function sourceIsOff(source) {
  return source?.enabled === false || Boolean(source?.health?.autoDisabled);
}

/** The suffix a chip's tooltip carries: why this source is (not) usable. */
function sourceStateNote(source) {
  if (source?.health?.autoDisabled) return ' — disabled by source check (no playable stream)';
  if (source?.enabled === false) return ' — disabled';
  return source?.health?.ok === false ? ' — failing' : '';
}

/** How many sources are ticked *and* usable — what a search will actually ask. */
function selectedSourceCount(sources, selected) {
  return (sources || []).filter((source) => (selected || []).includes(source.id) && !sourceIsOff(source)).length;
}

function renderSourceChips() {
  const host = $('#source-chips');
  if (!host) return;
  host.innerHTML = state.sources.map((source) => {
    const domains = sourceHomeEntries(source).map((entry) => entry.label).join(', ');
    const details = [source.notes, domains ? `Domains: ${domains}` : ''].filter(Boolean).join(' — ');
    const off = sourceIsOff(source);
    const stateNote = sourceStateNote(source);
    const on = state.selectedSources.includes(source.id) && !off;
    return `<span class="source-chip-option">
      <span class="chip ${on ? 'on' : ''}${off ? ' off' : ''}" data-id="${escapeHtml(source.id)}" role="button" tabindex="0" aria-pressed="${on ? 'true' : 'false'}"
        title="${escapeHtml(details || source.name)}${stateNote}">
        ${escapeHtml(source.name)}${source.mirrors?.length ? ` <small class="chip-count">+${source.mirrors.length}</small>` : ''}${off || source.health?.ok === false ? ' ⚠' : ''}</span>
      ${sourceHomeOpenLink(source)}
    </span>`;
  }).join('') || '<span class="meta">no sources configured</span>';
  const count = $('#sources-count');
  if (count) count.textContent = `${selectedSourceCount(state.sources, state.selectedSources)}/${state.sources.length} selected`;
}

/**
 * "Test now" — test the ticked sources (or every source when none is ticked)
 * the same way the schedule does: a source only passes when it hands out a
 * stream that actually plays. The server disables the ones that do not and
 * re-enables the ones that do; the answer tells us which is which.
 */
async function testSourcesNow(event) {
  const button = event?.currentTarget || $('#btn-search-test-now');
  if (!button || button.disabled) return;
  const chosen = state.selectedSources.length
    ? state.selectedSources
    : state.sources.filter((source) => !sourceIsOff(source)).map((source) => source.id);
  if (!chosen.length) { toast('No sources to test', 'warn'); return; }
  const label = button.textContent;
  button.disabled = true;
  button.textContent = '… testing';
  toast(`Testing ${chosen.length} source${chosen.length === 1 ? '' : 's'} — a source only passes when it returns a playable stream`, 'info', 6000);
  try {
    const data = await api('/api/sources/check-now', { method: 'POST', body: { sourceIds: chosen }, silent: true });
    const result = data.result || {};
    const failed = new Set((result.failed || []).map((entry) => entry.sourceId));
    const passed = (result.checked || []).filter((id) => !failed.has(id));
    const failedNote = (result.failed || []).map((entry) => `${entry.sourceId}: ${entry.error || 'no playable stream'}`);
    if (passed.length && !failedNote.length) {
      toast(`${passed.length} source${passed.length === 1 ? '' : 's'} returned a playable stream`, 'ok', 7000);
    } else if (failedNote.length && !passed.length) {
      toast(`No playable stream from ${failedNote.length} source${failedNote.length === 1 ? '' : 's'} — ${failedNote.join('; ')}`, 'err', 12000);
    } else {
      toast(`${passed.length} source${passed.length === 1 ? '' : 's'} OK${failedNote.length ? `, ${failedNote.length} without a playable stream: ${failedNote.join('; ')}` : ''}`, failedNote.length ? 'warn' : 'ok', 12000);
    }
    await loadSources();
  } catch (error) {
    toast(`Source test failed: ${error?.message || error}`, 'err', 10000);
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

function safeImageUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return ['https:', 'http:'].includes(url.protocol) ? url.href : '';
  } catch { return ''; }
}

function discoveryCardMarkup(item, list) {
  const title = String(item.title || '').trim();
  if (!title) return '';
  const posterUrl = safeImageUrl(item.poster);
  const kind = item.type === 'series' ? 'series' : 'movie';
  const year = Number(item.year) || '';
  const details = [kind === 'series' ? 'Series' : 'Movie', year || ''].filter(Boolean).join(' · ');
  const rating = Number(item.rating) > 0 ? `★ ${Number(item.rating).toFixed(1)}` : '';
  const reason = list === 'for-you' && Number(item.matches) > 0
    ? `Matches ${item.matches} added title${item.matches === 1 ? '' : 's'}`
    : list === 'watchlist' && kind === 'series' ? seriesProgressText(item) : '';
  const overview = String(item.overview || '').trim();
  const known = knownTagMarkup(item.known);
  return `<button type="button" class="discovery-card${item.known ? ' known' : ''}" data-discovery-pick data-title="${escapeHtml(title)}"
      data-kind="${kind}" data-year="${year}" aria-label="Search for ${escapeHtml(title)}">
    ${posterUrl ? `<img class="discovery-poster" src="${escapeHtml(posterUrl)}" alt="" loading="lazy">` : '<span class="discovery-poster placeholder" aria-hidden="true">🎬</span>'}
    <span class="discovery-copy">
      <b>${escapeHtml(title)}</b>
      <span class="meta">${escapeHtml(details)}${rating ? ` · ${escapeHtml(rating)}` : ''}${known ? ` ${known}` : ''}</span>
      ${reason ? `<span class="discovery-reason">${escapeHtml(reason)}</span>` : ''}
      ${overview ? `<span class="discovery-overview">${escapeHtml(overview)}</span>` : ''}
    </span>
    <span class="discovery-select" aria-hidden="true">Search ↗</span>
  </button>`;
}

/**
 * "In playlist" / "Removed on …" — the server's `known` annotation on a search
 * result or Discover title (see playlist/history.js). Empty when unknown.
 */
function knownTagMarkup(known) {
  if (!known?.state) return '';
  const ep = known.season ? ` ${episodeCode(known.season, known.episode)}` : '';
  if (known.state === 'in-playlist') return tag(`in playlist${ep}`, 'info');
  const where = known.source === 'watcharr' ? 'Watcharr' : known.source || 'elsewhere';
  if (known.state === 'seen-elsewhere') {
    const word = String(known.status || '').toUpperCase() === 'DROPPED' ? 'dropped' : 'seen';
    return tag(`${word} (${where})`, 'ok');
  }
  if (known.state === 'tracked-elsewhere') {
    // A show being watched there: say where to continue.
    const next = known.progress?.next;
    const label = next ? `next ${episodeCode(next.season, next.episode)}${next.guessed ? '?' : ''}` : String(known.status || 'tracked').toLowerCase();
    return tag(`${label} (${where})`, 'info');
  }
  const when = known.removedAt ? ` ${String(known.removedAt).slice(0, 10)}` : '';
  return tag(`removed${ep}${when}`, 'warn');
}

/** "S01E04" — the usual episode code; "S01" when only the season is known. */
function episodeCode(season, episode) {
  const s = `S${String(Number(season) || 0).padStart(2, '0')}`;
  return episode ? `${s}E${String(Number(episode)).padStart(2, '0')}` : s;
}

/** "WATCHING in Watcharr · 12 of 60 seen · next S02E01" for a show on the watchlist. */
function seriesProgressText(item) {
  const progress = item.progress || {};
  const status = String(item.status || 'PLANNED').toUpperCase();
  const parts = [`${status === 'WATCHING' ? 'Watching' : status === 'HOLD' ? 'On hold' : 'Planned'} in Watcharr`];
  if (Number(progress.finished) > 0) parts.push(`${progress.finished}${progress.total ? ` of ${progress.total}` : ''} episode${progress.finished === 1 ? '' : 's'} seen`);
  if (progress.next) parts.push(`next ${episodeCode(progress.next.season, progress.next.episode)}${progress.next.guessed ? ' (guessed)' : ''}`);
  else if (progress.complete) parts.push('all episodes seen');
  return parts.join(' · ');
}

/** "3 hidden (already in playlist or removed)" from a search/Discover answer. */
function hiddenKnownText(hidden) {
  const list = Array.isArray(hidden) ? hidden : [];
  if (!list.length) return '';
  const inPlaylist = list.filter((entry) => entry.state === 'in-playlist').length;
  const elsewhere = list.filter((entry) => entry.state === 'seen-elsewhere').length;
  const removed = list.length - inPlaylist - elsewhere;
  const parts = [];
  if (inPlaylist) parts.push(`${inPlaylist} in the playlist`);
  if (removed) parts.push(`${removed} removed earlier`);
  if (elsewhere) parts.push(`${elsewhere} seen in Watcharr`);
  return `${list.length} hidden (${parts.join(', ')})`;
}

function openDiscoveryModal(target = 'find', initialList = 'trending') {
  const watcharrOn = Boolean(state.watcharr?.enabled);
  const bodyMarkup = `<p class="meta discovery-intro">Choose a title to run it through the existing source search. “For you” uses the complete playlist-addition history, including removed or deleted items — never playback history.${watcharrOn ? ' “Watcharr watchlist” is what is PLANNED in your Watcharr, plus the shows you are watching there with the next episode to find.' : ''}</p>
    <div class="tabs discovery-tabs" role="tablist" aria-label="Title lists">
      <button type="button" data-discovery-list="trending" aria-pressed="false">Trending now</button>
      <button type="button" data-discovery-list="top10" aria-pressed="false">Top 10</button>
      <button type="button" data-discovery-list="for-you" aria-pressed="false">For you</button>
      ${watcharrOn || initialList === 'watchlist' ? '<button type="button" data-discovery-list="watchlist" aria-pressed="false">☑ Watcharr watchlist</button>' : ''}
    </div>
    <div class="discovery-controls">
      <label class="discovery-filter">Titles<select id="discovery-type"><option value="all">Movies + series</option><option value="movie">Movies</option><option value="series">Series</option></select></label>
      <label class="discovery-filter" id="discovery-window-filter">Trending<select id="discovery-window"><option value="week">This week</option><option value="day">Today</option></select></label>
      <button type="button" class="btn sm ghost" id="discovery-refresh">↻ Refresh</button>
      <label class="discovery-filter check" title="Titles already in the playlist, or removed from it, are left out of these lists"><input type="checkbox" id="discovery-known"> Show titles I already have</label>
    </div>
    <div id="discovery-summary" class="meta" role="status" aria-live="polite">Loading titles…</div>
    <div id="discovery-results" class="discovery-grid"><div class="meta">Loading…</div></div>`;
  openModal({
    title: 'Discover titles',
    body: bodyMarkup,
    className: 'wide discovery-modal',
    onMount: (body) => mountDiscoveryModal(body, target, initialList),
  });
}

function mountDiscoveryModal(body, target, initialList = 'trending') {
  if (!body) return null;
  let list = initialList;
  let type = 'all';
  let window = 'week';
  let sequence = 0;
  let controller = null;
  const summary = $('#discovery-summary', body);
  const results = $('#discovery-results', body);
  const typeSelect = $('#discovery-type', body);
  const windowSelect = $('#discovery-window', body);
  const windowFilter = $('#discovery-window-filter', body);
  const knownToggle = $('#discovery-known', body);
  let includeKnown = false;

  const renderState = () => {
    $$('[data-discovery-list]', body).forEach((button) => {
      const active = button.dataset.discoveryList === list;
      button.classList.toggle('on', active);
      button.setAttribute('aria-pressed', String(active));
    });
    if (windowFilter) windowFilter.classList.toggle('hide', list !== 'trending');
    // On the watchlist "already have" means in the playlist (an episode of
    // the show counts) or removed from it — being on Watcharr's list itself
    // hides nothing there.
    if (knownToggle) {
      knownToggle.closest('label')?.setAttribute('title', list === 'watchlist'
        ? 'Titles already in the playlist (for a show: any episode of it), or removed from it, are left out of the watchlist'
        : 'Titles already in the playlist, or removed from it, are left out of these lists');
    }
  };

  const showError = (error) => {
    const message = String(error?.message || 'Could not load this list');
    if (/TMDB API key is not configured/i.test(message)) {
      if (summary) summary.innerHTML = 'Add a TMDB API key in Settings → Metadata to load this list. <button type="button" class="btn sm ghost" data-discovery-settings>Open Settings</button>';
    } else if (/Watcharr sync is not enabled/i.test(message)) {
      if (summary) summary.innerHTML = 'Turn on the Watcharr sync in Settings → Watcharr to see your watchlist here. <button type="button" class="btn sm ghost" data-discovery-settings>Open Settings</button>';
    } else if (summary) summary.textContent = message;
    if (results) results.innerHTML = '<div class="meta">No titles loaded.</div>';
  };

  const load = async () => {
    controller?.abort();
    controller = new AbortController();
    const current = ++sequence;
    if (summary) summary.textContent = 'Loading titles…';
    if (results) results.innerHTML = '<div class="meta"><span class="spin"></span> Loading…</div>';
    const params = new URLSearchParams({ type });
    if (list === 'trending') params.set('window', window);
    params.set('limit', list === 'top10' ? '10' : list === 'watchlist' ? '200' : '20');
    if (includeKnown) params.set('includeKnown', 'true');
    try {
      const data = await api(`/api/discovery/${list}?${params}`, { silent: true, signal: controller.signal });
      if (current !== sequence) return;
      const items = Array.isArray(data.items) ? data.items : [];
      const hiddenNote = hiddenKnownText(data.hidden);
      if (list === 'for-you') {
        if (summary) {
          const additions = Number(data.historyCount) || 0;
          const unique = Number(data.uniqueHistoryTitles) || 0;
          summary.textContent = additions
            ? `Based on ${type === 'all' ? 'all ' : ''}${additions} playlist additions${type === 'all' ? '' : ` matching the ${type === 'movie' ? 'movies' : 'series'} filter`} (${unique} distinct titles; removed/deleted titles are retained). No watch history is used.${data.partialFailures ? ` ${data.partialFailures} TMDB lookup(s) unavailable.` : ''}`
            : type === 'all'
              ? 'No playlist additions yet. Add a title to the playlist to build recommendations; later removals and deletions will stay in the history.'
              : `No ${type === 'movie' ? 'movie' : 'series'} additions match this filter. Switch to Movies + series to see all playlist additions.`;
        }
      } else if (summary && list === 'watchlist') {
        const inPlaylist = items.filter((item) => item.known?.state === 'in-playlist').length;
        const watching = items.filter((item) => String(item.status || '').toUpperCase() === 'WATCHING').length;
        const notes = [watching ? `${watching} show${watching === 1 ? '' : 's'} being watched — next episode shown` : '', inPlaylist ? `${inPlaylist} already in the playlist` : ''].filter(Boolean);
        summary.textContent = `Watcharr watchlist · ${items.length} of ${Number(data.total) || items.length} title${(Number(data.total) || items.length) === 1 ? '' : 's'}${notes.length ? ` (${notes.join(', ')})` : ''}${data.fetchedAt ? ` · synced ${String(data.fetchedAt).slice(0, 16).replace('T', ' ')}` : ''}`;
      } else if (summary) {
        summary.textContent = list === 'trending'
          ? `TMDB trending ${window === 'day' ? 'today' : 'this week'} · ${items.length} titles`
          : `TMDB top-rated titles · ${items.length} titles`;
      }
      if (summary && hiddenNote) summary.textContent = `${summary.textContent} · ${hiddenNote}`;
      if (results) {
        results.innerHTML = items.length
          ? items.map((item) => discoveryCardMarkup(item, list)).filter(Boolean).join('')
          : `<div class="meta">${list === 'for-you' && Number(data.historyCount) === 0 ? 'Your playlist-addition history is empty for this filter.' : list === 'watchlist' ? (Number(data.total) > 0 ? `All ${data.total} title${data.total === 1 ? ' is' : 's are'} already in the playlist or removed from it — tick “Show titles I already have” to see them.` : 'Nothing is PLANNED or being watched in Watcharr for this filter.') : 'No titles in this list right now.'}</div>`;
      }
    } catch (error) {
      if (error?.name === 'AbortError' || current !== sequence) return;
      showError(error);
    }
  };

  $$('[data-discovery-list]', body).forEach((button) => button.addEventListener('click', () => {
    list = button.dataset.discoveryList;
    renderState();
    load();
  }));
  typeSelect?.addEventListener('change', () => { type = typeSelect.value; load(); });
  windowSelect?.addEventListener('change', () => { window = windowSelect.value; load(); });
  knownToggle?.addEventListener('change', () => { includeKnown = knownToggle.checked; load(); });
  $('#discovery-refresh', body)?.addEventListener('click', load);
  body.addEventListener('click', (event) => {
    const settings = event.target.closest('[data-discovery-settings]');
    if (settings) { closeModal(); go('set'); return; }
    const choice = event.target.closest('[data-discovery-pick]');
    if (!choice) return;
    const title = choice.dataset.title || '';
    if (target === 'mobile') {
      if ($('#mob-q')) $('#mob-q').value = title;
      if ($('#mob-type')) $('#mob-type').value = choice.dataset.kind === 'series' ? 'series' : 'movie';
      renderMobSourceChips();
      closeModal();
      mobileSearch();
    } else {
      if ($('#q')) $('#q').value = title;
      if ($('#q-type')) $('#q-type').value = choice.dataset.kind === 'series' ? 'series' : 'movie';
      renderSourceChips();
      closeModal();
      doSearch();
    }
  });
  renderState();
  load();
  return () => { sequence += 1; controller?.abort(); };
}

function initFind() {
  setFindTab(readStoredJson(SEARCH_STATE_KEY)?.tabs || 'title', false);
  const stored = readStoredJson(SEARCH_STATE_KEY) || {};
  ui.search = { ...ui.search, ...stored };
  if (Array.isArray(stored.sources) && stored.sources.length) state.selectedSources = stored.sources;
  ui.resultsView = RESULT_VIEWS.includes(readStoredText(RESULT_VIEW_KEY)) ? readStoredText(RESULT_VIEW_KEY) : 'poster';
  ui.resultsSort = readStoredText(RESULT_SORT_KEY) || 'year-desc';
  if ($('#q')) $('#q').value = ui.search.q || '';
  if ($('#q-type')) $('#q-type').value = ui.search.type || '';
  if ($('#q-moviebox')) $('#q-moviebox').checked = ui.search.moviebox !== false;
  for (const [id, key] of [['u-url', 'url'], ['u-title', 'urlTitle'], ['u-year', 'urlYear'], ['u-season', 'urlSeason'], ['u-episode', 'urlEpisode']]) {
    if ($(`#${id}`)) $(`#${id}`).value = ui.search[key] || '';
  }
  if ($('#u-kind')) $('#u-kind').value = ui.search.urlKind || 'movie';
  $('#results-sort').value = ui.resultsSort;
  updateResultsViewButtons();
  renderBrowseLinks();
  loadSources().catch((error) => toast(error.message, 'err'));
  wireFind();
  wireScrollFabs();
}

/**
 * Floating ↑ / ↓ buttons on the Search tab. Shown only while the page is
 * actually taller than the window (a long result list, or the selected
 * title's formats below it); the button for the end you are already at is
 * disabled rather than hidden, so the pair never jumps around.
 */
function wireScrollFabs() {
  const host = $('#find-scroll-fabs');
  if (!host || host.dataset.wired) return;
  host.dataset.wired = '1';
  const root = document.scrollingElement || document.documentElement;
  const update = () => {
    if (currentPage !== 'find') { host.classList.add('hide'); return; }
    const scrollable = root.scrollHeight - window.innerHeight > 160;
    host.classList.toggle('hide', !scrollable);
    if (!scrollable) return;
    const top = root.scrollTop <= 8;
    const bottom = root.scrollTop + window.innerHeight >= root.scrollHeight - 8;
    $('[data-scroll="top"]', host).disabled = top;
    $('[data-scroll="bottom"]', host).disabled = bottom;
  };
  host.addEventListener('click', (event) => {
    const button = event.target.closest('[data-scroll]');
    if (!button) return;
    const top = button.dataset.scroll === 'top' ? 0 : root.scrollHeight;
    window.scrollTo({ top, behavior: 'smooth' });
  });
  let pending = null;
  const frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
  const schedule = () => {
    if (pending) return;
    pending = frame(() => { pending = null; update(); });
  };
  window.addEventListener('scroll', schedule, { passive: true });
  window.addEventListener('resize', schedule);
  // Results, formats and episode lists change the page height without any
  // scroll or resize event.
  if (typeof ResizeObserver === 'function') new ResizeObserver(schedule).observe(document.body);
  document.addEventListener('vumovie:page', schedule);
  schedule();
}

function saveSearchState() {
  ui.search.sources = state.selectedSources;
  ui.search.sourceIds = state.sources.map((source) => source.id);
  writeStoredText(SEARCH_STATE_KEY, JSON.stringify(ui.search));
}

function setFindTab(tab, persist = true) {
  if (!FIND_TABS.includes(tab)) return;
  ui.search.tabs = tab;
  $$('#find-tabs button').forEach((button) => button.classList.toggle('on', button.dataset.t === tab));
  FIND_TABS.forEach((name) => $(`#tab-${name}`)?.classList.toggle('hide', name !== tab));
  if (persist) saveSearchState();
}

function renderBrowseLinks() {
  const host = $('#browse-links');
  if (host) {
    host.innerHTML = state.sources.map(sourceDirectoryMarkup).join('')
      || '<div class="meta">no sources configured</div>';
  }
  renderMobileSourceLinks();
}

function renderMobileSourceLinks() {
  const host = $('#mob-source-links');
  if (!host) return;
  host.innerHTML = state.sources.map(sourceDirectoryMarkup).join('')
    || '<div class="meta">no sources configured</div>';
}

/**
 * Reset the panel *before* the request goes out.
 *
 * A fan-out search takes seconds per provider, and the previous answer used to
 * stay on screen the whole time — so right after pressing Search the list still
 * showed the old query's titles, and its selection and formats stayed below it.
 * Everything the previous search produced is dropped here (cards, counts,
 * filters, the selected title and its formats) and the panel says what is
 * running instead.
 */
function beginSearch(query) {
  state.searching = { query, sources: state.selectedSources.length || state.sources.length || 0 };
  state.searchError = null;
  state.searched = false;
  state.results = [];
  state.groups = [];
  state.hiddenKnown = [];
  state.providerErrors = [];
  ui.titleFilter = '';
  ui.titlePick = '';
  ui.providerFilter = '';
  ui.kindFilter = '';
  if ($('#results-title-filter')) $('#results-title-filter').value = '';
  clearSelection();
  renderFindErrors([]);
  renderResults();
}

async function doSearch() {
  const q = ($('#q')?.value || '').trim();
  if (!q) {
    toast('Type a title first', 'warn');
    return;
  }
  ui.search.q = q;
  ui.search.type = $('#q-type')?.value || '';
  ui.search.moviebox = $('#q-moviebox')?.checked !== false;
  saveSearchState();
  searchAbort?.abort();
  searchAbort = new AbortController();
  const seq = ++searchSeq;
  const hint = $('#find-hint');
  if (hint) hint.textContent = `searching ${state.selectedSources.length || state.sources.length || 0} source(s)…`;
  beginSearch(q);
  $('#btn-search').disabled = true;
  try {
    const params = new URLSearchParams({ q });
    if (ui.search.type) params.set('type', ui.search.type);
    if (state.selectedSources.length && state.selectedSources.length !== state.sources.length) params.set('sources', state.selectedSources.join(','));
    params.set('moviebox', ui.search.moviebox ? 'true' : 'false');
    if (ui.search.includeKnown) params.set('includeKnown', 'true');
    const data = await searchProgressively(params, { seq, hint });
    if (seq !== searchSeq) return;
    state.searching = null;
    state.searchError = null;
    state.searched = true;
    state.results = data.results || [];
    state.hiddenKnown = data.hidden || [];
    state.providerErrors = data.providerErrors || [];
    renderFindErrors(state.providerErrors);
    renderResults();
    if (hint) hint.textContent = `${state.results.length} result(s) on ${new Set(state.results.map((r) => r.sourceId)).size} provider(s)`;
    renderHiddenKnown();
    renderBrowseLinks();
  } catch (error) {
    // An aborted search was replaced by a newer one: it owns the panel now.
    if (error.name !== 'AbortError' && seq === searchSeq) {
      state.searching = null;
      state.searchError = error.message;
      renderFindErrors([{ sourceId: '', error: error.message }]);
      if (hint) hint.textContent = '';
      renderResults();
    }
  } finally {
    if (seq === searchSeq) $('#btn-search').disabled = false;
  }
}

/**
 * Run the search as a stream: every provider's hits are listed the moment
 * that provider answers, so the first cards appear after a second or two
 * instead of after the slowest site. Resolves with the final merged answer
 * (what GET /api/find/search returns), or falls back to that plain request
 * when the browser cannot read the stream.
 */
function searchProgressively(params, { seq, hint }) {
  return new Promise((resolve, reject) => {
    const answered = new Set();
    const partialErrors = [];
    let finished = false;
    const finish = (fn) => { if (!finished) { finished = true; fn(); } };
    const stream = apiSse(`/api/find/search/stream?${params}`, null, {
      source: (event) => {
        if (seq !== searchSeq || finished) return;
        answered.add(event.sourceId);
        if (event.error?.error) partialErrors.push(event.error);
        if (event.results?.length) {
          state.results = [...(state.results || []), ...event.results];
          renderResults();
        }
        renderFindErrors(partialErrors);
        if (state.searching) state.searching.pending = event.pending;
        if (hint) {
          const total = answered.size + (Number(event.pending) || 0);
          hint.textContent = `${state.results.length} result(s) so far · ${answered.size} of ${total} source(s) answered${event.pending ? `, ${event.pending} still searching…` : ''}`;
        }
      },
      done: (data) => finish(() => resolve(data)),
      error: (data) => finish(() => reject(new Error(data?.error || 'search failed'))),
      onError: (error) => finish(() => {
        // A proxy that cannot stream events: do the plain request instead.
        if (error?.name === 'AbortError') { reject(error); return; }
        api(`/api/find/search?${params}`, { silent: true, signal: searchAbort.signal }).then(resolve, reject);
      }),
      onEnd: () => finish(() => {
        if (searchAbort.signal.aborted) reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        else api(`/api/find/search?${params}`, { silent: true, signal: searchAbort.signal }).then(resolve, reject);
      }),
    }, { method: 'GET', signal: searchAbort.signal });
    searchAbort.signal.addEventListener('abort', () => {
      stream.abort();
      finish(() => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }, { once: true });
  });
}

/**
 * The "N hidden (already in playlist / removed)" line under the Find
 * results, with the switch that shows them again. Movies already in the
 * playlist, or removed from it, are left out by the server unless asked.
 */
function renderHiddenKnown() {
  const host = $('#find-known');
  if (!host) return;
  const note = hiddenKnownText(state.hiddenKnown);
  if (!note && !ui.search.includeKnown) { host.innerHTML = ''; host.classList.add('hide'); return; }
  host.classList.remove('hide');
  host.innerHTML = ui.search.includeKnown
    ? `Titles already in the playlist, or removed from it, are shown and tagged. <button type="button" class="btn sm ghost" data-known-toggle>Hide them again</button>`
    : `${escapeHtml(note)} — already in the playlist or removed from it. <button type="button" class="btn sm ghost" data-known-toggle>Show them</button>`;
  $('[data-known-toggle]', host)?.addEventListener('click', () => {
    ui.search.includeKnown = !ui.search.includeKnown;
    doSearch();
  });
}

function renderFindErrors(providerErrors) {
  const host = $('#find-errors');
  if (!host) return;
  const rows = (providerErrors || []).filter((entry) => entry?.error);
  host.classList.toggle('hide', !rows.length);
  host.innerHTML = rows.map((entry) => `<div class="errline">${tag(entry.sourceId || 'source', 'err')} ${escapeHtml(entry.error)}</div>`).join('');
}

/* ---------------- grouping ---------------- */

const titleKey = (value) => String(value || '')
  .toLowerCase()
  .normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/\(\s*(19|20)\d{2}\s*\)/g, '')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

/** The same movie found on several providers becomes one group (title + year + kind). */
function buildGroups(results) {
  const groups = new Map();
  for (const result of results) {
    if (!result || !result.url) continue;
    const key = `${titleKey(result.title)}|${result.year || ''}|${result.kind || 'movie'}`;
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        title: result.title,
        year: result.year || null,
        kind: result.kind || 'movie',
        poster: result.poster || '',
        entries: [],
      });
    }
    const group = groups.get(key);
    group.poster = group.poster || result.poster || '';
    group.entries.push(result);
  }
  return [...groups.values()];
}

/**
 * Narrow the list of title cards.
 *
 * Three independent filters: the exact title picked in “Filter found title”
 * (`ui.titlePick`, a group key), the free-text `ui.titleFilter`, the provider
 * filter and the “All / movie / series” kind filter. Filtering only decides what
 * is *listed* — nothing is selected or resolved by filtering.
 */
function visibleGroups() {
  const pick = ui.titlePick;
  const filter = titleKey(ui.titleFilter);
  const provider = ui.providerFilter;
  const kind = ui.kindFilter;
  let groups = state.groups || [];
  if (pick) groups = groups.filter((group) => group.key === pick);
  if (filter) groups = groups.filter((group) => titleKey(group.title).includes(filter));
  if (kind) groups = groups.filter((group) => (group.kind || 'movie') === kind);
  if (provider) groups = groups.map((group) => ({ ...group, entries: group.entries.filter((entry) => entry.sourceId === provider) })).filter((group) => group.entries.length);
  const sort = ui.resultsSort;
  const year = (group) => Number(group.year) || 0;
  return [...groups].sort((a, b) => {
    if (sort === 'year-asc') return year(a) - year(b) || a.title.localeCompare(b.title);
    if (sort === 'title') return a.title.localeCompare(b.title);
    if (sort === 'providers') return b.entries.length - a.entries.length || year(b) - year(a);
    return year(b) - year(a) || a.title.localeCompare(b.title);
  });
}

function isSelectedGroup(group) {
  return Boolean(state.selection?.key && state.selection.key === group.key);
}

/** “Dune: Part Two (2024)” — the label every list, chip and select uses. */
function titleText(group) {
  return `${group.title}${group.year ? ` (${group.year})` : ''}`;
}

/** The free-text title filter. Typing here drops an exact title pick. */
function applyTitleFilter(value) {
  ui.titleFilter = String(value ?? '');
  ui.titlePick = '';
  if ($('#results-title-select')) $('#results-title-select').value = '';
  renderResults();
}

/**
 * The “Filter found title” box narrows the list to one title.
 *
 * It used to call selectGroup(), i.e. pick a title and resolve its formats at
 * once — which is what the cards are for. Choosing here now only filters, and
 * it clears the other two filters so the title that was just chosen cannot be
 * filtered away again.
 */
function applyTitlePick(key) {
  ui.titlePick = String(key || '');
  ui.titleFilter = '';
  ui.providerFilter = '';
  ui.kindFilter = '';
  if ($('#results-title-filter')) $('#results-title-filter').value = '';
  if ($('#results-provider-filter')) $('#results-provider-filter').value = '';
  if ($('#results-kind-filter')) $('#results-kind-filter').value = '';
  renderResults();
}

/** What the empty result area says — never the previous answer. */
function emptyResultsMessage() {
  if (state.searching) return `searching “${escapeHtml(state.searching.query)}” on ${state.searching.sources} source(s)…`;
  if (state.searchError) return `search failed — ${escapeHtml(state.searchError)}`;
  if ((state.results || []).length) return 'Nothing matches these filters.';
  if (state.searched) return 'No results. Open a site in the Browse tab, or paste the player URL in the Paste URL tab.';
  return 'No search yet.';
}

/**
 * One chip per provider, plus “all providers” where the panel needs the way
 * back. The chip is the click target that resolves a single provider; the card
 * or the panel around it resolves every provider.
 */
function providerChipsMarkup(group, { activeSource = '', attr = 'data-provider', all = false, allLabel = 'all providers' } = {}) {
  const ids = [...new Set(group.entries.map((entry) => entry.sourceId))];
  if (!ids.length) return '';
  const chip = (value, label, count, active) => `<button type="button" class="chip sm provider-chip${active ? ' on' : ''}" ${attr}="${escapeHtml(value)}" aria-pressed="${active ? 'true' : 'false'}" title="${escapeHtml(value ? `Resolve only the formats ${label} has for this title` : 'Resolve the formats of every provider on this title')}">${escapeHtml(label)}<span class="mut">${count}</span></button>`;
  const chips = ids.map((id) => chip(id, sourceName(id), group.entries.filter((entry) => entry.sourceId === id).length, activeSource === id));
  if (all) chips.unshift(chip('', allLabel, group.entries.length, !activeSource));
  return chips.join('');
}

function renderResults() {
  const host = $('#results');
  if (!host) return;
  state.groups = buildGroups(state.results || []);
  // Re-sync the two filter controls *before* the list is computed: a provider
  // filter left over from the previous search (or a picked title that is no
  // longer in the results) must not be applied one render late.
  const providerSelect = $('#results-provider-filter');
  if (providerSelect) {
    const ids = [...new Set((state.results || []).map((result) => result.sourceId))];
    const previous = providerSelect.value;
    providerSelect.innerHTML = `<option value="">All providers</option>${ids.map((id) => `<option value="${escapeHtml(id)}">${escapeHtml(sourceName(id))}</option>`).join('')}`;
    providerSelect.value = ids.includes(previous) ? previous : '';
    ui.providerFilter = providerSelect.value;
  }
  const titleSelect = $('#results-title-select');
  if (titleSelect) {
    // Every found title stays selectable, also while the list is filtered: the
    // box is the way out of — and between — single-title views.
    titleSelect.innerHTML = `<option value="">All titles</option>${(state.groups || []).map((group) => `<option value="${escapeHtml(group.key)}">${escapeHtml(titleText(group))} — ${group.entries.length} provider(s)</option>`).join('')}`;
    const known = (state.groups || []).some((group) => group.key === ui.titlePick);
    ui.titlePick = known ? ui.titlePick : '';
    titleSelect.value = ui.titlePick;
  }
  // The kind filter's options are static (all/movie/series); just keep the
  // control on the value the panel is filtering by.
  if ($('#results-kind-filter')) $('#results-kind-filter').value = ui.kindFilter;
  const groups = visibleGroups();
  const total = (state.groups || []).length;
  const filtered = Boolean(ui.titlePick || ui.titleFilter || ui.providerFilter || ui.kindFilter);
  host.className = `results results-${ui.resultsView}`;
  // While a search runs the panel is empty on purpose; tell assistive tech the
  // area is busy instead of letting it read out the previous answer.
  host.setAttribute('aria-busy', state.searching ? 'true' : 'false');
  const count = $('#results-count');
  if (count) {
    const providers = new Set((state.results || []).map((result) => result.sourceId));
    if (state.searching) count.textContent = state.results?.length ? `searching… ${total} title(s) so far` : 'searching…';
    else if (!state.results?.length) count.textContent = '';
    else count.textContent = `${filtered ? `${groups.length} of ${total}` : total} title(s) · ${state.results.length} hit(s) · ${providers.size} provider(s)`;
  }
  if (!groups.length) {
    host.innerHTML = `<div class="meta">${emptyResultsMessage()}</div>`;
    return;
  }
  host.innerHTML = groups.map((group) => resultGroupMarkup(group)).join('');
  $$('[data-group]', host).forEach((card) => {
    const group = groups.find((candidate) => candidate.key === card.dataset.group);
    const open = () => selectGroup(group);
    card.addEventListener('click', (event) => {
      if (event.target.closest('a,button')) return;
      open();
    });
    card.addEventListener('keydown', (event) => {
      // Enter/Space on a provider chip belongs to the chip, not to the card.
      if (event.target.closest('a,button')) return;
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(); }
    });
    card.querySelector('[data-open-meta]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      openSearchMetadata(group);
    });
    card.querySelector('[data-open-formats]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      selectGroup(group);
    });
    card.querySelector('[data-preview-group]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      previewGroup(group, e.currentTarget);
    });
  });
}

function sourceName(id) {
  if (id === 'moviebox') return 'MovieBox';
  return state.sources.find((source) => source.id === id)?.name || id || '—';
}

function resultGroupMarkup(group) {
  const activeSource = isSelectedGroup(group) ? (state.selection?.activeSource || '') : '';
  const meta = group.entries.map((entry) => entry.releaseDate || '').filter(Boolean)[0];
  const rating = group.entries.map((entry) => Number(entry.rating)).filter((value) => value > 0).sort((a, b) => b - a)[0];
  const genres = group.entries.flatMap((entry) => (Array.isArray(entry.genres) ? entry.genres : [])).slice(0, 3);
  const description = group.entries.map((entry) => entry.description).find(Boolean);
  const poster = group.poster || group.entries.map((entry) => entry.poster).find(Boolean) || '';
  return `<article class="result-card${isSelectedGroup(group) ? ' selected' : ''}" data-group="${escapeHtml(group.key)}" tabindex="0" role="button">
    <div class="poster small">${poster ? `<img src="${escapeHtml(poster)}" alt="" loading="lazy" onerror="this.remove()">` : '<b>—</b>'}</div>
    <div class="result-body">
      <div class="result-title">${escapeHtml(group.title)}${group.year ? ` <span class="mut">(${group.year})</span>` : ''}</div>
      <div class="result-meta">
        ${tag(group.kind || 'movie', group.kind === 'series' ? 'alt' : '')}
        ${knownTagMarkup(group.entries.map((entry) => entry.known).find(Boolean))}
        ${rating ? tag(`★ ${rating.toFixed(1)}`, 'ok') : ''}
        ${meta ? tag(String(meta).slice(0, 10)) : ''}
        ${genres.map((genre) => tag(genre)).join('')}
      </div>
      ${description ? `<p class="result-desc">${escapeHtml(String(description).slice(0, 260))}${String(description).length > 260 ? '…' : ''}</p>` : ''}
      <div class="result-providers">${providerChipsMarkup(group, { activeSource })}</div>
    </div>
    <div class="result-actions">
      <span class="tag info">${group.entries.length} format(s)</span>
      <button type="button" class="btn sm ghost" data-preview-group title="Preview in the browser without adding to the playlist">▶ preview</button>
      <button class="btn sm ghost" data-open-meta title="show TMDB/IMDb metadata">ⓘ meta</button>
      <button class="btn sm pri" data-open-formats>formats &amp; metadata</button>
    </div>
  </article>`;
}

/* ---------------- search-result preview (ephemeral stream + web player) ----------------
 *
 * The ▶ preview button on a result card resolves the title's providers in a
 * race, takes the preferred playable format (Full HD first, see
 * seriesPreferredCandidate) of the first provider that answers with one, and plays it in the preview web player — without touching the
 * playlist. The backing stream is ephemeral (never listed, no subtitle or
 * bouquet chores) and is deleted when the player modal closes.
 */

/** First episode of the first listed season — what a series preview plays. */
async function previewSeriesEpisode(group) {
  try {
    const params = new URLSearchParams({ title: group.title || '' });
    if (group.year) params.set('year', String(group.year));
    const data = await api(`/api/find/series?${params}`, { silent: true });
    const seasons = Array.isArray(data.seasons) ? data.seasons : [];
    const first = seasons.map((entry) => ({
      season: Number(entry.season),
      episode: (entry.episodes || []).map((ep) => Number(ep.episode)).filter((n) => n > 0).sort((a, b) => a - b)[0],
    })).filter((entry) => entry.season > 0 && entry.episode).sort((a, b) => a.season - b.season)[0];
    if (first) return { season: first.season, episode: first.episode };
  } catch { /* fall through to S1E1 */ }
  return { season: 1, episode: 1 };
}

async function previewGroup(group, button = null) {
  if (!group?.entries?.length) return;
  const label = button?.innerHTML;
  if (button) { button.disabled = true; button.innerHTML = '<span class="spin"></span> resolving…'; }
  try {
    const isSeries = (group.kind || 'movie') === 'series';
    const picked = isSeries ? await previewSeriesEpisode(group) : { season: 0, episode: 0 };
    const { season, episode } = picked;
    // Providers race: the first playable format wins and the rest are
    // aborted, so one slow/dead site never holds the preview hostage.
    const controller = new AbortController();
    let winner = null;
    const errors = [];
    await Promise.all(group.entries.map(async (entry) => {
      if (controller.signal.aborted || winner) return;
      try {
        const data = await api('/api/find/resolve', {
          method: 'POST', silent: true, signal: controller.signal,
          body: {
            url: entry.url,
            sourceId: entry.sourceId,
            title: entry.title || group.title,
            year: entry.year || group.year || null,
            kind: entry.kind || group.kind || 'movie',
            season, episode,
            probe: true,
            useBrowser: entry.sourceId !== 'moviebox',
          },
        });
        if (controller.signal.aborted || winner) return;
        // Full HD first (seriesPreferredCandidate), not the highest there is.
        const playable = expandCandidateQualities(data.candidates || []).filter((candidate) => candidate.ok !== false);
        const pick = seriesPreferredCandidate(playable);
        if (pick && !winner) {
          winner = { ...pick, sourceId: pick.sourceId || entry.sourceId, _entry: entry };
          controller.abort();
        } else if (data.error) {
          errors.push(`${sourceName(entry.sourceId)}: ${data.error}`);
        }
      } catch (error) {
        if (error?.name !== 'AbortError') errors.push(`${sourceName(entry.sourceId)}: ${error.message}`);
      }
    }));
    if (!winner) {
      toast(errors.length ? `Nothing playable to preview — ${errors[0]}` : 'Nothing playable to preview', 'warn');
      return;
    }
    const entry = winner._entry || {};
    const data = await api('/api/streams', {
      method: 'POST',
      silent: true,
      body: {
        title: isSeries && season && episode ? `${group.title} ${seriesLabel(season, episode)}` : group.title,
        year: entry.year || group.year || null,
        kind: entry.kind || group.kind || 'movie',
        poster: group.poster || entry.poster || '',
        description: entry.description || '',
        sourceId: winner.sourceId || entry.sourceId || '',
        candidate: candidatePayload(winner, entry.sourceId),
        season: isSeries ? season : null,
        episode: isSeries ? episode : null,
        ephemeral: true,
      },
    });
    const streamId = data.stream?.id;
    if (!streamId) throw new Error('preview stream was not created');
    await VMPlaylist.openPlayer(streamId, {
      onClose: () => {
        api(`/api/streams/${encodeURIComponent(streamId)}`, { method: 'DELETE', silent: true }).catch(() => {});
      },
    });
  } catch (error) {
    if (error?.name !== 'AbortError') toast(`Preview failed: ${error.message}`, 'err');
  } finally {
    if (button) { button.disabled = false; button.innerHTML = label; }
  }
}

function updateResultsViewButtons() {
  $$('#results-view button').forEach((button) => {
    const on = button.dataset.view === ui.resultsView;
    button.classList.toggle('on', on);
    button.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  const host = $('#results');
  if (host) host.className = `results results-${ui.resultsView}`;
}

/* ---------------- selection: metadata + formats ---------------- */

function clearSelection() {
  state.selection = null;
  state.candidates = [];
  state.seasons = null;
  // A resolve that was in flight belongs to the selection that is going away;
  // without this the “resolving formats…” note could outlive it.
  state.resolving = false;
  resolveAbort?.abort();
  abortSeriesLoads();
  state.series = null;
  $('#sel-name').textContent = 'nothing selected';
  $('#sel-meta').textContent = 'search or paste a URL, then pick a title to see its metadata and formats';
  $('#sel-poster').innerHTML = '<b>—</b>';
  if ($('#sel-note')) $('#sel-note').textContent = 'Pick a title to resolve its available qualities.';
  if ($('#sel-providers')) $('#sel-providers').innerHTML = '';
  // The subtitle hits belong to the title that is going away.
  $('#sel-subtitle-panel')?.classList.add('hide');
  $('#sel-details')?.classList.add('hide');
  $('#sel-meta-table')?.classList.add('hide');
  $('#sel-episode-controls')?.classList.add('hide');
  $('#candidates').innerHTML = '<div class="meta">No formats yet.</div>';
  $('#sel-actions').innerHTML = '';
  markSelectedCard();
}

/**
 * Repaint “this card is open / this provider is the scope” in place.
 *
 * Re-rendering the whole list would work too, but it drops focus and the
 * scroll position — and the list is the only place the active provider is
 * visible while the formats below are being resolved.
 */
function markSelectedCard() {
  const host = $('#results');
  if (!host) return;
  const key = state.selection?.key || '';
  const active = state.selection?.activeSource || '';
  $$('[data-group]', host).forEach((card) => {
    const selected = Boolean(key) && card.dataset.group === key;
    card.classList.toggle('selected', selected);
    card.querySelectorAll('[data-provider]').forEach((chip) => {
      const on = selected && chip.dataset.provider === active;
      chip.classList.toggle('on', on);
      chip.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  });
}

/** “all providers” plus one chip per provider: the panel's format scope. */
function renderSelectionProviders(group, activeSource = '') {
  const host = $('#sel-providers');
  if (!host) return;
  const ids = [...new Set(group.entries.map((entry) => entry.sourceId))];
  // A single provider needs no switch — the card click already means it.
  host.innerHTML = ids.length > 1 ? providerChipsMarkup(group, { activeSource, attr: 'data-sel-provider', all: true }) : '';
}

function metadataRows(group) {
  const first = group.entries[0] || {};
  const rows = [
    ['Title', group.title],
    ['Year', group.year || '—'],
    ['Kind', group.kind],
    ['Rating', group.entries.map((entry) => Number(entry.rating)).filter((value) => value > 0).sort((a, b) => b - a)[0]?.toFixed(1) || '—'],
    ['Genres', group.entries.flatMap((entry) => (Array.isArray(entry.genres) ? entry.genres : [])).join(', ') || '—'],
    ['Runtime', group.entries.map((entry) => entry.runtime).find(Boolean) || first.duration || '—'],
    ['Language', group.entries.map((entry) => entry.language).find(Boolean) || '—'],
    ['Released', group.entries.map((entry) => entry.releaseDate).find(Boolean)?.slice(0, 10) || '—'],
    ['Providers', group.entries.map((entry) => sourceName(entry.sourceId)).join(', ')],
    ['Sources', String(group.entries.length)],
  ];
  const description = group.entries.map((entry) => entry.description).find(Boolean);
  return { rows, description };
}

async function fetchEnrichedSearch(group) {
  try {
    const params = new URLSearchParams({
      title: group.title || '',
      year: group.year ? String(group.year) : '',
      type: group.kind || 'movie',
    });
    // Try to use imdb/tmdb id if present in entries
    const meta = group.entries.find(e=>e.imdbId||e.tmdbId) || {};
    if (meta.imdbId) params.set('imdbId', meta.imdbId);
    if (meta.tmdbId) params.set('tmdbId', meta.tmdbId);
    const data = await api(`/api/metadata/tmdb?${params}`, { silent: true });
    return data;
  } catch (e) {
    return null;
  }
}

function enrichedToRows(enriched) {
  if (!enriched) return [];
  const rows = [];
  const tmdb = enriched.tmdb;
  const omdb = enriched.omdb;
  if (tmdb) {
    if (tmdb.overview) rows.push(['Plot (TMDB)', tmdb.overview]);
    if (tmdb.tagline) rows.push(['Tagline', tmdb.tagline]);
    if (tmdb.genres?.length) rows.push(['Genres (TMDB)', tmdb.genres.join(', ')]);
    if (tmdb.rating) rows.push(['TMDB rating', `★ ${tmdb.rating} (${tmdb.votes||0} votes)`]);
    if (tmdb.runtime) rows.push(['Runtime (TMDB)', `${tmdb.runtime} min`]);
    if (tmdb.director?.length) rows.push(['Director (TMDB)', tmdb.director.join(', ')]);
    if (tmdb.cast?.length) rows.push(['Cast (TMDB)', tmdb.cast.slice(0,8).map(c=>c.name).join(', ')]);
    if (tmdb.releaseDate) rows.push(['Released (TMDB)', tmdb.releaseDate]);
    if (tmdb.status) rows.push(['Status (TMDB)', tmdb.status]);
  }
  if (omdb) {
    if (omdb.imdbRating) rows.push(['IMDb rating', `★ ${omdb.imdbRating} (${omdb.imdbVotes||''})`]);
    if (omdb.metascore && omdb.metascore !== 'N/A') rows.push(['Metascore', omdb.metascore]);
    if (omdb.rated) rows.push(['Rated', omdb.rated]);
    if (omdb.awards && omdb.awards !== 'N/A') rows.push(['Awards', omdb.awards]);
    if (omdb.director?.length) rows.push(['Director (OMDB)', omdb.director.join(', ')]);
    if (omdb.actors?.length) rows.push(['Actors (OMDB)', omdb.actors.join(', ')]);
  }
  if (tmdb?.tmdbUrl || omdb?.imdbUrl || enriched.imdbId) {
    const links = [];
    if (tmdb?.tmdbUrl) links.push(`TMDB: ${tmdb.tmdbUrl}`);
    if (tmdb?.imdbUrl || omdb?.imdbUrl) links.push(`IMDb: ${tmdb?.imdbUrl||omdb?.imdbUrl}`);
    if (enriched.imdbId) links.push(`IMDb ID: ${enriched.imdbId}`);
    rows.push(['Links', links.join(' · ')]);
  }
  return rows;
}

function tmdbLinksMarkup(enriched) {
  if (!enriched) return '';
  const tmdb = enriched.tmdb;
  const omdb = enriched.omdb;
  const links = [];
  if (tmdb?.tmdbUrl) links.push(`<a href="${escapeHtml(tmdb.tmdbUrl)}" target="_blank" rel="noreferrer">TMDB ↗</a>`);
  if (tmdb?.imdbUrl || omdb?.imdbUrl) links.push(`<a href="${escapeHtml(tmdb?.imdbUrl||omdb?.imdbUrl)}" target="_blank" rel="noreferrer">IMDb ↗</a>`);
  if (enriched.imdbId) links.push(`<a href="https://www.imdb.com/title/${escapeHtml(enriched.imdbId)}/" target="_blank" rel="noreferrer">IMDb (${escapeHtml(enriched.imdbId)}) ↗</a>`);
  if (tmdb?.backdrop) links.push(`<a href="${escapeHtml(tmdb.backdrop)}" target="_blank" rel="noreferrer">backdrop ↗</a>`);
  return links.length ? `<div class="row" style="margin-top:8px">${links.join(' · ')}</div>` : '';
}

async function openSearchMetadata(group) {
  const title = group.title || 'Metadata';
  openModal({
    title: `${title}${group.year ? ` (${group.year})` : ''} — metadata`,
    className: 'wide',
    body: `<div class="meta"><span class="spin"></span> loading TMDB/IMDb…</div>`,
  });
  try {
    const enriched = await fetchEnrichedSearch(group);
    if (!enriched || (!enriched.tmdb && !enriched.omdb)) {
      const errMsg = (enriched?.errors||[]).map(e=>`${e.source}: ${e.error}`).join('; ') || 'No TMDB/OMDB results — configure API keys in Settings → Metadata.';
      openModal({
        title: `${title} — metadata`,
        className: 'wide',
        body: `<div class="meta">${escapeHtml(errMsg)}</div>
          <div class="meta-table">${metadataRows(group).rows.map(([k,v])=>`<div class="kv"><span>${escapeHtml(k)}</span><span>${escapeHtml(String(v))}</span></div>`).join('')}</div>
          ${group.entries[0]?.description ? `<p>${escapeHtml(group.entries[0].description)}</p>` : ''}`,
      });
      return;
    }
    const baseRows = metadataRows(group).rows;
    const extraRows = enrichedToRows(enriched);
    const allRows = [...baseRows, ...extraRows];
    const desc = enriched.tmdb?.overview || enriched.omdb?.plot || group.entries.map(e=>e.description).find(Boolean) || '';
    const poster = enriched.tmdb?.poster || group.poster || '';
    openModal({
      title: `${enriched.tmdb?.title || group.title}${enriched.tmdb?.year || group.year ? ` (${enriched.tmdb?.year||group.year})` : ''}`,
      className: 'wide',
      body: `
        <div class="meta-flex">
          ${poster ? `<img src="${escapeHtml(poster)}" alt="" style="width:120px;max-height:180px;object-fit:cover;border-radius:8px" onerror="this.remove()">` : ''}
          <div style="flex:1;min-width:240px">
            ${desc ? `<p>${escapeHtml(desc)}</p>` : '<p class="mut">No description.</p>'}
            ${tmdbLinksMarkup(enriched)}
            <div class="row" style="margin-top:8px">
              <span class="tag ok">${escapeHtml((enriched.sources||[]).join(', ')||'metadata')}</span>
              ${enriched.tmdb?.rating ? `<span class="tag info">★ ${enriched.tmdb.rating}</span>` : ''}
              ${enriched.omdb?.imdbRating ? `<span class="tag info">IMDb ${enriched.omdb.imdbRating}</span>` : ''}
            </div>
          </div>
        </div>
        <h3 style="margin-top:14px">Combined metadata</h3>
        <div class="meta-table">${allRows.map(([k,v])=>`<div class="kv"><span>${escapeHtml(k)}</span><span>${escapeHtml(String(v))}</span></div>`).join('')}</div>
        ${enriched.tmdb?.cast?.length ? `<h3 style="margin-top:14px">Cast (TMDB)</h3><div class="meta-table">${enriched.tmdb.cast.slice(0,10).map(c=>`<div class="kv"><span>${escapeHtml(c.name)}</span><span>${escapeHtml(c.character||'')}</span></div>`).join('')}</div>` : ''}
        <details style="margin-top:14px"><summary class="sub" style="cursor:pointer">Raw enriched JSON</summary><pre style="max-height:320px">${escapeHtml(JSON.stringify(enriched, null, 2))}</pre></details>
      `,
    });
  } catch (error) {
    openModal({ title: 'Metadata', body: `<div class="note err">${escapeHtml(error.message)}</div>` });
  }
}


/** The audio a format card can honestly show: the probe's first track, else the master's audio rendition metadata. */
function candidateAudioText(candidate) {
  const probe = candidate?.probe || null;
  const firstAudio = Array.isArray(probe?.audio) ? probe.audio[0] : probe?.audio;
  if (firstAudio) return `${firstAudio.codec || '?'}${firstAudio.channels ? ` ${firstAudio.channels}ch` : ''}`;
  const rendition = (candidate?.audios || candidate?.audioRenditions || [])[0];
  if (rendition) {
    const label = rendition.name || rendition.language || 'audio';
    return rendition.channels ? `${label} ${rendition.channels}` : label;
  }
  return '';
}

/**
 * The candidate as POST /api/streams expects it. The HLS master fields ride
 * along: when the sound lives in separate renditions the server must store
 * the master (not the silent variant) as the upstream, with the picked
 * rendition recorded — dropping them here is what made those titles play
 * without sound.
 */
function candidatePayload(candidate, sourceId = '') {
  return {
    url: candidate.url,
    quality: candidate.quality,
    label: candidate.label,
    sourceId: candidate.sourceId || sourceId,
    kind: candidate.kind,
    headers: candidate.headers,
    variants: candidate.variants,
    probe: candidate.probe,
    masterUrl: candidate.masterUrl || null,
    variantUrl: candidate.variantUrl || null,
    audios: candidate.audios || null,
    audioRenditions: candidate.audioRenditions || candidate.audios || null,
    width: candidate.width || null,
    height: candidate.height || null,
    _fromMaster: candidate._fromMaster || null,
  };
}

/**
 * HLS resolvers return one master candidate with its renditions in `variants`.
 * A master URL leaves the bitrate choice to FFmpeg (normally the largest one),
 * which made the Search panel look as if only one quality existed. Turn every
 * rendition into a real selectable candidate so the URL stored in the playlist
 * is the exact quality the user picked.
 *
 * The exception is a variant whose sound is a separate `#EXT-X-MEDIA` audio
 * rendition: its media playlist carries picture only, so storing *its* URL
 * as the upstream played silently (the Cinezo family). Those keep the
 * master URL with the rendition recorded as `variantUrl`; the relay's
 * upstream proxy filters the master to that rendition — audio included —
 * at playback. Muxed variants keep their exact URL, as before.
 */
function expandCandidateQualities(candidates = []) {
  const expanded = [];
  for (const candidate of candidates) {
    const variants = Array.isArray(candidate?.variants)
      ? candidate.variants.filter((variant) => variant?.url)
      : [];
    if (!variants.length) {
      expanded.push(candidate);
      continue;
    }
    for (const variant of variants) {
      const height = Number(variant.height) || Number(String(variant.quality || '').match(/(\d{3,4})/)?.[1]) || null;
      const sourceVideo = candidate.probe?.video || null;
      const width = Number(variant.width)
        || (height && sourceVideo?.width && sourceVideo?.height ? Math.round((sourceVideo.width / sourceVideo.height) * height) : null);
      const audios = Array.isArray(variant.audios) && variant.audios.length
        ? variant.audios
        : (Array.isArray(candidate.audios) ? candidate.audios : []);
      const separateAudio = audios.length > 0;
      expanded.push({
        ...candidate,
        ...variant,
        url: separateAudio ? candidate.url : variant.url,
        masterUrl: candidate.url,
        variantUrl: variant.url,
        audios: separateAudio ? audios : [],
        audioRenditions: separateAudio ? audios : [],
        quality: variant.quality || (height ? `${height}p` : candidate.quality),
        label: variant.label || variant.name || (height ? `${height}p` : candidate.label),
        width: width || Number(variant.width) || null,
        height,
        resolution: width && height ? `${width}×${height}` : (variant.resolution || null),
        headers: variant.headers || candidate.headers || {},
        variants: null,
        _entry: candidate._entry,
        _fromMaster: true,
        probe: candidate.probe ? {
          ...candidate.probe,
          bitrate: Number(variant.bandwidth) || candidate.probe.bitrate,
          video: sourceVideo ? {
            ...sourceVideo,
            ...(height ? { height } : {}),
            ...(width ? { width } : {}),
            ...(variant.bandwidth ? { bitrate: Number(variant.bandwidth) } : {}),
          } : null,
        } : null,
      });
    }
  }
  const seen = new Set();
  return expanded.filter((candidate) => {
    // Several expanded qualities can now share the master URL (separate
    // audio): they differ by the rendition they picked.
    const key = [candidate?.url || '', candidate?.variantUrl || '', candidate?.height || candidate?.quality || ''].join('|');
    if (!candidate?.url || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => {
    if ((a.ok !== false) !== (b.ok !== false)) return a.ok === false ? 1 : -1;
    const height = (candidate) => Number(candidate.height)
      || Number(String(candidate.quality || '').match(/(\d{3,4})/)?.[1]) || 0;
    return height(b) - height(a) || (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0);
  });
}

/** One card per provider/file inside a title — the "formats" list. */
function candidateMarkup(candidate, index, meta = {}) {
  const probe = candidate.probe || null;
  const video = probe?.video ? `${probe.video.codec || '?'}${probe.video.fps ? ` ${probe.video.fps}fps` : ''}` : '';
  const audio = candidateAudioText(candidate);
  const bitrate = Number(candidate.bandwidth) || Number(probe?.bitrate) || 0;
  const ok = candidate.ok !== false;
  const error = candidate.error || null;
  // Both dimensions where known ("1920×1080"); the "1080p" shorthand only
  // when the width never surfaced.
  const quality = fmtResolution(candidate) || candidate.quality || candidate.label || 'format';
  return `<div class="cand ${ok ? '' : 'bad'}" data-candidate="${index}">
    <div class="cand-main">
      <div class="cand-title">${escapeHtml(quality)}
        ${tag(meta.sourceName || sourceName(candidate.sourceId), 'alt')}
        ${candidate._fromMaster ? tag('HLS quality', 'info') : ''}
        ${ok ? tag('playable', 'ok') : tag('unplayable', 'err')}</div>
      <div class="cand-meta">${video ? tag(video) : ''}${audio ? tag(audio) : ''}${probe?.durationSec ? tag(fmtDuration(probe.durationSec)) : ''}${bitrate ? tag(`${Math.round(bitrate / 1000)} kbps`) : ''}
        ${(probe?.subtitles || []).length ? tag(`${probe.subtitles.length} subtitle track(s)`) : ''}</div>
      ${meta.seasonEpisode ? `<div class="meta">${escapeHtml(meta.seasonEpisode)}</div>` : ''}
      <div class="mono cand-url">${escapeHtml(String(candidate.url || '').slice(0, 160))}</div>
      ${error ? `<div class="err-text">${escapeHtml(error)}</div>` : ''}
    </div>
    <div class="cand-side">
      <button class="btn sm pri" data-add-candidate="${index}" ${ok ? '' : 'disabled'}>+ add ${escapeHtml(quality)}</button>
      <button class="btn sm ghost" data-probe-url="${escapeHtml(candidate.url || '')}">probe</button>
    </div>
  </div>`;
}

function renderCandidates(candidates, meta = {}) {
  const host = $('#candidates');
  if (!host) return;
  if (!candidates.length) {
    host.innerHTML = `<div class="meta">${state.resolving ? 'resolving formats…' : 'No playable formats found for this title.'}</div>`;
    return;
  }
  host.innerHTML = candidates.map((candidate, index) => candidateMarkup(candidate, index, meta)).join('');
}

/**
 * Open a title: fill the Selected-title panel and resolve its formats.
 *
 * `sourceId` is the provider scope. Called from a result card (or its
 * “formats & metadata” button) it is empty and *every* provider on the card is
 * resolved; called from a provider chip it is that one provider, and only its
 * formats are fetched.
 */
async function selectGroup(group, { sourceId = '' } = {}) {
  if (!group) return;
  // The group handed in may come from a filtered list (title pick, provider
  // filter), whose `entries` are a subset. Re-read the full card from the
  // unfiltered groups so a card click really does resolve all providers.
  const full = (state.groups || []).find((candidate) => candidate.key === group.key) || group;
  const entries = sourceId ? full.entries.filter((entry) => entry.sourceId === sourceId) : full.entries;
  if (!entries.length) {
    toast(`No ${sourceName(sourceId)} format for this title`, 'warn');
    return;
  }
  clearSelection();
  state.selection = {
    key: full.key,
    title: full.title,
    year: full.year,
    kind: full.kind,
    poster: full.poster,
    sourceId: sourceId || full.entries[0]?.sourceId || '',
    activeSource: sourceId || '',
    movieboxSubjectId: full.entries.find((entry) => entry.movieboxSubjectId)?.movieboxSubjectId || null,
    entries,
  };
  const providerCount = new Set(full.entries.map((entry) => entry.sourceId)).size;
  const { rows, description } = metadataRows({ ...full, entries });
  $('#sel-name').innerHTML = `${escapeHtml(full.title)}${full.year ? ` <span class="mut">(${full.year})</span>` : ''}`;
  $('#sel-meta').textContent = sourceId
    ? `${full.kind} · ${entries.length} format(s) from ${sourceName(sourceId)} only`
    : `${full.kind} · ${entries.length} format(s) from ${providerCount} provider(s)`;
  if (full.poster) $('#sel-poster').innerHTML = `<img src="${escapeHtml(full.poster)}" alt="" onerror="this.remove()">`;
  const details = $('#sel-details');
  if (details) {
    details.classList.toggle('hide', !description);
    details.textContent = description || '';
  }
  const table = $('#sel-meta-table');
  if (table) {
    table.classList.remove('hide');
    table.innerHTML = rows.map(([key, value]) => `<div class="meta-row"><span>${escapeHtml(key)}</span><span>${escapeHtml(String(value))}</span></div>`).join('');
    // Async enrich with TMDB/IMDb — does not block format resolving
    fetchEnrichedSearch(full).then((enriched) => {
      if (!enriched || (!enriched.tmdb && !enriched.omdb)) return;
      const extra = enrichedToRows(enriched);
      if (!extra.length) return;
      const current = table.innerHTML;
      const extraHtml = extra.map(([k,v])=>`<div class="meta-row"><span>${escapeHtml(k)}</span><span>${escapeHtml(String(v))}</span></div>`).join('');
      table.innerHTML = current + extraHtml;
      if (enriched.tmdb?.overview && details) {
        details.textContent = enriched.tmdb.overview;
        details.classList.remove('hide');
      }
      // Add links row
      const linksEl = document.createElement('div');
      linksEl.innerHTML = tmdbLinksMarkup(enriched);
      if (linksEl.firstChild) table.appendChild(linksEl.firstChild);
    }).catch(()=>{});
  }
  renderSelectionProviders(full, sourceId);
  const selectionNote = $('#sel-note');
  if (selectionNote) {
    selectionNote.textContent = sourceId
      ? `Formats come from ${sourceName(sourceId)} only — press “all providers” to resolve the other ${Math.max(0, providerCount - 1)}. Nothing is put on the playlist until you press “add to playlist” on one quality.`
      : `Formats come from every provider on this card (${providerCount}). Press a provider chip to resolve only that source. Nothing is put on the playlist until you press “add to playlist” on one quality.`;
  }
  renderSelectionActions();
  markSelectedCard();
  if (full.kind === 'series') {
    // Series resolve per episode, on demand — the picker below owns the
    // Formats area (quality matrix + episode groups), not the flat list.
    loadSeriesSeasons();
  } else {
    await loadFormats();
  }
}

function renderSelectionActions() {
  const host = $('#sel-actions');
  if (!host) return;
  host.innerHTML = `
    <button class="btn sm" id="btn-sel-formats">↻ resolve formats</button>
    <button class="btn sm ghost" id="btn-sel-meta">ⓘ metadata (TMDB/IMDb)</button>
    <button class="btn sm ghost" id="btn-sel-subs">▭ matching subtitles</button>
    <button class="btn sm ghost" id="btn-sel-playlist">☰ open playlist</button>
    <span class="mut" id="sel-format-note"></span>`;
  $('#btn-sel-formats').addEventListener('click', () => {
    // Series re-resolve the selected episodes (cached ones are reused unless
    // they failed); movies — and pasted-URL series, which never built a picker
    // — re-resolve the single flat list.
    if (state.selection?.kind === 'series' && state.series) loadSelectedEpisodes({ announce: true });
    else loadFormats({ announce: true });
  });
  $('#btn-sel-meta').addEventListener('click', () => {
    const sel = state.selection;
    if (sel) openSearchMetadata({ title: sel.title, year: sel.year, kind: sel.kind, entries: sel.entries, poster: sel.poster });
  });
  $('#btn-sel-subs').addEventListener('click', () => openSelectionSubtitles());
  $('#btn-sel-playlist').addEventListener('click', () => go('list'));
}

/** Resolve every provider entry of the selection into playable formats. */
async function loadFormats({ announce = false } = {}) {
  const selection = state.selection;
  if (!selection) return;
  const seq = ++resolveSeq;
  resolveAbort?.abort();
  resolveAbort = new AbortController();
  state.resolving = true;
  const note = $('#sel-format-note');
  const entries = selection.entries || [];
  // A provider chip narrowed the scope: say so, so a shorter format list is
  // never mistaken for “the source has nothing else”.
  const scope = selection.activeSource ? ` from ${sourceName(selection.activeSource)}` : '';
  if (note) note.textContent = `resolving and probing 0/${entries.length} provider(s)${scope}…`;
  renderCandidates([], {});
  const collected = [];
  const errors = [];
  let finished = 0;

  const updateVisibleCandidates = () => {
    if (seq !== resolveSeq) return;
    state.candidates = expandCandidateQualities(collected);
    renderCandidates(state.candidates, {});
    const playable = state.candidates.filter((candidate) => candidate.ok !== false).length;
    if (note) note.textContent = finished < entries.length
      ? `resolving and probing ${finished}/${entries.length} provider(s)${scope} · ${playable} quality option(s) ready`
      : `${playable}/${state.candidates.length} playable quality option(s)${scope} · ${errors.length ? `${errors.length} provider(s) failed` : 'all providers answered'}`;
  };

  // Providers are independent. Resolve them together and render each answer as
  // soon as it arrives: one slow/dead site must not hide the qualities already
  // returned by another site for up to several minutes.
  await Promise.all(entries.map(async (entry) => {
    if (seq !== resolveSeq) return;
    try {
      const body = {
        url: entry.url,
        sourceId: entry.sourceId,
        title: entry.title || selection.title,
        year: entry.year || selection.year || null,
        kind: entry.kind || selection.kind || 'movie',
        season: selection.season || 0,
        episode: selection.episode || 0,
        probe: true,
        useBrowser: entry.sourceId !== 'moviebox',
      };
      const data = await api('/api/find/resolve', { method: 'POST', body, silent: true, signal: resolveAbort.signal });
      if (seq !== resolveSeq) return;
      for (const candidate of data.candidates || []) {
        collected.push({ ...candidate, sourceId: candidate.sourceId || entry.sourceId, _entry: entry });
      }
      if (data.error) errors.push({ sourceId: entry.sourceId, error: data.error });
    } catch (error) {
      if (error.name !== 'AbortError') errors.push({ sourceId: entry.sourceId, error: error.message });
    } finally {
      finished += 1;
      updateVisibleCandidates();
    }
  }));
  if (seq !== resolveSeq) return;
  state.resolving = false;
  updateVisibleCandidates();
  if (errors.length) renderFindErrors(errors.map((entry) => ({ sourceId: entry.sourceId, error: entry.error })));
  if (announce) toast(state.candidates.length ? `${state.candidates.length} quality option(s) resolved` : 'No formats resolved', state.candidates.length ? 'ok' : 'warn');
}

async function addCandidateToPlaylist(index, { candidate: override = null, season = null, episode = null, button = null } = {}) {
  const candidate = override || state.candidates[index];
  const selection = state.selection;
  if (!candidate || !selection) return null;
  const entry = candidate._entry || {};
  const btn = button || (override ? null : $(`[data-add-candidate="${index}"]`));
  if (btn) btn.disabled = true;
  try {
    const se = Number(season ?? candidate.season ?? selection.season) || null;
    const ep = Number(episode ?? candidate.episode ?? selection.episode) || null;
    const isSeries = (entry.kind || selection.kind || 'movie') === 'series';
    const body = {
      title: isSeries && se && ep
        ? `${selection.title} ${seriesLabel(se, ep)}`
        : selection.title,
      year: entry.year || selection.year || null,
      kind: entry.kind || selection.kind || 'movie',
      poster: selection.poster || entry.poster || '',
      description: entry.description || '',
      sourceId: candidate.sourceId || entry.sourceId || '',
      candidate: candidatePayload(candidate, entry.sourceId),
      season: isSeries ? se : (selection.season || null),
      episode: isSeries ? ep : (selection.episode || null),
    };
    const data = await createStreamChecked(body);
    await VMPlaylist.refresh();
    toast(`Added “${data.stream.title}” to the playlist`, 'ok');
    if (btn) btn.textContent = '✓ added';
    const note = $('#sel-format-note');
    if (note) note.innerHTML = `added · <a href="#list" data-go-list>open the playlist</a>`;
    return data.stream;
  } catch (error) {
    toast(error.message, error.cancelled ? 'info' : 'err');
    if (btn) btn.disabled = false;
    return null;
  }
}

/**
 * Bulk add: one playlist item per episode for the given quality row.
 * Picks the first playable candidate of that quality in each loaded episode.
 */
async function addQualityToPlaylist(quality) {
  const series = state.series;
  if (!series) return;
  const rows = seriesMatrixRows();
  const row = rows.find((candidate) => candidate.quality === quality);
  if (!row) return;
  let added = 0;
  let failed = 0;
  toast(`Adding ${row.episodes.length} episode(s) in ${row.resolution || quality}…`, 'info', 4000);
  for (const { season, episode } of row.episodes) {
    const group = series.episodes.get(seriesKey(season, episode));
    const candidate = (group?.candidates || []).find((c) => seriesQualityKey(c) === quality && c.ok !== false)
      || (group?.candidates || []).find((c) => seriesQualityKey(c) === quality);
    if (!candidate) { failed += 1; continue; }
    const stream = await addCandidateToPlaylist(-1, { candidate, season, episode });
    if (stream) added += 1; else failed += 1;
  }
  toast(added ? `Added ${added} episode(s) in ${row.resolution || quality}${failed ? ` (${failed} failed)` : ''}` : `Nothing added in ${row.resolution || quality}`, added ? 'ok' : 'warn');
  renderSeriesCandidates();
}

/** Add one episode in its preferred format (1080p first, see seriesPreferredCandidate). */
async function addEpisodeBestToPlaylist(season, episode, button = null) {
  const series = state.series;
  const group = series?.episodes.get(seriesKey(season, episode));
  if (!group?.candidates?.length) return;
  const best = seriesPreferredCandidate(group.candidates);
  if (button) button.disabled = true;
  try {
    const stream = await addCandidateToPlaylist(-1, { candidate: best, season, episode, button });
    if (stream) group.inPlaylist = true;
    return stream;
  } finally {
    renderSeriesCandidates();
  }
}

function addSeasonBest(season) {
  return addSeasonToPlaylist(state.series, season, {
    renderPicker: renderSeriesPicker,
    renderCandidates: renderSeriesCandidates,
    kick: kickSeriesLoader,
    waitFor: (groups) => waitForEpisodes(state.series, groups, () => state.series === series),
    addBest: (s, e) => addEpisodeBestToPlaylist(s, e),
  });
}

/* ---------------- series picker: seasons → episodes → formats ----------------
 *
 * Movies keep the flat format list. A series instead gets, just above the
 * Formats area, one card per season — the season is the unit that is picked
 * (one checkbox selects all its episodes; "+ add season" resolves them and
 * adds the best format of each) — and the Formats area becomes:
 *
 *   1. a quality-first matrix — one row per quality with episode coverage
 *      (the seasons × episodes × formats combination that keeps the list
 *      small), with a bulk "add all in this quality" action;
 *   2. one collapsible group per selected episode, resolved on demand when it
 *      is expanded (a browser-source episode costs a full page sniff, so "all
 *      seasons" must never resolve eagerly).
 *
 * Season data comes from GET /api/find/series (MovieBox → TMDB → none, in
 * which case the manual season/episode inputs are shown).
 */

const SERIES_LOAD_CONCURRENCY = 2;

const seriesKey = (season, episode) => `${Number(season)}:${Number(episode)}`;

function seriesLabel(season, episode) {
  return `S${String(Number(season) || 0).padStart(2, '0')}E${String(Number(episode) || 0).padStart(2, '0')}`;
}

/** Abort every in-flight per-episode resolve (selection changed or cleared). */
function abortSeriesLoads() {
  const series = state.series;
  if (!series) return;
  series.stopLoader = true;
  for (const group of series.episodes.values()) {
    try { group.controller?.abort(); } catch { /* already settled */ }
    if (group.status === 'loading' || group.status === 'queued') group.status = 'idle';
  }
}

/* ---------------- background episode loader ----------------
 *
 * Selecting a season means *all* of its episodes — so all of them are
 * resolved, in the background, without expanding each one: a season ticked
 * (or "+ add season", or the default selection when a series is opened)
 * starts one loader per picker that works through every selected episode
 * that is not loaded yet, SERIES_LOAD_CONCURRENCY at a time, in season /
 * episode order. A season ticked while it runs joins the same queue; a
 * season unticked drops out (its in-flight resolve is aborted). Shared by
 * the Search tab and the Mobile tab: each passes its own loadOne().
 */

/** Selected episodes nobody resolved yet, in S/E order. */
function seriesLoaderQueue(series) {
  return [...series.episodes.values()]
    .filter((group) => group.selected && (group.status === 'idle' || !group.status))
    .sort((a, b) => a.season - b.season || a.episode - b.episode);
}

/**
 * Start (or join) the loader of this picker state. Resolves when the queue is
 * drained — but callers that need *specific* episodes should waitForEpisodes()
 * on them, because the queue can keep growing.
 */
function startSeriesLoader(series, loadOne, { isCurrent = () => true, onProgress = () => {} } = {}) {
  if (!series) return Promise.resolve();
  series.stopLoader = false;
  if (series.loader) return series.loader;
  const loader = (async () => {
    const workers = Array.from({ length: SERIES_LOAD_CONCURRENCY }, async () => {
      for (;;) {
        if (!isCurrent() || series.stopLoader) return;
        const next = seriesLoaderQueue(series)[0];
        if (!next) return;
        // 'queued' keeps the other worker from taking the same episode; loadOne
        // turns it into 'loading' at once (and 'done' / 'error' at the end).
        next.status = 'queued';
        try { await loadOne(next.season, next.episode); } catch { /* reported on the group */ }
        if (next.status === 'queued') { next.status = 'idle'; return; } // could not start (selection gone)
        onProgress();
      }
    });
    await Promise.all(workers);
  })().finally(() => {
    if (series.loader === loader) series.loader = null;
    onProgress();
  });
  series.loader = loader;
  onProgress();
  return loader;
}

/** Settles once none of these episodes is still being (or about to be) resolved. */
function waitForEpisodes(series, groups, isCurrent = () => true) {
  const busy = (group) => group.selected && (group.status === 'loading' || group.status === 'queued' || (group.status === 'idle' && series.loader));
  return new Promise((resolve) => {
    const tick = () => {
      if (!isCurrent() || !groups.some(busy)) { resolve(); return; }
      setTimeout(tick, 250);
    };
    tick();
  });
}

/** Search tab: resolve every selected, unloaded episode in the background. */
function kickSeriesLoader() {
  const series = state.series;
  if (!series) return Promise.resolve();
  return startSeriesLoader(series, (season, episode) => loadSeriesEpisode(season, episode), {
    isCurrent: () => state.series === series,
    onProgress: () => { if (state.series === series) { renderSeriesPicker(); updateSeriesSummary(); } },
  });
}

/** Mobile tab: the same, for its own picker state. */
function mobKickSeriesLoader() {
  const series = state.mobile.series;
  if (!series) return Promise.resolve();
  return startSeriesLoader(series, (season, episode) => mobLoadSeriesEpisode(season, episode), {
    isCurrent: () => state.mobile.series === series,
    onProgress: () => { if (state.mobile.series === series) { mobRenderSeriesPicker(); mobUpdateSeriesSummary(); } },
  });
}

/** Fresh picker state for the selected series title. */
function newSeriesState(selection) {
  return {
    key: selection.key,
    title: selection.title || '',
    year: selection.year || null,
    source: 'loading',
    seasons: [],
    subjectId: selection.movieboxSubjectId || null,
    tmdbId: null,
    watcharr: null,
    errors: [],
    collapsed: new Set(),
    episodes: new Map(),
    loader: null,       // the background loader's promise while it runs
    stopLoader: false,
    seq: 0,
  };
}

function seriesSelectedEpisodes() {
  const series = state.series;
  if (!series) return [];
  return [...series.episodes.values()]
    .filter((group) => group.selected)
    .sort((a, b) => a.season - b.season || a.episode - b.episode);
}

function seriesLoadedEpisodes() {
  return seriesSelectedEpisodes().filter((group) => group.status === 'done' && (group.candidates || []).length);
}

/* Quality helpers (mirror of src/scrapers/series.js for the browser). */

function seriesQualityHeight(quality) {
  const text = String(quality || '').toLowerCase();
  if (/\b4k\b|2160/.test(text)) return 2160;
  const match = /(\d{3,4})\s*p?/.exec(text);
  const height = match ? Number(match[1]) : 0;
  return height > 200 && height < 5000 ? height : 0;
}

/** The resolution a series episode is added in when nothing else is asked for. */
const SERIES_PREFERRED_HEIGHT = 1080;

/**
 * The format a series episode gets by default ("+ add best", "+ add season"):
 * **Full HD (1080p) first** — not higher: a 4K episode is a lot of bytes and
 * transcode for a box that shows it at 1080p anyway — then the highest
 * resolution *below* 1080p when there is no 1080p, and a higher one only when
 * nothing at or under 1080p exists. Playable candidates win over unprobed
 * ones; an unplayable (ok === false) one is the last resort.
 */
function seriesPreferredCandidate(candidates = [], preferred = SERIES_PREFERRED_HEIGHT) {
  const list = (candidates || []).filter(Boolean);
  if (!list.length) return null;
  const rank = (candidate) => {
    const height = seriesQualityHeight(seriesQualityKey(candidate));
    if (height === preferred) return [0, 0];
    if (height && height < preferred) return [1, preferred - height];
    if (height > preferred) return [2, height - preferred];
    return [3, 0]; // unknown resolution: after anything we can judge
  };
  const pick = (pool) => [...pool].sort((a, b) => {
    const [ta, da] = rank(a);
    const [tb, db] = rank(b);
    return ta - tb || da - db;
  })[0] || null;
  return pick(list.filter((c) => c.ok !== false)) || pick(list);
}

function seriesQualityKey(candidate) {
  const raw = String(candidate?.quality || candidate?.label || '').trim();
  const height = Number(candidate?.height) || seriesQualityHeight(raw);
  if (height) return `${height}p`;
  if (raw) return raw.slice(0, 24);
  return 'source';
}

/**
 * Aggregate loaded episodes into quality-first rows (coverage matrix).
 * Defaults to the Search tab's loaded episodes; the Mobile tab passes its own.
 */
function seriesMatrixRows(loaded = seriesLoadedEpisodes()) {
  const rows = new Map();
  for (const entry of loaded) {
    // An episode counts once per *quality row* (it has formats in several),
    // not once overall — else only the first row seen (4K) listed it and
    // "+ add all 1080p" had 0 episodes.
    const seen = new Set();
    for (const candidate of entry.candidates || []) {
      const quality = seriesQualityKey(candidate);
      if (!rows.has(quality)) {
        rows.set(quality, {
          quality,
          width: Number(candidate?.width) || Number(candidate?.probe?.video?.width) || null,
          height: Number(candidate?.height) || seriesQualityHeight(quality),
          episodes: [],
          providers: new Set(),
          playable: 0,
          total: 0,
        });
      }
      const row = rows.get(quality);
      if (!row.width) row.width = Number(candidate?.width) || Number(candidate?.probe?.video?.width) || null;
      row.providers.add(String(candidate?.sourceId || candidate?._entry?.sourceId || 'unknown'));
      row.total += 1;
      if (candidate?.ok !== false) row.playable += 1;
      const key = `${quality}|${seriesKey(entry.season, entry.episode)}`;
      if (!seen.has(key)) {
        seen.add(key);
        row.episodes.push({ season: entry.season, episode: entry.episode, name: entry.name });
      }
    }
  }
  return [...rows.values()]
    .map((row) => ({
      ...row,
      resolution: fmtResolution(row) || row.quality,
      providers: [...row.providers].sort(),
      episodes: row.episodes.sort((a, b) => a.season - b.season || a.episode - b.episode),
    }))
    .sort((a, b) => (b.height || 0) - (a.height || 0) || a.quality.localeCompare(b.quality));
}

/** Fetch the season list for the selected series and render the picker. */
async function loadSeriesSeasons() {
  const selection = state.selection;
  if (!selection || selection.kind !== 'series') return;
  const controls = $('#sel-episode-controls');
  const series = newSeriesState(selection);
  state.series = series;
  const seq = ++series.seq;
  controls?.classList.remove('hide');
  $('#sel-series-manual')?.classList.add('hide');
  $('#sel-seasons').innerHTML = '<div class="meta"><span class="spin"></span> loading seasons…</div>';
  $('#sel-series-source').textContent = '';
  $('#sel-series-summary').textContent = '';
  $('#sel-episode-status').textContent = '';
  renderSeriesCandidates();
  try {
    const params = new URLSearchParams({ title: selection.title || '' });
    if (selection.year) params.set('year', String(selection.year));
    if (selection.movieboxSubjectId) params.set('subjectId', selection.movieboxSubjectId);
    const meta = (selection.entries || []).find((entry) => entry.imdbId || entry.tmdbId) || {};
    if (meta.tmdbId) params.set('tmdbId', meta.tmdbId);
    if (meta.imdbId) params.set('imdbId', meta.imdbId);
    const data = await api(`/api/find/series?${params}`, { silent: true });
    if (state.series !== series || seq !== series.seq) return;
    series.source = data.source || 'none';
    series.seasons = Array.isArray(data.seasons) ? data.seasons : [];
    series.subjectId = data.subjectId || series.subjectId;
    series.tmdbId = data.tmdbId || null;
    series.errors = Array.isArray(data.errors) ? data.errors : [];
    // What Watcharr knows about the show: seen episodes and the next one.
    series.watcharr = data.watcharr && typeof data.watcharr === 'object' ? data.watcharr : null;
    const seen = new Set((series.watcharr?.seen || []).map((ep) => seriesKey(ep.season, ep.episode)));
    if (!series.seasons.length) {
      renderSeriesManual();
      return;
    }
    // Default: first season, all episodes selected — the first episode group
    // auto-loads so the Formats area is not empty. With Watcharr progress:
    // the next episode's season from that episode on, seen ones left out.
    const next = series.watcharr?.next && series.seasons.some((entry) => entry.season === series.watcharr.next.season) ? series.watcharr.next : null;
    const firstSeason = next ? series.seasons.find((entry) => entry.season === next.season) : series.seasons[0];
    const firstEpisode = next ? next.episode : (firstSeason.episodes?.[0]?.episode ?? 1);
    for (const entry of series.seasons) {
      for (const ep of entry.episodes || []) {
        const key = seriesKey(entry.season, ep.episode);
        series.episodes.set(key, {
          season: entry.season,
          episode: ep.episode,
          name: ep.name || '',
          airDate: ep.airDate || null,
          seen: seen.has(key),
          selected: entry.season === firstSeason.season && ep.episode >= firstEpisode && !seen.has(key),
          status: 'idle',
          candidates: [],
          error: null,
          controller: null,
          open: entry.season === firstSeason.season && ep.episode === firstEpisode,
        });
      }
    }
    if (next) {
      // Earlier seasons are done: fold them so the picker opens where you are.
      for (const entry of series.seasons) if (entry.season < next.season) series.collapsed.add(entry.season);
    }
    renderSeriesPicker();
    renderSeriesCandidates();
    // Resolve the whole default selection in the background (the open
    // episode first — the queue is in S/E order).
    kickSeriesLoader();
  } catch (error) {
    if (state.series !== series) return;
    series.source = 'none';
    series.errors = [{ source: 'series', error: error.message }];
    renderSeriesManual();
  }
}

/** No season source answered: manual season/episode number inputs. */
function renderSeriesManual() {
  const series = state.series;
  $('#sel-series-source').textContent = 'manual entry';
  const host = $('#sel-seasons');
  if (host) {
    const reasons = (series?.errors || []).map((entry) => `${entry.source}: ${entry.error}`).join(' · ');
    host.innerHTML = `<div class="meta">No season list available${reasons ? ` — ${escapeHtml(reasons)}` : ''}. Add episodes by hand:</div>`;
  }
  $('#sel-series-manual')?.classList.remove('hide');
  updateSeriesSummary();
  renderSeriesCandidates();
}

function parseEpisodeList(text) {
  const out = new Set();
  for (const part of String(text || '').split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(trimmed);
    if (range) {
      const from = Math.min(Number(range[1]), Number(range[2]));
      const to = Math.max(Number(range[1]), Number(range[2]));
      for (let episode = from; episode <= Math.min(to, from + 200); episode++) {
        if (episode > 0) out.add(episode);
      }
    } else if (/^\d+$/.test(trimmed) && Number(trimmed) > 0) {
      out.add(Number(trimmed));
    }
  }
  return [...out].sort((a, b) => a - b);
}

function addManualEpisodes() {
  const series = state.series;
  if (!series) return;
  const season = Number($('#sel-manual-season')?.value) || 0;
  const episodes = parseEpisodeList($('#sel-manual-episodes')?.value);
  if (!season || !episodes.length) {
    toast('Enter a season and at least one episode (e.g. 1-8)', 'warn');
    return;
  }
  if (!series.seasons.some((entry) => entry.season === season)) {
    series.seasons.push({ season, name: `Season ${season}`, episodeCount: 0, episodes: [] });
    series.seasons.sort((a, b) => a.season - b.season);
  }
  const seasonEntry = series.seasons.find((entry) => entry.season === season);
  for (const episode of episodes) {
    const key = seriesKey(season, episode);
    if (!series.episodes.has(key)) {
      series.episodes.set(key, {
        season, episode, name: '', airDate: null,
        selected: true, status: 'idle', candidates: [], error: null, controller: null, open: false,
      });
    } else {
      series.episodes.get(key).selected = true;
    }
    if (!seasonEntry.episodes.some((item) => item.episode === episode)) {
      seasonEntry.episodes.push({ episode, name: `Episode ${episode}` });
      seasonEntry.episodes.sort((a, b) => a.episode - b.episode);
    }
  }
  if (series.source === 'none') series.source = 'manual';
  $('#sel-manual-episodes').value = '';
  renderSeriesPicker();
  renderSeriesCandidates();
  updateSeriesSummary();
}

function renderSeriesPicker() {
  const series = state.series;
  const host = $('#sel-seasons');
  if (!series || !host) return;
  const sourceLabel = {
    moviebox: 'MovieBox', tmdb: 'TMDB', manual: 'manual', loading: '…', none: 'manual entry',
  }[series.source] || series.source;
  const progress = series.watcharr;
  const progressNote = progress
    ? ` · Watcharr: ${String(progress.status || '').toLowerCase()}${Number(progress.finished) > 0 ? `, ${progress.finished} seen` : ''}${progress.next ? `, next ${seriesLabel(progress.next.season, progress.next.episode)}${progress.next.guessed ? '?' : ''}` : progress.complete ? ', all seen' : ''}`
    : '';
  $('#sel-series-source').textContent = series.seasons.length
    ? `${sourceLabel} · ${series.seasons.length} season(s)${progressNote}`
    : sourceLabel;
  $('#sel-series-manual')?.classList.toggle('hide', series.source !== 'none' && series.source !== 'manual');
  host.innerHTML = series.seasons.map((entry) => seasonCardMarkup(series, entry)).join('') || '<div class="meta">No seasons listed.</div>';
  updateSeriesSummary();
}

/**
 * One season card with its episode pills — shared by the Search tab and the
 * Mobile tab so both pickers are literally the same cards. The data attributes
 * are identical on both tabs on purpose: the listeners live on different
 * containers (#sel-seasons vs #mob-formats), so there is no cross-talk.
 */
/** Which episodes of this show the playlist already has (by show title + season + episode). */
function markEpisodesInPlaylist(series, groups) {
  const show = String(series.title || '').trim().toLowerCase();
  if (!show) return;
  const have = new Set(VMPlaylist.items()
    .filter((item) => item.group && String(item.group.show || '').trim().toLowerCase() === show)
    .map((item) => `${item.group.season}:${item.group.episode}`));
  for (const group of groups) {
    if (have.has(`${group.season}:${group.episode}`)) group.inPlaylist = true;
  }
}

function seasonCardMarkup(series, entry) {
  const groups = (entry.episodes || []).map((ep) => series.episodes.get(seriesKey(entry.season, ep.episode))).filter(Boolean);
  markEpisodesInPlaylist(series, groups);
  const selected = groups.filter((group) => group.selected).length;
  const loaded = groups.filter((group) => group.status === 'done' && (group.candidates || []).length).length;
  const loading = groups.filter((group) => group.status === 'loading' || group.status === 'queued').length;
  const queued = groups.filter((group) => group.selected && group.status === 'idle' && series.loader).length;
  const inPlaylist = groups.filter((group) => group.inPlaylist).length;
  const collapsed = series.collapsed.has(entry.season);
  const busy = series.addingSeason === entry.season;
  // The season is the unit: one checkbox selects it whole (there is no
  // per-episode pick — a season in the playlist means all of its episodes),
  // the pills only show what happened to each episode.
  const status = inPlaylist === groups.length && groups.length
    ? tag('in playlist', 'ok')
    : inPlaylist ? tag(`${inPlaylist}/${groups.length} in playlist`, 'warn') : '';
  return `<div class="season-card${selected && selected === groups.length ? ' on' : ''}" data-season-card="${entry.season}">
    <div class="season-card-head">
      <label class="season-check"><input type="checkbox" data-season-check="${entry.season}"${selected && selected === groups.length ? ' checked' : ''} aria-label="select season ${entry.season}"> <b>${escapeHtml(entry.name || `Season ${entry.season}`)}</b></label>
      <span class="mut">${groups.length} episode(s)${loaded ? ` · ${loaded} loaded` : ''}${loading ? ` · <span class="spin"></span> ${loading} loading` : ''}${queued ? ` · ${queued} queued` : ''}</span>
      ${status}
      <button type="button" class="btn sm pri" data-season-add="${entry.season}" ${busy || !groups.length ? 'disabled' : ''} title="put the whole season in the playlist: resolve every episode and add it in Full HD (1080p) — lower only when there is no 1080p">${busy ? '… adding' : '+ add season'}</button>
      <button type="button" class="foldbtn" data-season-toggle="${entry.season}" aria-expanded="${collapsed ? 'false' : 'true'}" title="${collapsed ? 'show' : 'hide'} episodes">${collapsed ? '▸' : '▾'}</button>
    </div>
    <div class="episode-pills${collapsed ? ' hide' : ''}">
      ${groups.map((group) => `<span class="ep-pill${group.selected ? ' on' : ''}${group.status === 'done' ? ' loaded' : ''}${group.status === 'loading' || group.status === 'queued' ? ' busy' : ''}${group.status === 'error' ? ' failed' : ''}${group.seen ? ' seen' : ''}${group.inPlaylist ? ' added' : ''}" title="${escapeHtml(group.name || `Episode ${group.episode}`)}${group.seen ? ' — seen (Watcharr)' : ''}${group.status === 'done' ? ` — ${(group.candidates || []).length} format(s) loaded` : ''}${group.status === 'error' ? ' — no format found' : ''}${group.inPlaylist ? ' — in the playlist' : ''}">
        <span>E${String(group.episode).padStart(2, '0')}</span>${group.inPlaylist ? '<span aria-hidden="true">✓</span>' : ''}
      </span>`).join('') || '<span class="meta">no episodes listed</span>'}
    </div>
  </div>`;
}

/**
 * Put a whole season in the playlist: select it, resolve every episode that
 * is not loaded yet, add each in Full HD (1080p; lower only when there is
 * no 1080p — seriesPreferredCandidate). Shared by the
 * Search tab and the Mobile tab through the `fns` they pass in.
 */
async function addSeasonToPlaylist(series, season, fns) {
  if (!series || series.addingSeason) return;
  const number = Number(season);
  const groups = [...series.episodes.values()].filter((group) => group.season === number);
  if (!groups.length) return;
  series.addingSeason = number;
  for (const group of groups) {
    group.selected = true;
    if (group.status === 'error') { group.status = 'idle'; group.candidates = []; group.error = null; } // one more try
  }
  fns.renderPicker();
  fns.renderCandidates();
  const unloaded = groups.filter((group) => group.status !== 'done').length;
  if (unloaded) toast(`Season ${number}: resolving ${unloaded} of ${groups.length} episode(s) in the background…`, 'info', 5000);
  let added = 0;
  let failed = 0;
  try {
    fns.kick();
    await fns.waitFor(groups);
    for (const group of groups.sort((a, b) => a.episode - b.episode)) {
      if (!(group.candidates || []).length) { failed += 1; continue; }
      const stream = await fns.addBest(group.season, group.episode);
      if (stream) { added += 1; group.inPlaylist = true; } else failed += 1;
    }
  } finally {
    series.addingSeason = null;
    fns.renderPicker();
    fns.renderCandidates();
  }
  toast(added
    ? `Season ${number}: ${added} episode(s) in the playlist${failed ? ` · ${failed} without a playable format` : ''}`
    : `Season ${number}: no episode could be added`, added ? 'ok' : 'warn', 7000);
}

function updateSeriesSummary() {
  const series = state.series;
  const host = $('#sel-series-summary');
  if (!host) return;
  if (!series) { host.textContent = ''; return; }
  const selected = seriesSelectedEpisodes();
  const loaded = selected.filter((group) => group.status === 'done').length;
  const loading = selected.filter((group) => group.status === 'loading').length;
  const queued = selected.filter((group) => group.status === 'queued' || (group.status === 'idle' && series.loader)).length;
  const failed = selected.filter((group) => group.status === 'error').length;
  host.textContent = selected.length
    ? `${selected.length} episode(s) selected · ${loaded} loaded${loading ? ` · ${loading} loading` : ''}${queued ? ` · ${queued} queued` : ''}${failed ? ` · ${failed} without a format` : ''}`
    : 'nothing selected';
}

function setSeasonSelection(season, selected) {
  const series = state.series;
  if (!series) return;
  for (const group of series.episodes.values()) {
    if (group.season !== Number(season)) continue;
    group.selected = selected;
    if (!selected && (group.status === 'loading' || group.status === 'queued')) { group.controller?.abort(); group.status = 'idle'; group.candidates = []; group.error = null; }
  }
  renderSeriesPicker();
  renderSeriesCandidates();
  if (selected) kickSeriesLoader();
}

function setAllSeasons(selected) {
  const series = state.series;
  if (!series) return;
  for (const group of series.episodes.values()) {
    group.selected = selected;
    if (!selected && (group.status === 'loading' || group.status === 'queued')) { group.controller?.abort(); group.status = 'idle'; group.candidates = []; group.error = null; }
  }
  renderSeriesPicker();
  renderSeriesCandidates();
  if (selected) kickSeriesLoader();
}

/* ---------------- per-episode on-demand resolve ---------------- */

function seriesEpisodeKey() {
  const selection = state.selection;
  return `${selection?.key || ''}|${selection?.activeSource || ''}`;
}

/**
 * Resolve one S/E across the selection's provider entries (cached: a loaded
 * episode is not re-resolved unless `force`). Renders progressively like the
 * movie path — each provider's answer appears as soon as it arrives.
 */
async function loadSeriesEpisode(season, episode, { force = false } = {}) {
  const selection = state.selection;
  const series = state.series;
  if (!selection || !series) return;
  const key = seriesKey(season, episode);
  const group = series.episodes.get(key);
  if (!group || !group.selected) return;
  if (group.status === 'loading') return;
  if (group.status === 'done' && !force && group.scopeKey === seriesEpisodeKey()) {
    renderSeriesCandidates();
    return;
  }
  group.controller?.abort();
  const controller = new AbortController();
  group.controller = controller;
  group.status = 'loading';
  group.error = null;
  group.candidates = [];
  group.scopeKey = seriesEpisodeKey();
  renderSeriesCandidates();
  updateSeriesSummary();
  const entries = selection.entries || [];
  const collected = [];
  const errors = [];
  let finished = 0;
  const render = () => {
    if (state.series !== series || group.controller !== controller) return;
    group.candidates = expandCandidateQualities(collected);
    renderSeriesCandidates();
    const playable = group.candidates.filter((candidate) => candidate.ok !== false).length;
    $('#sel-episode-status').textContent = finished < entries.length
      ? `${seriesLabel(season, episode)}: resolving ${finished}/${entries.length} provider(s) · ${playable} format(s) ready…`
      : `${seriesLabel(season, episode)}: ${playable}/${group.candidates.length} playable`;
  };
  await Promise.all(entries.map(async (entry) => {
    if (controller.signal.aborted) return;
    try {
      const data = await api('/api/find/resolve', {
        method: 'POST',
        silent: true,
        signal: controller.signal,
        body: {
          url: entry.url,
          sourceId: entry.sourceId,
          title: entry.title || selection.title,
          year: entry.year || selection.year || null,
          kind: entry.kind || selection.kind || 'series',
          season, episode,
          probe: true,
          useBrowser: entry.sourceId !== 'moviebox',
        },
      });
      if (controller.signal.aborted) return;
      for (const candidate of data.candidates || []) {
        collected.push({
          ...candidate,
          season, episode,
          sourceId: candidate.sourceId || entry.sourceId,
          _entry: entry,
        });
      }
      if (data.error) errors.push(data.error);
    } catch (error) {
      if (error?.name !== 'AbortError') errors.push(`${sourceName(entry.sourceId)}: ${error.message}`);
    } finally {
      finished += 1;
      render();
    }
  }));
  if (state.series !== series || group.controller !== controller) return;
  group.status = errors.length && !collected.length ? 'error' : 'done';
  group.error = group.status === 'error' ? errors[0] : (errors.length ? `${errors.length} provider(s) failed` : null);
  group.candidates = expandCandidateQualities(collected);
  group.controller = null;
  renderSeriesCandidates();
  updateSeriesSummary();
  const note = $('#sel-format-note');
  if (note) {
    const loaded = seriesLoadedEpisodes().length;
    const total = seriesSelectedEpisodes().length;
    note.textContent = `${loaded}/${total} episode(s) loaded — expand an episode to resolve it, or load everything selected.`;
  }
}

/**
 * "load selected": every selected episode through the background loader
 * (failed ones get another try; `force` reloads the loaded ones too), and
 * wait until they are all in.
 */
async function loadSelectedEpisodes({ announce = false, force = false } = {}) {
  const series = state.series;
  if (!series) return;
  const selected = seriesSelectedEpisodes();
  for (const group of selected) {
    if (group.status === 'error' || (force && group.status === 'done')) { group.status = 'idle'; group.candidates = []; group.error = null; }
  }
  const queue = seriesLoaderQueue(series);
  if (!queue.length && !series.loader) {
    if (announce) toast('Every selected episode is already loaded', 'info', 3000);
    return;
  }
  if (queue.length > 25) {
    toast(`Loading ${queue.length} episodes — each browser-source episode costs a full page sniff`, 'warn', 8000);
  }
  kickSeriesLoader();
  await waitForEpisodes(series, selected, () => state.series === series);
  if (state.series !== series) return;
  updateSeriesSummary();
  if (announce) {
    const loaded = seriesLoadedEpisodes().length;
    toast(loaded ? `${loaded} episode(s) loaded` : 'No episode formats resolved', loaded ? 'ok' : 'warn');
  }
}

/* ---------------- series Formats area: matrix + episode groups ---------------- */

function renderSeriesCandidates() {
  const series = state.series;
  const selection = state.selection;
  const host = $('#candidates');
  if (!host) return;
  if (!selection || selection.kind !== 'series' || !series) return;
  const selected = seriesSelectedEpisodes();
  if (series.source === 'loading') {
    host.innerHTML = '<div class="meta"><span class="spin"></span> loading seasons…</div>';
    return;
  }
  if (!selected.length) {
    host.innerHTML = '<div class="meta">Tick a season above (or press “+ add season”) — its episodes resolve on demand when expanded.</div>';
    return;
  }
  const rows = seriesMatrixRows();
  const loadedCount = seriesLoadedEpisodes().length;
  host.innerHTML = `
    ${rows.length ? seriesMatrixMarkup(rows, selected.length, loadedCount) : `<div class="meta">No episode loaded yet — expand one below or press “load selected”. ${selected.length} episode(s) selected.</div>`}
    <div class="episode-groups">
      ${selected.map((group) => seriesEpisodeGroupMarkup(group)).join('')}
    </div>`;
}

function seriesMatrixMarkup(rows, totalSelected, loadedCount) {
  return `<div class="quality-matrix" role="region" aria-label="Quality coverage across loaded episodes">
    <div class="cardhead">
      <h3 style="margin:0">Quality coverage</h3>
      <span class="mut">${loadedCount}/${totalSelected} episode(s) loaded</span>
    </div>
    <table>
      <thead><tr><th>Resolution</th><th>Episodes</th><th>Providers</th><th></th></tr></thead>
      <tbody>
        ${rows.map((row) => {
          const sample = row.episodes.slice(0, 6).map((entry) => seriesLabel(entry.season, entry.episode)).join(', ');
          const more = row.episodes.length > 6 ? ` +${row.episodes.length - 6} more` : '';
          return `<tr>
            <td><b>${escapeHtml(row.resolution || row.quality)}</b> ${row.playable === row.total && row.total ? tag('all playable', 'ok') : tag(`${row.playable}/${row.total} playable`, row.playable ? '' : 'err')}</td>
            <td><span class="mut">${row.episodes.length} episode(s)</span> ${escapeHtml(sample)}${escapeHtml(more)}</td>
            <td>${row.providers.map((id) => tag(sourceName(id) === id ? id : sourceName(id))).join('')}</td>
            <td><button type="button" class="btn sm pri" data-series-add-quality="${escapeHtml(row.quality)}" title="add one playlist item per episode in ${escapeHtml(row.resolution || row.quality)}">+ add all ${escapeHtml(row.resolution || row.quality)}</button></td>
          </tr>`;
        }).join('')}
      </tbody>
    </table>
  </div>`;
}

function seriesEpisodeGroupMarkup(group, providerCount = null) {
  const key = seriesKey(group.season, group.episode);
  const label = seriesLabel(group.season, group.episode);
  const status = group.status === 'loading'
    ? tag('loading…', 'info')
    : group.status === 'done'
      ? tag(`${(group.candidates || []).filter((c) => c.ok !== false).length}/${(group.candidates || []).length} playable`, (group.candidates || []).some((c) => c.ok !== false) ? 'ok' : 'err')
      : group.status === 'error'
        ? tag('failed', 'err')
        : group.status === 'queued'
          ? tag('queued', 'info')
          : tag('not loaded');
  const title = group.name && group.name !== `Episode ${group.episode}` ? ` — ${escapeHtml(group.name)}` : '';
  let body = '';
  if (group.status === 'loading') {
    // Desktop passes nothing (the Search selection owns the count); the Mobile
    // tab passes its own scoped entry count explicitly.
    const count = providerCount ?? (state.selection?.entries || []).length;
    body = `<div class="meta"><span class="spin"></span> resolving ${count} provider(s)…</div>`;
  } else if (group.status === 'done' && (group.candidates || []).length) {
    body = `<div class="ep-group-actions">
        <button type="button" class="btn sm pri" data-series-add-best="${key}" title="add this episode in Full HD when it has it, else the highest below 1080p">+ add ${escapeHtml(seriesQualityKey(seriesPreferredCandidate(group.candidates)))}</button>
        <button type="button" class="btn sm ghost" data-series-reload="${key}">↻ reload</button>
        ${group.error ? `<span class="mut">${escapeHtml(group.error)}</span>` : ''}
      </div>
      <div class="ep-candidates">
        ${(group.candidates || []).map((candidate, index) => seriesCandidateMarkup(candidate, key, index)).join('')}
      </div>`;
  } else if (group.status === 'done') {
    body = `<div class="meta">No formats for this episode. ${group.error ? escapeHtml(group.error) : ''}</div>
      <div class="ep-group-actions"><button type="button" class="btn sm ghost" data-series-reload="${key}">↻ retry</button></div>`;
  } else if (group.status === 'error') {
    body = `<div class="err-text">${escapeHtml(group.error || 'resolve failed')}</div>
      <div class="ep-group-actions"><button type="button" class="btn sm ghost" data-series-reload="${key}">↻ retry</button></div>`;
  } else {
    body = `<div class="ep-group-actions"><button type="button" class="btn sm" data-series-load="${key}">⤓ load ${escapeHtml(label)}</button></div>`;
  }
  return `<details class="ep-group" data-ep-group="${key}"${group.open ? ' open' : ''}>
    <summary><b>${escapeHtml(label)}</b>${title} ${status}
      <span class="mut">${(group.candidates || []).length ? `${(group.candidates || []).length} format(s)` : ''}</span></summary>
    <div class="ep-group-body">${body}</div>
  </details>`;
}

function seriesCandidateMarkup(candidate, key, index) {
  const probe = candidate.probe || null;
  const video = probe?.video ? `${probe.video.codec || '?'}${probe.video.fps ? ` ${probe.video.fps}fps` : ''}` : '';
  const audio = candidateAudioText(candidate);
  const bitrate = Number(candidate.bandwidth) || Number(probe?.bitrate) || 0;
  const ok = candidate.ok !== false;
  const quality = fmtResolution(candidate) || candidate.quality || candidate.label || 'format';
  const [season, episode] = key.split(':').map(Number);
  return `<div class="cand ${ok ? '' : 'bad'}">
    <div class="cand-main">
      <div class="cand-title">${escapeHtml(quality)}
        ${tag(sourceName(candidate.sourceId), 'alt')}
        ${tag(seriesLabel(season, episode))}
        ${ok ? tag('playable', 'ok') : tag('unplayable', 'err')}</div>
      <div class="cand-meta">${video ? tag(video) : ''}${audio ? tag(audio) : ''}${probe?.durationSec ? tag(fmtDuration(probe.durationSec)) : ''}${bitrate ? tag(`${Math.round(bitrate / 1000)} kbps`) : ''}</div>
      <div class="mono cand-url">${escapeHtml(String(candidate.url || '').slice(0, 160))}</div>
      ${candidate.error ? `<div class="err-text">${escapeHtml(candidate.error)}</div>` : ''}
    </div>
    <div class="cand-side">
      <button class="btn sm pri" data-series-add="${key}:${index}" ${ok ? '' : 'disabled'}>+ add ${escapeHtml(quality)}</button>
      <button class="btn sm ghost" data-probe-url="${escapeHtml(candidate.url || '')}">probe</button>
    </div>
  </div>`;
}

async function addSeriesCandidate(key, index, button) {
  const series = state.series;
  if (!series) return;
  const [season, episode] = String(key).split(':').map(Number);
  const group = series.episodes.get(seriesKey(season, episode));
  const candidate = group?.candidates?.[index];
  if (!candidate) return;
  if (button) button.disabled = true;
  try {
    await addCandidateToPlaylist(-1, { candidate, season, episode, button });
  } finally {
    renderSeriesCandidates();
  }
}

/* ---------------- selection subtitles (same panel the old UI had) ---------------- */

async function openSelectionSubtitles() {
  const selection = state.selection;
  if (!selection) return;
  const panel = $('#sel-subtitle-panel');
  panel.classList.remove('hide');
  const items = VMPlaylist.items();
  const suggested = items.find((item) => titleKey(item.title) === titleKey(selection.title)) || null;
  $('#sel-subtitle-target').innerHTML = `${escapeHtml(selection.title)}${selection.year ? ` (${selection.year})` : ''}
    <span id="sel-subtitle-video"></span>
    <div class="row" style="margin-top:6px">attach to
      <select id="sel-subtitle-item" style="width:auto">
        <option value="">(pick a playlist item…)</option>
        ${items.map((item) => `<option value="${escapeHtml(item.streamId)}"${suggested && suggested.streamId === item.streamId ? ' selected' : ''}>${escapeHtml(item.title)}${item.year ? ` (${item.year})` : ''}</option>`).join('')}
      </select></div>`;
  $('#sel-subtitle-count').textContent = 'searching…';
  const host = $('#sel-subtitle-results');
  host.innerHTML = '<div class="meta" style="padding:14px">searching the enabled providers…</div>';
  try {
    const firstSeries = selection.kind === 'series' ? seriesSelectedEpisodes()[0] : null;
    // With the matching playlist item the server knows the video (length,
    // fps, file hash) and ranks by fit; the facts come back for display.
    const data = await api('/api/subtitles/search', {
      method: 'POST',
      silent: true,
      body: { streamId: suggested?.streamId || null, title: selection.title, year: selection.year || null, kind: selection.kind || 'movie', season: selection.season || firstSeries?.season || null, episode: selection.episode || firstSeries?.episode || null },
    });
    state.findSubtitleResults = data.results || [];
    state.findSubtitleHidden = data.hidden || [];
    state.findSubtitleAttached = data.attached || null;
    state.findSubtitleShowHidden = false;
    state.findSubtitleAnswer = data;
    const videoHost = $('#sel-subtitle-video');
    if (videoHost) videoHost.innerHTML = videoMetaTags(data.video);
    renderFindSubtitles();
  } catch (error) {
    $('#sel-subtitle-count').textContent = '';
    host.innerHTML = `<div class="meta" style="padding:14px">${escapeHtml(error.message)}</div>`;
  }
}

/**
 * The video's own technical facts, as one line of tags next to its title:
 * duration · 1920×1080 · h264 · 23.976 fps · 5.2 Mb/s · aac 5.1 · matroska
 * (server: videoSummaryFor() in src/subtitles/index.js).
 */
function videoMetaTags(video) {
  if (!video) return '';
  const parts = [];
  if (video.durationSec) parts.push(fmtDuration(video.durationSec));
  if (video.resolution) parts.push(video.resolution + (video.hdr ? ' HDR' : '') + (video.interlaced ? ' (i)' : ''));
  if (video.videoCodec) parts.push(video.videoCodec + (video.profile ? ` ${video.profile}` : ''));
  if (video.fps) parts.push(`${video.fps} fps${video.nominalFps && Math.abs(video.nominalFps - video.fps) > 0.5 ? ` (nominal ${video.nominalFps})` : ''}`);
  const bitrate = video.bitrate || video.videoBitrate;
  if (bitrate) parts.push(`${(bitrate / 1e6).toFixed(bitrate >= 1e7 ? 0 : 1)} Mb/s`);
  if (video.audioCodec) {
    const ch = video.audioChannels;
    const layout = ch === 6 ? '5.1' : ch === 8 ? '7.1' : ch === 2 ? 'stereo' : ch ? `${ch}ch` : '';
    parts.push(`${video.audioCodec}${layout ? ` ${layout}` : ''}${video.audioTracks > 1 ? ` ×${video.audioTracks}` : ''}`);
  }
  if (video.subtitleTracks) parts.push(`${video.subtitleTracks} embedded sub${video.subtitleTracks > 1 ? 's' : ''}`);
  if (video.container) parts.push(String(video.container).split(',')[0]);
  if (video.sizeBytes) parts.push(fmtBytes(video.sizeBytes));
  if (!parts.length) return '';
  return `<span class="video-meta">${parts.map((part) => tag(part, 'info')).join(' ')}</span>`;
}

/**
 * "nothing matched "Léon: The Professional" (1994) exactly — searched again
 * as "Leon"" — when the server had to loosen the query to find anything.
 */
function relaxedSearchNote(data) {
  if (!data?.relaxed) return '';
  const wanted = `${data.target?.title || data.title || ''}${data.target?.year || data.year ? ` (${data.target?.year || data.year})` : ''}`;
  const steps = Array.isArray(data.attempts) && data.attempts.length
    ? ` title="${escapeHtml(data.attempts.map((a) => `${a.relaxed || 'exact'}: ${a.found} hit(s)${a.dropped ? `, ${a.dropped} unrelated` : ''}`).join('\n'))}"` : '';
  const found = Number(data.results?.length ?? data.found) || 0;
  return `<span class="tag warn"${steps}>${found ? 'nothing matched' : 'still nothing after'} ${escapeHtml(wanted)} exactly — searched again ${escapeHtml(data.relaxed)}</span>`;
}

/** "12 unrelated hits hidden (title/year did not match)" — after a search answer. */
function droppedHitsNote(data) {
  const n = Number(data?.dropped) || 0;
  if (!n) return '';
  const examples = Array.isArray(data.droppedExamples) && data.droppedExamples.length
    ? ` title="${escapeHtml(data.droppedExamples.join('\n'))}"` : '';
  return `<span class="mut"${examples}>· ${n} unrelated hit${n > 1 ? 's' : ''} hidden (title/year did not match)</span>`;
}

/**
 * The ranking's reasons as tags: "exact file match", "25 fps ✓",
 * "timed for 25 fps, video is 23.976 — drift likely", "SDH" …
 * (server: rankResult() in src/subtitles/util.js).
 */
function subtitleNoteTags(result) {
  const notes = Array.isArray(result?.notes) ? result.notes : [];
  return notes.slice(0, 5).map((note) => tag(note.text, note.tone === 'ok' ? 'ok' : note.tone === 'warn' ? 'warn' : '')).join(' ');
}

/** One line about what fetchSubtitle() measured — for the toast after an attach. */
function subtitleCheckSummary(data) {
  if (!data) return '';
  if (data.adjustment?.scale) return ` — timing rescaled ×${data.adjustment.scale} (${data.adjustment.label || 'frame-rate drift'})`;
  const check = data.check;
  if (!check || !Array.isArray(check.reasons) || !check.reasons.length) return '';
  if (check.verdict === 'good') return ` — ${check.reasons[0]}`;
  if (check.verdict === 'suspect' || check.verdict === 'bad') return ` — check the timing: ${check.reasons.join('; ')}`;
  return '';
}

/** Is this hit the same subtitle file as that one (same provider, same id / file / link)? */
function sameSubtitle(a, b) {
  if (!a || !b || !a.providerId || a.providerId !== b.providerId) return false;
  if (a.fileId && b.fileId) return String(a.fileId) === String(b.fileId);
  if (a.id && b.id) return String(a.id) === String(b.id);
  if (a.url && b.url) return a.url === b.url;
  return Boolean(a.release && b.release && a.release === b.release && (a.language || '') === (b.language || ''));
}

const SUBTITLE_META_FIELDS = [
  ['title', 'title'], ['year', 'year'], ['filename', 'file'], ['format', 'format'], ['encoding', 'encoding'],
  ['sizeBytes', 'size', (v) => fmtBytes(v)], ['cds', 'CDs', (v) => (v > 1 ? `${v} CDs` : null)],
  ['fps', 'fps', (v) => `${v} fps`], ['videoDurationMs', 'video', (v) => fmtDuration(v / 1000)],
  ['lastTimestampMs', 'last cue', (v) => fmtDuration(v / 1000)],
  ['downloads', 'downloads', (v) => `${v} downloads`], ['rating', 'rating', (v) => `★ ${v}`], ['votes', 'votes', (v) => `${v} votes`],
  ['uploader', 'uploader'], ['uploaderRank', 'rank'], ['uploadedAt', 'uploaded', (v) => String(v).slice(0, 10)],
  ['matchedBy', 'matched by'], ['hashMatch', 'exact file match', 'flag'], ['episodeMatch', 'episode match', 'flag'],
  ['trusted', 'trusted uploader', 'flag'], ['featured', 'featured', 'flag'], ['hd', 'HD', 'flag'],
  ['hearingImpaired', 'SDH / hearing impaired', 'flag'], ['foreignPartsOnly', 'foreign parts only', 'flag'],
  ['machineTranslated', 'machine translated', 'flag'], ['aiTranslated', 'AI translated', 'flag'], ['bad', 'flagged bad', 'flag'],
  ['imdb', 'imdb'], ['score', 'rank score', (v) => `score ${v}`], ['cues', 'cues', (v) => `${v} cues`],
  ['offsetMs', 'offset', (v) => `offset ${v > 0 ? '+' : ''}${v} ms`],
];

/**
 * Every fact a provider gave about a subtitle, as chips — "file", "fps",
 * "uploader", "uploaded", the flags — plus an "all fields" fold-out with the
 * raw key/value pairs (ids, links, comments) for the curious.
 */
function subtitleMetaChips(result) {
  if (!result) return '';
  const chips = [];
  for (const [key, label, format] of SUBTITLE_META_FIELDS) {
    const value = result[key];
    if (value === null || value === undefined || value === '' || value === false) continue;
    if (format === 'flag') { if (value === true) chips.push(`<span class="chip">${escapeHtml(label)}</span>`); continue; }
    const text = typeof format === 'function' ? format(value) : `${label} ${value}`;
    if (text) chips.push(`<span class="chip" title="${escapeHtml(label)}">${escapeHtml(String(text))}</span>`);
  }
  if (result.check?.verdict) chips.push(`<span class="chip ${result.check.verdict === 'good' ? 'ok' : result.check.verdict === 'bad' ? 'bad' : 'warn'}" title="${escapeHtml((result.check.reasons || []).join('; '))}">timing ${escapeHtml(result.check.verdict)}</span>`);
  if (result.adjustment?.scale) chips.push(`<span class="chip warn">rescaled ×${result.adjustment.scale}</span>`);
  const skip = new Set(['notes', 'srt', 'hidden', 'hiddenReason', 'check', 'adjustment', 'headers', 'referer']);
  const rows = Object.entries(result)
    .filter(([key, value]) => !skip.has(key) && value !== null && value !== undefined && value !== '' && typeof value !== 'object')
    .map(([key, value]) => `<tr><th>${escapeHtml(key)}</th><td>${/^https?:\/\//.test(String(value)) ? `<a href="${escapeHtml(String(value))}" target="_blank" rel="noopener">${escapeHtml(String(value))}</a>` : escapeHtml(String(value))}</td></tr>`);
  return `<div class="sub-chips">${chips.join('')}
    <details class="sub-all"><summary>all fields (${rows.length})</summary><table>${rows.join('')}</table></details></div>`;
}

/** The header line for what is attached to the item right now. */
function attachedSubtitleMarkup(attached) {
  if (!attached) return '';
  const when = attached.attachedAt ? ` · ${new Date(attached.attachedAt).toLocaleString()}` : '';
  return `<div class="sub-attached">
    <div>${tag('✓ attached now', 'ok')} ${tag(attached.language || '??', 'alt')} ${tag(attached.providerId || 'file')}${attached.auto ? ` ${tag('picked automatically')}` : ''}
      <span class="meta">${escapeHtml(attached.release || attached.title || attached.filename || '')}${when}</span></div>
    ${subtitleMetaChips(attached)}
  </div>`;
}

/**
 * One search hit. `actions` is the button HTML for the scope; `attached` is
 * the item's current subtitle so the same file is marked as already there;
 * a hidden hit carries `hiddenReason` and is shown dimmed with that reason.
 */
function subtitleRowMarkup(result, index, scope, { actions = null, attached = null, list = 'results' } = {}) {
  const isAttached = sameSubtitle(result, attached);
  const buttons = actions !== null ? actions : `
      <button class="btn sm ghost" data-download-sub="${index}" data-scope="${scope}" data-list="${list}">⤓ download .srt</button>
      <button class="btn sm pri" data-attach-sub="${index}" data-scope="${scope}" data-list="${list}"${isAttached ? ' disabled' : ''}>${isAttached ? '✓ attached' : 'attach to playlist'}</button>`;
  return `<div class="pick-row${isAttached ? ' is-attached' : ''}${result.hidden ? ' is-hidden' : ''}">
    <div class="pick-main">
      <div>${isAttached ? tag('✓ attached to this title', 'ok') : ''}${result.hidden ? tag(`hidden: ${result.hiddenReason || 'did not match'}`, 'warn') : ''}
        ${tag(result.language || '??', 'alt')} ${tag(result.providerId || '—')}
        ${subtitleNoteTags(result)}</div>
      <div class="meta">${escapeHtml(result.release || result.title || '')}</div>
      ${subtitleMetaChips(result)}
    </div>
    <div class="row">${buttons}</div>
  </div>`;
}

/** The "show N hidden" toggle for a search answer with dropped hits. */
function hiddenToggleMarkup(data, scope, shown, blockIndex = 0) {
  const n = Array.isArray(data?.hidden) ? data.hidden.length : 0;
  if (!n) return '';
  return `<button class="btn sm ghost" data-toggle-hidden="${scope}" data-block="${blockIndex}">${shown ? 'hide' : 'show'} ${n} hidden subtitle${n > 1 ? 's' : ''}</button>`;
}

/** The hidden hits as a section of their own, with a heading, so a toggle can scroll to it. */
function hiddenSectionMarkup(rows, scope, blockIndex = 0) {
  return `<div class="sub-hidden" id="sub-hidden-${scope}-${blockIndex}">
    <div class="meta" style="padding:10px 0 4px">hidden — the title or year did not match this film (they can still be attached):</div>
    ${rows.join('') || '<div class="meta" style="padding:6px 0">none in this language</div>'}
  </div>`;
}

/** After a "show hidden" click: bring that section into view, it sits below the results. */
function revealHiddenSection(scope, blockIndex = 0) {
  const section = $(`#sub-hidden-${scope}-${blockIndex}`);
  if (section && typeof section.scrollIntoView === 'function') section.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

function subtitleDownloadName(result, selection = {}) {
  const title = String(selection.title || result.title || result.release || 'subtitle')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'subtitle';
  const year = Number(selection.year) || Number(result.year) || '';
  const language = String(result.language || 'sub').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 8) || 'sub';
  return `${title}${year ? `-${year}` : ''}.${language}.srt`;
}

/** The selection popup's subtitle list: attached header, results, the hidden ones on request. */
function renderFindSubtitles() {
  const host = $('#sel-subtitle-results');
  const data = state.findSubtitleAnswer || {};
  const results = state.findSubtitleResults || [];
  const hidden = state.findSubtitleHidden || [];
  const attached = state.findSubtitleAttached || null;
  $('#sel-subtitle-count').innerHTML = `${results.length} result(s) ${droppedHitsNote(data)} ${relaxedSearchNote(data)} ${hiddenToggleMarkup({ hidden }, 'find', state.findSubtitleShowHidden)}`;
  host.innerHTML = attachedSubtitleMarkup(attached)
    + (results.length
      ? results.slice(0, 40).map((result, index) => subtitleRowMarkup(result, index, 'find', { attached })).join('')
      : '<div class="meta" style="padding:14px">no subtitles found</div>')
    + (state.findSubtitleShowHidden && hidden.length
      ? hiddenSectionMarkup(hidden.map((result, index) => subtitleRowMarkup(result, index, 'find', { attached, list: 'hidden' })), 'find')
      : `<div class="row" style="padding:6px 14px">${hiddenToggleMarkup({ hidden }, 'find', false)}</div>`);
}

/** Download a provider result without requiring the title to be in the playlist. */
async function downloadSubtitle(result, selection = state.selection || {}) {
  if (!result?.providerId) return;
  const data = await api('/api/subtitles/download', {
    method: 'POST',
    body: { result, push: false },
    silent: true,
  });
  if (!data.srt) throw new Error('the subtitle provider returned an empty file');
  const blob = new Blob([data.srt], { type: 'application/x-subrip;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = subtitleDownloadName(result, selection);
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(`Downloaded ${link.download}`, 'ok');
}

async function attachSubtitle(result, { streamId = null, language = null } = {}) {
  if (!streamId) {
    toast('Pick the playlist item this subtitle belongs to first', 'warn');
    return;
  }
  const data = await api(`/api/playlist/items/${encodeURIComponent(streamId)}/subtitle`, {
    method: 'POST',
    body: { result, language: language || result.language || '' },
  });
  await VMPlaylist.refresh({ render: currentPage === 'list' });
  const doubtful = data?.check?.verdict === 'suspect' || data?.check?.verdict === 'bad';
  toast(`Subtitle attached to the playlist item (${result.language || 'srt'})${subtitleCheckSummary(data)}`, doubtful && !data?.adjustment ? 'warn' : 'ok');
  return data;
}

/* ---------------- URL resolve tab ---------------- */

async function doResolveFromUrl() {
  const url = ($('#u-url')?.value || '').trim();
  if (!url) {
    toast('Paste the movie/series or player URL first', 'warn');
    return;
  }
  ui.search.url = url;
  ui.search.urlTitle = $('#u-title').value;
  ui.search.urlYear = $('#u-year').value;
  ui.search.urlKind = $('#u-kind').value;
  ui.search.urlSeason = $('#u-season').value;
  ui.search.urlEpisode = $('#u-episode').value;
  saveSearchState();
  const seq = ++resolveSeq;
  resolveAbort?.abort();
  resolveAbort = new AbortController();
  clearSelection();
  state.selection = {
    key: `url:${url}`,
    title: $('#u-title').value.trim() || url.replace(/^https?:\/\//, '').slice(0, 80),
    year: Number($('#u-year').value) || null,
    kind: $('#u-kind').value || 'movie',
    poster: '',
    entries: [],
    season: Number($('#u-season').value) || 0,
    episode: Number($('#u-episode').value) || 0,
    fromUrl: true,
  };
  state.resolving = true;
  $('#sel-name').textContent = state.selection.title;
  $('#sel-meta').textContent = 'scraping the pasted URL…';
  $('#candidates').innerHTML = '<div class="meta">resolving and probing…</div>';
  $('#btn-resolve').disabled = true;
  try {
    const data = await api('/api/find/resolve', {
      method: 'POST',
      body: {
        url,
        title: $('#u-title').value.trim() || undefined,
        year: Number($('#u-year').value) || undefined,
        kind: $('#u-kind').value,
        season: Number($('#u-season').value) || 0,
        episode: Number($('#u-episode').value) || 0,
        probe: $('#u-probe').checked,
        useBrowser: $('#u-browser').checked,
      },
      silent: true,
      signal: resolveAbort.signal,
    });
    if (seq !== resolveSeq) return;
    state.candidates = expandCandidateQualities((data.candidates || []).map((candidate) => ({ ...candidate, _entry: { sourceId: candidate.sourceId } })));
    state.resolving = false;
    renderCandidates(state.candidates, {});
    $('#sel-meta').textContent = `${state.candidates.length} quality option(s) found${data.error ? ` — ${data.error}` : ''}`;
    renderSelectionActions();
  } catch (error) {
    if (error.name === 'AbortError') return;
    state.resolving = false;
    $('#candidates').innerHTML = `<div class="meta">${escapeHtml(error.message)}</div>`;
  } finally {
    $('#btn-resolve').disabled = false;
  }
}

/* ---------------- find wiring ---------------- */

/**
 * "✓ enable all" / "✕ disable all" on the Search tab. These switch every
 * source on or off the same way the source check (scheduled and "Test now")
 * and a click on a source name do: the enablement is persisted in config
 * (`POST /api/sources/enabled`), not just a per-session tick. Otherwise
 * "enable all" left the sources the check had switched off out of the search
 * and "disable all" only unticked them for this page load.
 */
async function setEverySourceEnabled(enabled) {
  const ids = state.sources.map((source) => source.id);
  if (!ids.length) {
    toast('No sources to change', 'warn');
    return;
  }
  try {
    const data = await api('/api/sources/enabled', {
      method: 'POST',
      body: { sources: ids.map((id) => ({ id, enabled })) },
    });
    // The server answers the reloaded source list — tick the ones now enabled.
    if (Array.isArray(data?.sources)) state.sources = data.sources;
    else await loadSources();
    state.selectedSources = state.sources.filter((source) => !sourceIsOff(source)).map((source) => source.id);
    saveSearchState();
    renderSourceChips();
    renderSourceHealth();
    renderMobSourceChips();
    toast(enabled ? 'Every source is enabled for Search' : 'Every source is disabled for Search', 'ok', 2500);
  } catch (error) {
    toast(`Could not ${enabled ? 'enable' : 'disable'} the sources: ${error?.message || error}`, 'err');
  }
}

function wireFind() {
  $$('#find-tabs button').forEach((button) => button.addEventListener('click', () => setFindTab(button.dataset.t)));
  $('#btn-search')?.addEventListener('click', doSearch);
  $('#btn-search-discover')?.addEventListener('click', () => openDiscoveryModal('find'));
  $('#btn-search-watchlist')?.addEventListener('click', () => openDiscoveryModal('find', 'watchlist'));
  $('#btn-search-test-now')?.addEventListener('click', testSourcesNow);
  $('#q')?.addEventListener('keydown', (event) => { if (event.key === 'Enter') doSearch(); });
  $('#btn-sources-all')?.addEventListener('click', () => setEverySourceEnabled(true));
  $('#btn-sources-none')?.addEventListener('click', () => setEverySourceEnabled(false));
  $('#source-chips')?.addEventListener('click', (event) => {
    const chip = event.target.closest('.chip');
    if (!chip) return;
    const id = chip.dataset.id;
    const source = state.sources.find((entry) => entry.id === id);
    const wasOn = state.selectedSources.includes(id) && !sourceIsOff(source);
    if (wasOn) {
      state.selectedSources = state.selectedSources.filter((value) => value !== id);
      renderSourceChips();
      saveSearchState();
      return;
    }
    // An off chip is ticked again by switching the source back on — asking for
    // it in a search while leaving it disabled would silently search nothing.
    if (sourceIsOff(source)) {
      api('/api/sources/enabled', { method: 'POST', body: { sources: [{ id, enabled: true }] }, silent: true })
        .then(() => {
          state.selectedSources = [...new Set([...state.selectedSources, id])];
          saveSearchState();
          return loadSources();
        })
        .catch((error) => toast(`Could not enable ${source?.name || id}: ${error?.message || error}`, 'err'));
      return;
    }
    state.selectedSources = [...new Set([...state.selectedSources, id])];
    renderSourceChips();
    saveSearchState();
  });
  $('#source-chips')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.target.closest('.chip')?.click(); }
  });
  ['q', 'q-type', 'q-moviebox'].forEach((id) => $(`#${id}`)?.addEventListener('change', () => {
    ui.search.q = $('#q').value;
    ui.search.type = $('#q-type').value;
    ui.search.moviebox = $('#q-moviebox').checked;
    saveSearchState();
  }));
  ['u-url', 'u-title', 'u-year', 'u-season', 'u-episode'].forEach((id) => $(`#${id}`)?.addEventListener('input', () => {
    ui.search.url = $('#u-url').value;
    ui.search.urlTitle = $('#u-title').value;
    ui.search.urlYear = $('#u-year').value;
    ui.search.urlSeason = $('#u-season').value;
    ui.search.urlEpisode = $('#u-episode').value;
    saveSearchState();
  }));
  $('#u-kind')?.addEventListener('change', () => { ui.search.urlKind = $('#u-kind').value; saveSearchState(); });
  $('#btn-resolve')?.addEventListener('click', doResolveFromUrl);
  $('#results-title-filter')?.addEventListener('input', debounce(() => applyTitleFilter($('#results-title-filter').value), 200));
  // Filtering, not selecting: the box narrows the list, the cards resolve.
  $('#results-title-select')?.addEventListener('change', () => applyTitlePick($('#results-title-select').value));
  $('#results-provider-filter')?.addEventListener('change', () => {
    ui.providerFilter = $('#results-provider-filter').value;
    renderResults();
  });
  $('#results-kind-filter')?.addEventListener('change', () => {
    ui.kindFilter = $('#results-kind-filter').value;
    renderResults();
  });
  $('#results-sort')?.addEventListener('change', () => {
    ui.resultsSort = $('#results-sort').value;
    writeStoredText(RESULT_SORT_KEY, ui.resultsSort);
    renderResults();
  });
  $('#results-view')?.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-view]');
    if (!button) return;
    ui.resultsView = button.dataset.view;
    writeStoredText(RESULT_VIEW_KEY, ui.resultsView);
    updateResultsViewButtons();
    renderResults();
  });
  $('#results')?.addEventListener('click', (event) => {
    // A provider chip inside a card: only that provider's formats.
    const provider = event.target.closest('[data-provider]');
    if (provider) {
      const card = provider.closest('[data-group]');
      selectGroup((state.groups || []).find((group) => group.key === card?.dataset.group), { sourceId: provider.dataset.provider || '' });
      return;
    }
    if (event.target.closest('[data-open-formats]')) {
      const card = event.target.closest('[data-group]');
      selectGroup((state.groups || []).find((group) => group.key === card?.dataset.group));
      return;
    }
  });
  // The same switch in the Selected-title panel (all providers ↔ one provider).
  $('#sel-providers')?.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-sel-provider]');
    if (!chip) return;
    const group = (state.groups || []).find((candidate) => candidate.key === state.selection?.key);
    if (group) selectGroup(group, { sourceId: chip.dataset.selProvider || '' });
  });
  $('#candidates')?.addEventListener('click', (event) => {
    const add = event.target.closest('[data-add-candidate]');
    if (add) { addCandidateToPlaylist(Number(add.dataset.addCandidate)); return; }
    const seriesAdd = event.target.closest('[data-series-add]');
    if (seriesAdd) {
      const [season, episode, index] = String(seriesAdd.dataset.seriesAdd).split(':');
      addSeriesCandidate(`${season}:${episode}`, Number(index), seriesAdd);
      return;
    }
    const seriesBest = event.target.closest('[data-series-add-best]');
    if (seriesBest) {
      const [season, episode] = String(seriesBest.dataset.seriesAddBest).split(':').map(Number);
      addEpisodeBestToPlaylist(season, episode, seriesBest);
      return;
    }
    const seriesQuality = event.target.closest('[data-series-add-quality]');
    if (seriesQuality) {
      seriesQuality.disabled = true;
      addQualityToPlaylist(seriesQuality.dataset.seriesAddQuality)
        .finally(() => { seriesQuality.disabled = false; });
      return;
    }
    const seriesLoad = event.target.closest('[data-series-load]');
    if (seriesLoad) {
      const [season, episode] = String(seriesLoad.dataset.seriesLoad).split(':').map(Number);
      const group = state.series?.episodes.get(seriesKey(season, episode));
      if (group) group.open = true;
      loadSeriesEpisode(season, episode);
      return;
    }
    const seriesReload = event.target.closest('[data-series-reload]');
    if (seriesReload) {
      const [season, episode] = String(seriesReload.dataset.seriesReload).split(':').map(Number);
      loadSeriesEpisode(season, episode, { force: true });
      return;
    }
    const probe = event.target.closest('[data-probe-url]');
    if (probe) probeUrl(probe.dataset.probeUrl);
  });
  // Expanding an episode group resolves it on demand (first open only).
  $('#candidates')?.addEventListener('toggle', (event) => {
    const group = event.target?.closest?.('[data-ep-group]');
    if (!group || !group.open) return;
    const [season, episode] = String(group.dataset.epGroup).split(':').map(Number);
    const entry = state.series?.episodes.get(seriesKey(season, episode));
    if (entry) entry.open = true;
    if (entry && entry.status !== 'done' && entry.status !== 'loading') {
      loadSeriesEpisode(season, episode);
    }
  }, true);
  $('#btn-sel-subs-close')?.addEventListener('click', () => $('#sel-subtitle-panel')?.classList.add('hide'));
  const toggleFindHidden = () => {
    state.findSubtitleShowHidden = !state.findSubtitleShowHidden;
    renderFindSubtitles();
    if (state.findSubtitleShowHidden) revealHiddenSection('find');
  };
  $('#sel-subtitle-count')?.addEventListener('click', (event) => {
    if (event.target.closest('[data-toggle-hidden]')) toggleFindHidden();
  });
  $('#sel-subtitle-results')?.addEventListener('click', (event) => {
    if (event.target.closest('[data-toggle-hidden]')) { toggleFindHidden(); return; }
    const listOf = (el) => (el.dataset.list === 'hidden' ? state.findSubtitleHidden || [] : state.findSubtitleResults || []);
    const download = event.target.closest('[data-download-sub]');
    if (download) {
      const result = listOf(download)[Number(download.dataset.downloadSub)];
      download.disabled = true;
      downloadSubtitle(result)
        .catch((error) => toast(`Subtitle download failed: ${error.message}`, 'err'))
        .finally(() => { download.disabled = false; });
      return;
    }
    const button = event.target.closest('[data-attach-sub]');
    if (!button) return;
    const result = listOf(button)[Number(button.dataset.attachSub)];
    const target = $('#sel-subtitle-item')?.value;
    button.disabled = true;
    attachSubtitle(result, { streamId: target })
      .then((data) => {
        $('#sel-subtitle-selection')?.classList.remove('hide');
        $('#sel-subtitle-selection').textContent = `attached to ${target}`;
        state.findSubtitleAttached = { ...result, language: data?.language || result.language, cues: data?.cues, check: data?.check, adjustment: data?.adjustment, attachedAt: new Date().toISOString() };
        renderFindSubtitles();
      })
      .catch((error) => { toast(error.message, 'err'); button.disabled = false; });
  });
  // Series picker: season cards + episode pills + manual fallback.
  $('#sel-seasons')?.addEventListener('change', (event) => {
    const seasonCheck = event.target.closest('[data-season-check]');
    if (seasonCheck) {
      setSeasonSelection(seasonCheck.dataset.seasonCheck, seasonCheck.checked);
      return;
    }
  });
  $('#sel-seasons')?.addEventListener('click', (event) => {
    const add = event.target.closest('[data-season-add]');
    if (add) { addSeasonBest(add.dataset.seasonAdd); return; }
    const toggle = event.target.closest('[data-season-toggle]');
    if (toggle) {
      const season = Number(toggle.dataset.seasonToggle);
      if (state.series?.collapsed.has(season)) state.series.collapsed.delete(season);
      else state.series?.collapsed.add(season);
      renderSeriesPicker();
    }
  });
  $('#btn-sel-series-all')?.addEventListener('click', () => setAllSeasons(true));
  $('#btn-sel-series-clear')?.addEventListener('click', () => setAllSeasons(false));
  $('#btn-sel-series-load')?.addEventListener('click', () => loadSelectedEpisodes({ announce: true }));
  $('#btn-sel-manual-add')?.addEventListener('click', addManualEpisodes);
  $('#sel-manual-episodes')?.addEventListener('keydown', (event) => { if (event.key === 'Enter') addManualEpisodes(); });
  document.addEventListener('click', (event) => {
    if (event.target.closest('[data-go-list]')) go('list');
    const open = event.target.closest('[data-open-stream]');
    if (open) { VMPlaylist.openMetadata(open.dataset.openStream, { popup: true }); }
  });
  $('#dash-jobs')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-cancel]');
    if (button) {
      api(`/api/jobs/${button.dataset.cancel}/cancel`, { method: 'POST' })
        .then(() => loadJobs())
        .catch(() => {});
    }
  });
  $('#dash-sources')?.addEventListener('click', (event) => {
    const toggle = event.target.closest('[data-source-toggle]');
    if (toggle) {
      const source = state.sources.find((s) => s.id === toggle.dataset.sourceToggle);
      if (source) {
        api('/api/sources/enabled', { method: 'POST', body: { sources: [{ id: source.id, enabled: !source.enabled }] } })
          .then(() => loadSources())
          .catch(() => {});
      }
      return;
    }
    const check = event.target.closest('[data-source-check]');
    if (check) {
      const sourceId = check.dataset.sourceCheck;
      check.disabled = true;
      api('/api/sources/check-now', { method: 'POST', body: { sourceIds: [sourceId] }, silent: true })
        .then((data) => {
          const detail = data?.result?.details?.[sourceId];
          if (detail?.ok) toast(`${sourceId}: playable stream returned (${detail.playable || 0} of ${detail.candidates || 0} candidate(s))`, 'ok', 7000);
          else toast(`${sourceId}: no playable stream — ${detail?.error || 'disabled until it delivers one'}`, 'err', 10000);
        })
        .catch((error) => toast(`Source test failed: ${error?.message || error}`, 'err', 9000))
        .finally(() => { check.disabled = false; loadSources().catch(() => {}); });
    }
  });
  clearSelection();
}

async function probeUrl(url) {
  if (!url) return;
  try {
    const data = await api(`/api/probe?url=${encodeURIComponent(url)}`, { silent: true });
    const probe = data.probe || {};
    const video = probe.video ? `${probe.video.codec} ${probe.video.width}×${probe.video.height}` : 'no video track';
    toast(`probe ok: ${probe.container || '?'} · ${video} · ${probe.durationSec ? fmtDuration(probe.durationSec) : 'live/unknown'}`, 'ok', 9000);
  } catch (error) {
    toast(`probe failed: ${error.message}`, 'err');
  }
}

/* ====================================================================== *
 * subtitles
 * ====================================================================== */

async function initSubtitles() {
  wireSubtitles();
  await Promise.all([
    loadProviders().catch((error) => toast(error.message, 'err')),
    VMPlaylist.load().catch(() => {}),
  ]);
  refreshSubTargets();
}

async function loadProviders() {
  const data = await api('/api/subtitles/providers', { silent: true });
  state.providers = data.providers || [];
  renderProviders();
}

function renderProviders() {
  const host = $('#sub-providers');
  if (!host) return;
  host.innerHTML = state.providers.map((provider) => `
    <div class="srcrow">
      <div><b>${escapeHtml(provider.name || provider.id)}</b>
        <span class="mut" style="font-size:11px">${escapeHtml(provider.kind || '')}${provider.needs?.length ? ` · needs ${escapeHtml(provider.needs.join(', '))}` : ''}</span>
        ${provider.note ? `<div class="meta">${escapeHtml(provider.note)}</div>` : ''}</div>
      <div class="row" style="gap:6px">
        ${provider.state?.ok === true ? tag(provider.state.message || 'ok', 'ok') : provider.state?.ok === false ? tag(provider.state.message || 'failing', 'err') : tag(provider.enabled === false ? 'disabled' : 'not tested')}
        <button class="btn sm ghost" data-test-provider="${escapeHtml(provider.id)}">test</button>
      </div>
    </div>`).join('') || '<div class="meta" style="padding:14px">no providers</div>';
}

function refreshSubTargets() {
  const host = $('#sub-targets');
  if (!host) return;
  const items = VMPlaylist.items();
  if (!items.length) {
    host.innerHTML = '<div class="meta">The playlist is empty — add a title in the Search tab first.</div>';
    return;
  }
  const chosen = new Set($$('#sub-targets input:checked').map((input) => input.value));
  const preferred = ['nl', 'en'];
  const defaultLang = (item) => item.subtitleLanguage || preferred.find((lang) => (state.config?.subtitles?.languages || []).includes(lang)) || 'nl';
  host.innerHTML = items.map((item) => `<label class="check-row"${item.enabled ? '' : ' data-disabled="1"'}>
    <input type="checkbox" value="${escapeHtml(item.streamId)}"${chosen.size === 0 || chosen.has(item.streamId) ? ' checked' : ''}>
    <span>${escapeHtml(item.title)}${item.year ? ` <span class="mut">(${item.year})</span>` : ''}
      ${item.enabled ? '' : '<span class="tag warn">disabled</span>'}
      ${item.subtitlePath ? tag(item.subtitleLanguage || 'subtitle', 'ok') : ''}
      <span class="mut">· ${escapeHtml(defaultLang(item))}</span></span>
  </label>`).join('');
  const note = $('#sub-targets-note');
  if (note) note.textContent = `${items.length} item(s)`;
}

function subTargetIds() {
  return $$('#sub-targets input:checked').map((input) => input.value);
}

/**
 * The custom subtitle provider form, moved from the Subtitles tab to
 * Settings → Subtitles.
 */
function wireSubtitleSourceForm() {
  $('#btn-cp-save')?.addEventListener('click', async () => {
    const id = $('#cp-id').value.trim();
    const searchUrl = $('#cp-search').value.trim();
    const note = $('#cp-note');
    if (!/^[a-z0-9._-]+$/i.test(id) || !searchUrl) {
      toast('An id without spaces and a search URL are required', 'warn');
      return;
    }
    const kind = $('#cp-kind').value;
    const parse = { kind, map: { url: 'url', title: 'title', release: 'release', language: 'language' } };
    if (kind === 'json') parse.items = $('#cp-parse').value.trim() || 'data';
    else parse.regex = $('#cp-parse').value.trim() || '<a[^>]+href="([^"]+)"[^>]*>([^<]{2,120})<';
    if (note) note.textContent = 'saving…';
    try {
      await api('/api/subtitles/providers', {
        method: 'POST',
        body: { id, name: $('#cp-name').value.trim() || id, searchUrl, downloadUrl: $('#cp-download').value.trim(), parse, enabled: true },
      });
      toast('Custom subtitle provider saved — it is on the Subtitles tab now', 'ok');
      if (note) note.textContent = `saved “${id}”`;
      for (const field of ['cp-id', 'cp-name', 'cp-search', 'cp-parse', 'cp-download']) {
        const input = $(`#${field}`);
        if (input) input.value = '';
      }
      await loadProviders().catch(() => {});
    } catch (error) {
      if (note) note.textContent = '';
      toast(error.message, 'err');
    }
  });
}

async function searchSubtitles() {
  const ids = subTargetIds();
  const manualTitle = $('#sub-title')?.value.trim();
  const languages = String($('#sub-langs')?.value || 'nl,en').split(',').map((value) => value.trim()).filter(Boolean);
  const host = $('#sub-results');
  const progress = $('#sub-progress');
  if (!ids.length && !manualTitle) {
    toast('Select at least one playlist item, or type a title under “search manually”', 'warn');
    return;
  }
  state.subResults = [];
  if (progress) progress.textContent = 'searching…';
  $('#btn-sub-search').disabled = true;
  host.innerHTML = '<div class="meta" style="padding:14px">searching…</div>';
  try {
    if (ids.length) {
      let done = 0;
      for (const streamId of ids) {
        const item = VMPlaylist.itemFor(streamId);
        if (progress) progress.textContent = `searching ${++done}/${ids.length}: ${item?.title || streamId}…`;
        try {
          const data = await api('/api/subtitles/search', {
            method: 'POST',
            silent: true,
            body: {
              streamId,
              title: item?.title,
              year: item?.year || null,
              kind: item?.kind || 'movie',
              season: item?.season || null,
              episode: item?.episode || null,
              languages: [item?.subtitleLanguage].filter(Boolean).length ? [item.subtitleLanguage] : languages,
            },
          });
          state.subResults.push({ streamId, title: item?.title || streamId, year: item?.year || null, results: data.results || [], hidden: data.hidden || [], attached: data.attached || null, video: data.video || null, dropped: data.dropped || 0, droppedExamples: data.droppedExamples || [], relaxed: data.relaxed || null, attempts: data.attempts || [] });
        } catch (error) {
          state.subResults.push({ streamId, title: item?.title || streamId, results: [], error: error.message });
        }
      }
    } else {
      const data = await api('/api/subtitles/search', {
        method: 'POST',
        silent: true,
        body: { title: manualTitle, year: Number($('#sub-year')?.value) || null, imdb: $('#sub-imdb')?.value.trim() || null, languages },
      });
      state.subResults.push({ streamId: null, title: manualTitle, year: Number($('#sub-year')?.value) || null, results: data.results || [], hidden: data.hidden || [], attached: null, video: null, dropped: data.dropped || 0, droppedExamples: data.droppedExamples || [], relaxed: data.relaxed || null, attempts: data.attempts || [] });
    }
  } finally {
    $('#btn-sub-search').disabled = false;
    if (progress) progress.textContent = '';
  }
  renderSubResults();
}

function renderSubResults() {
  const host = $('#sub-results');
  if (!host) return;
  const language = $('#sub-lang-filter')?.value || 'all';
  let total = 0;
  const inLanguage = (result) => language === 'all' || (result.language || '').startsWith(language);
  // Blocks and rows are addressed by their position in state.subResults /
  // block.results / block.hidden — never by title (a series' episodes all
  // share one) and never by the position after the language filter.
  const blocks = (state.subResults || []).map((block, blockIndex) => {
    const results = (block.results || []).map((result, index) => ({ result, index })).filter(({ result }) => inLanguage(result));
    total += results.length;
    const hidden = (block.hidden || []).map((result, index) => ({ result, index })).filter(({ result }) => inLanguage(result));
    const row = ({ result, index }, list) => {
      const isAttached = sameSubtitle(result, block.attached);
      const actions = `<button class="btn sm pri" data-attach="${index}" data-list="${list}" data-stream="${escapeHtml(block.streamId || '')}" data-block="${blockIndex}"${isAttached ? ' disabled' : ''}>${isAttached ? '✓ attached' : 'attach'}</button>`;
      return subtitleRowMarkup(result, index, 'tab', { actions, attached: block.attached, list });
    };
    const toggle = hiddenToggleMarkup(block, 'tab', block.showHidden, blockIndex);
    return `<div class="sub-block">
      <div class="cardhead"><div><h3 style="margin:0">${escapeHtml(block.title)}${block.year ? ` <span class="mut">(${block.year})</span>` : ''}</h3>
          ${videoMetaTags(block.video)}</div>
        <span class="mut">${results.length} of ${(block.results || []).length} result(s)${block.error ? ` · ${escapeHtml(block.error)}` : ''} ${droppedHitsNote(block)} ${relaxedSearchNote(block)} ${toggle}</span></div>
      ${attachedSubtitleMarkup(block.attached)}
      ${results.length
        ? results.slice(0, 60).map((entry) => row(entry, 'results')).join('')
        : '<div class="meta" style="padding:10px 0">nothing in this language</div>'}
      ${block.showHidden
        ? hiddenSectionMarkup(hidden.slice(0, 60).map((entry) => row(entry, 'hidden')), 'tab', blockIndex)
        : (toggle ? `<div class="row" style="padding:6px 0">${toggle}</div>` : '')}
    </div>`;
  });
  $('#sub-count').textContent = total ? `${total} result(s)` : '';
  host.innerHTML = blocks.join('') || '<div class="meta" style="padding:14px">no search yet</div>';
}

function wireSubtitles() {
  $('#btn-providers-refresh')?.addEventListener('click', () => loadProviders().catch((error) => toast(error.message, 'err')));
  $('#sub-providers')?.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-test-provider]');
    if (!button) return;
    button.disabled = true;
    button.textContent = 'testing…';
    try {
      const data = await api('/api/subtitles/providers/test', { method: 'POST', body: { id: button.dataset.testProvider }, silent: true });
      toast(`${button.dataset.testProvider}: ${data.result?.message || (data.result?.ok ? 'ok' : 'failed')}`, data.result?.ok ? 'ok' : 'warn');
      await loadProviders();
    } catch (error) {
      toast(error.message, 'err');
      button.disabled = false;
      button.textContent = 'test';
    }
  });
  $('#btn-sub-targets-all')?.addEventListener('click', () => { $$('#sub-targets input').forEach((input) => { input.checked = true; }); });
  $('#btn-sub-targets-none')?.addEventListener('click', () => { $$('#sub-targets input').forEach((input) => { input.checked = false; }); });
  $('#btn-sub-search')?.addEventListener('click', searchSubtitles);
  $('#sub-lang-filter')?.addEventListener('change', renderSubResults);
  $('#sub-results')?.addEventListener('click', (event) => {
    const toggle = event.target.closest('[data-toggle-hidden]');
    if (toggle) {
      const blockIndex = Number(toggle.dataset.block) || 0;
      const block = (state.subResults || [])[blockIndex];
      if (block) {
        block.showHidden = !block.showHidden;
        renderSubResults();
        if (block.showHidden) revealHiddenSection('tab', blockIndex);
      }
      return;
    }
    const button = event.target.closest('[data-attach]');
    if (!button) return;
    const block = (state.subResults || [])[Number(button.dataset.block) || 0];
    const list = button.dataset.list === 'hidden' ? block?.hidden : block?.results;
    const result = list?.[Number(button.dataset.attach)];
    if (!result) return;
    const streamId = button.dataset.stream || null;
    if (!streamId) {
      toast('This was a manual search — attach it from the Playlist tab item instead', 'warn');
      return;
    }
    button.disabled = true;
    attachSubtitle(result, { streamId, language: result.language })
      .then((data) => {
        block.attached = { ...result, language: data?.language || result.language, cues: data?.cues, check: data?.check, adjustment: data?.adjustment, attachedAt: new Date().toISOString() };
        renderSubResults();
      })
      .catch((error) => { toast(error.message, 'err'); button.disabled = false; });
  });
}

/* ====================================================================== *
 * stream — every output URL of the playlist
 * ====================================================================== */

const STREAM_URL_LABELS = [
  ['ts', 'VLC / any player (.ts)'],
  ['web', 'Web preview (no subtitles)'],
  ['mkv', 'VLC / any player (.mkv)'],
  ['hls', 'Playlist (.m3u8)'],
  ['playlist', 'Playlist (.m3u)'],
  ['forBox', 'Enigma2 / Duo2'],
  ['direct', 'Direct upstream link'],
  ['download', 'Download to NAS'],
  ['watch', 'Watch in browser'],
];

function selectedStreamId() {
  const picked = $('#st-pick')?.value;
  if (picked) return picked;
  const stored = readStoredText(SELECTED_STREAM_KEY);
  if (stored && VMPlaylist.itemFor(stored)) return stored;
  return VMPlaylist.items()[0]?.streamId || '';
}

/** The per-stream URL list the old Stream tab showed (VLC, playlist, direct…). */
function renderStreamUrls() {
  const pick = $('#st-pick');
  const host = $('#st-urls');
  if (!pick || !host) return;
  const items = VMPlaylist.items();
  const previous = selectedStreamId();
  pick.innerHTML = items.length
    ? items.map((item) => `<option value="${escapeHtml(item.streamId)}"${item.streamId === previous ? ' selected' : ''}>${escapeHtml(item.title)}${item.year ? ` (${item.year})` : ''}</option>`).join('')
    : '<option value="">(the playlist is empty)</option>';
  const item = VMPlaylist.itemFor(pick.value || previous) || items[0] || null;
  if (!item) {
    host.innerHTML = '<div class="meta">No stream yet — add one from the Search tab and it appears here.</div>';
    return;
  }
  const urls = item.urls || {};
  host.innerHTML = `<div class="row" style="margin-bottom:8px">
      ${tag(fmtResolution(item) || 'unknown', 'ok')} ${tag(item.kind || 'movie')} ${tag(item.sourceId || '—')}
      ${tag(VMPlaylist.templateLabel(item), item.hasTemplate ? 'alt' : '')}
      ${item.enabled ? tag('in the outputs', 'ok') : tag('disabled — not in the outputs', 'warn')}
      <span class="mut">${item.session ? `${item.session.clients || 0} player(s) connected` : 'no relay session running'}</span>
    </div>
    <div class="st-url-grid">${STREAM_URL_LABELS.map(([key, label]) => {
      const url = urls[key] || '';
      const canOpen = Boolean(url);
      const isWatch = key === 'watch';
      const isVlcLike = ['ts','mkv','forBox','hls','playlist','web'].includes(key);
      const openLabel = isWatch ? 'open ↗' : 'VLC';
      const openAttr = isWatch ? `data-open-url="${escapeHtml(url)}"` : `data-vlc-url="${escapeHtml(url)}"`;
      return `
      <div class="field" style="margin:0">
        <label>${escapeHtml(label)}</label>
        <div class="row">
          <input type="text" class="mono" readonly value="${escapeHtml(url)}" aria-label="${escapeHtml(label)} URL" style="flex:1;min-width:120px">
          <button type="button" class="btn sm" data-copy-url="${escapeHtml(url)}"${canOpen ? '' : ' disabled'}>copy</button>
          ${canOpen ? `<button type="button" class="btn sm ghost" ${openAttr} title="${isWatch ? 'open watch page' : 'open in VLC / player'}">${openLabel}</button>` : ''}
        </div>
      </div>`;
    }).join('')}</div>
    ${urls.directNote ? `<div class="note mut" style="margin:8px 0 0">Direct upstream link ${escapeHtml(urls.directNote)}.</div>` : ''}`;
  $$('#st-urls input[readonly]').forEach((input) => input.addEventListener('click', () => input.select()));
  const note = $('#st-url-note');
  if (note) note.textContent = `${item.title}${item.year ? ` (${item.year})` : ''}`;
}

async function streamUrlAction(action) {
  const id = selectedStreamId();
  if (!id) return toast('No stream selected', 'warn');
  const log = $('#st-url-log');
  const say = (text) => { if (log) { log.classList.remove('hide'); log.textContent = text; } };
  try {
    if (action === 'vlc') {
      const url = VMPlaylist.itemFor(id)?.urls?.ts;
      if (!url) return toast('This stream has no .ts URL', 'warn');
      window.location.href = String(url).replace(/^(https?:\/\/)/i, 'vlc://$1');
      return;
    }
    if (action === 'start' || action === 'stop') {
      say(action === 'start' ? 'starting the relay session…' : 'stopping the session…');
      const data = await api(`/api/streams/${encodeURIComponent(id)}/session`, { method: action === 'start' ? 'POST' : 'DELETE', silent: true });
      say(action === 'start'
        ? `session running · ${data.session?.mode || 'copy'}/${data.session?.encoder || 'copy'} · ${data.session?.clients || 0} client(s)`
        : 'session stopped');
      toast(action === 'start' ? 'Relay session started' : 'Relay session stopped', 'ok');
      await VMPlaylist.refresh({ render: currentPage === 'list' });
      renderStreamUrls();
      return;
    }
    if (action === 'download') {
      say('queueing the download…');
      const data = await api(`/api/streams/${encodeURIComponent(id)}/download`, { method: 'POST', body: {}, silent: true });
      say(`download queued · job ${data.job?.id || '—'}${data.job?.filename ? ` → ${data.job.filename}` : ''}`);
      toast('Download queued — watch it on the Dashboard', 'ok');
      return;
    }
    if (action === 'm3u') {
      const res = await fetch(`/api/streams/${encodeURIComponent(id)}/playlist`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const blob = new Blob([text], { type: 'audio/x-mpegurl' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = `${(VMPlaylist.itemFor(id)?.title || 'vu-movie').replace(/[^A-Za-z0-9._-]+/g, '-')}.m3u`;
      link.click();
      URL.revokeObjectURL(link.href);
      say(`playlist written: ${text.split('\n').filter((line) => line && !line.startsWith('#')).length} entrie(s)`);
      return;
    }
  } catch (error) {
    say(`✗ ${error.message}`);
    toast(error.message, 'err');
  }
}

function initStream() {
  $('#btn-st-refresh')?.addEventListener('click', () => refreshStream(true));
  $('#btn-st-dry')?.addEventListener('click', () => pushBouquet({ dryRun: true }));
  $('#btn-st-push')?.addEventListener('click', () => pushBouquet({}));
  $('#btn-st-epg-status')?.addEventListener('click', checkBouquetEpg);
  $('#btn-st-test-box')?.addEventListener('click', testReceiver);
  $('#btn-e2-copy')?.addEventListener('click', () => copyText($('#e2-preview')?.textContent || ''));
  $('#btn-e2-download')?.addEventListener('click', () => {
    const text = $('#e2-preview')?.textContent || '';
    const blob = new Blob([text], { type: 'text/plain' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = state.playlist.urls?.bouquetName || 'userbouquet.vu-movie.tv';
    link.click();
    URL.revokeObjectURL(link.href);
  });
  $('#st-outputs')?.addEventListener('click', (event) => {
    const copyBtn = event.target.closest('[data-copy]');
    if (copyBtn) { copyText(copyBtn.dataset.copy); return; }
    // The credentials are shown here but set in Settings → Xtream Codes.
    if (event.target.closest('[data-xtream-settings]')) { go('set'); return; }
    const vlcPl = event.target.closest('[data-vlc-pl]');
    if (vlcPl?.dataset.vlcPl) {
      const u = vlcPl.dataset.vlcPl;
      try {
        const vlc = String(u).replace(/^(https?:\/\/)/i, 'vlc://$1');
        window.location.href = vlc;
        setTimeout(() => toast(`VLC playlist: ${u} — if VLC did not open, copy the URL`, 'info', 6000), 500);
      } catch {
        window.open(u, '_blank');
      }
      return;
    }
  });
  $('#st-items')?.addEventListener('click', (event) => {
    const copyButton = event.target.closest('[data-copy-item]');
    if (copyButton) { copyText(copyButton.dataset.copyItem); return; }
    const watch = event.target.closest('[data-watch]');
    if (watch) window.open(watch.dataset.watch, '_blank');
  });
  // per-stream URL panel (the information the old Stream tab showed)
  $('#st-pick')?.addEventListener('change', () => { writeStoredText(SELECTED_STREAM_KEY, $('#st-pick').value); renderStreamUrls(); });
  $('#btn-st-copy-all')?.addEventListener('click', () => {
    const lines = $$('#st-urls input[readonly]').filter((input) => input.value)
      .map((input) => `${(input.getAttribute('aria-label') || 'url').replace(/ URL$/, '')}: ${input.value}`);
    if (!lines.length) return toast('Nothing to copy', 'warn');
    copyText(lines.join('\n'));
  });
  $('#st-urls')?.addEventListener('click', (event) => {
    const copyBtn = event.target.closest('[data-copy-url]');
    if (copyBtn?.dataset.copyUrl) { copyText(copyBtn.dataset.copyUrl); return; }
    const openBtn = event.target.closest('[data-open-url]');
    if (openBtn?.dataset.openUrl) { window.open(openBtn.dataset.openUrl, '_blank'); return; }
    const vlcBtn = event.target.closest('[data-vlc-url]');
    if (vlcBtn?.dataset.vlcUrl) {
      const u = vlcBtn.dataset.vlcUrl;
      // Try VLC protocol, fallback to opening URL
      try {
        const vlc = String(u).replace(/^(https?:\/\/)/i, 'vlc://$1');
        window.location.href = vlc;
        // Also copy to clipboard as hint
        setTimeout(() => toast(`VLC URL: ${u} — if VLC did not open, copy the URL`, 'info', 6000), 500);
      } catch {
        window.open(u, '_blank');
      }
      return;
    }
  });
  $('#btn-st-vlc')?.addEventListener('click', () => streamUrlAction('vlc'));
  $('#btn-st-session-start')?.addEventListener('click', () => streamUrlAction('start'));
  $('#btn-st-session-stop')?.addEventListener('click', () => streamUrlAction('stop'));
  $('#btn-st-download')?.addEventListener('click', () => streamUrlAction('download'));
  $('#btn-st-m3u')?.addEventListener('click', () => streamUrlAction('m3u'));
  $('#btn-st-test-template')?.addEventListener('click', () => {
    // the Test tab runs the same command the relay would use for this stream
    const item = VMPlaylist.itemFor(selectedStreamId());
    writeStoredText(TEST_SOURCE_KEY, selectedStreamId());
    App.go('tpl-test');
    if (item) toast(`Test tab: pick “${item.title}” and press start test`, 'info', 6000);
  });
}

async function refreshStream(announce = false) {
  await VMPlaylist.load();
  const urls = state.playlist.urls || {};
  const summary = state.playlist.summary || { total: 0, enabled: 0 };
  $('#st-title').textContent = 'Playlist outputs';
  $('#st-meta').innerHTML = `${escapeHtml(state.playlist.name || 'vu-movie')} · ${summary.enabled}/${summary.total} item(s) enabled · ${escapeHtml(state.playlist.items.filter((item) => item.hasTemplate).length)} with an FFmpeg template`;
  const xtream = urls.xtream || {};
  const entries = [
    { name: '▶ Web player', hint: 'play the complete playlist in the browser — every title on one page, one click to play or switch', url: urls.player, kind: 'link', pri: true, vlc: false },
    { name: 'Playlist page', hint: 'open in a browser — links + all URLs', url: urls.page, kind: 'link', pri: true, vlc: false },
    { name: 'M3U — VLC / Kodi', hint: 'plain .m3u for a desktop player (all enabled playlist items)', url: urls.m3u, kind: 'm3u', vlc: true },
    { name: 'M3U+ — IPTV apps', hint: 'with embedded metadata (all enabled)', url: urls.m3uPlus, kind: 'm3u', vlc: true },
    { name: 'VLC playlist', hint: 'VLC preset — complete playlist (all streams defined in Playlist tab, enabled only)', url: urls.vlc, kind: 'm3u', vlc: true, isCompleteVlc: true },
    { name: 'Kodi playlist', hint: 'Kodi preset (.m3u) — complete playlist', url: urls.kodi, kind: 'm3u', vlc: true },
    { name: 'JSON', hint: 'machine-readable catalogue', url: urls.json, kind: 'json', vlc: false },
    { name: 'Xtream Codes', hint: `server address for Xtream apps (TiviMate, IPTV Smarters, SFVIP, OwnTV…) — the app appends /player_api.php itself · user ${xtream.username || '—'} · complete enabled playlist below`, url: xtream.base, kind: 'xtream', xtream, vlc: false },
    { name: 'Enigma2 bouquet', hint: urls.bouquetName || 'userbouquet.tv', url: urls.bouquet, kind: 'bouquet', vlc: false },
  ];
  $('#st-outputs').innerHTML = entries.map((entry) => `
    <div class="card" ${entry.isCompleteVlc ? 'style="border-color:var(--acc);box-shadow:0 0 0 1px rgba(56,189,248,.25)"' : ''}>
      <div class="spread">
        <div><h3 style="margin:0">${escapeHtml(entry.name)}${entry.isCompleteVlc ? ' <span class="tag info">complete playlist</span>' : ''}</h3><div class="meta">${escapeHtml(entry.hint || '')}</div></div>
        <div class="row" style="gap:6px">
          ${entry.kind === 'link' ? `<a class="btn sm" href="${escapeHtml(entry.url || '')}" target="_blank" rel="noreferrer">open ↗</a>` : ''}
          ${entry.vlc ? `<button class="btn sm" data-vlc-pl="${escapeHtml(entry.url || '')}" title="open in VLC">▶ VLC</button>` : ''}
          ${entry.kind === 'm3u' ? `<a class="btn sm ghost" href="${escapeHtml(entry.url || '')}" target="_blank" rel="noreferrer">open ↗</a>` : ''}
          <button class="btn sm ghost" data-copy="${escapeHtml(entry.url || '')}">copy</button>
        </div>
      </div>
      <div class="mono url-line">${escapeHtml(entry.url || '—')}</div>
      ${entry.kind === 'xtream' ? `<div class="meta" style="margin-top:6px">Xtream account — username <b>${escapeHtml(entry.xtream.username || '')}</b>, password <b>${escapeHtml(entry.xtream.password || '')}</b> <span class="tip" tabindex="0" role="note" aria-label="About the Xtream account" data-tip="Enter the server address above together with these credentials in TiviMate, IPTV Smarters, SFVIP, OwnTV or another Xtream-compatible app. Most apps append /player_api.php themselves, so paste the server address, not the API URL below it. Xtream catalogue and M3U+ output include every enabled playlist item in order. The account is set in Settings → Xtream Codes.">i</span></div><div class="mono url-line" style="margin-top:4px">API URL (full, for apps that accept it): ${escapeHtml(entry.xtream.playerApi || '—')}</div><div class="row" style="gap:6px;margin-top:8px"><a class="btn sm ghost" href="${escapeHtml(entry.xtream.get || '')}" target="_blank" rel="noreferrer">complete M3U+ ↗</a><button class="btn sm ghost" data-copy="${escapeHtml(entry.xtream.get || '')}">copy M3U+</button><button class="btn sm ghost" data-xtream-settings>change account</button></div><div class="mono url-line">${escapeHtml(entry.xtream.get || '—')}</div>` : ''}
    </div>`).join('');

  $('#st-item-count').textContent = `${state.playlist.items.length} item(s)`;
  $('#st-items').innerHTML = state.playlist.items.length ? `<table>
    <thead><tr><th>#</th><th>Title</th><th>Resolution</th><th>Template</th><th>Subtitle</th><th>URLs</th></tr></thead><tbody>
    ${state.playlist.items.map((item, index) => `<tr class="${item.enabled ? '' : 'row-off'}">
      <td class="mut">${index + 1}</td>
      <td>${escapeHtml(item.title)}${item.enabled ? '' : ' <span class="tag warn">off</span>'}</td>
      <td>${tag(fmtResolution(item) || '—', 'ok')}</td>
      <td>${escapeHtml(VMPlaylist.templateLabel(item))}</td>
      <td>${item.subtitlePath ? tag(item.subtitleLanguage || 'yes', 'ok') : '<span class="mut">—</span>'}</td>
      <td class="row" style="gap:6px">
        <button class="btn sm ghost" data-copy-item="${escapeHtml(item.urls.forBox || '')}">copy box URL</button>
        <button class="btn sm ghost" data-watch="${escapeHtml(item.urls.watch || '')}">watch</button>
      </td>
    </tr>`).join('')}</tbody></table>` : '<div class="meta" style="padding:14px">the playlist is empty</div>';

  renderStreamUrls();
  renderStreamMonitor();
  await refreshBouquetPreview();
  if (announce) toast('Outputs refreshed', 'ok', 2500);
}

async function refreshBouquetPreview() {
  try {
    // The preview endpoint answers with the two built bouquets at the top
    // level (movie + series); `data.bouquet` is the plain bundle of both
    // ({ count, warnings, … }) and carries none of the display fields.
    const data = await api('/api/playlist/enigma2', { method: 'POST', body: {}, silent: true });
    const movie = data.movie || {};
    const series = data.series || {};
    // Show the bouquet that actually has entries (an all-series playlist has
    // an empty movie bouquet).
    const bouquet = movie.entries ? movie : series;
    $('#e2-preview').textContent = bouquet.fullText || bouquet.text || '—';
    $('#e2-file').textContent = (bouquet.children || []).length
      ? `${bouquet.fileName || 'userbouquet.vu-movie.tv'} + ${bouquet.children.length} season bouquet${bouquet.children.length === 1 ? '' : 's'}`
      : (bouquet.fileName || 'userbouquet.vu-movie.tv');
    $('#e2-count').textContent = `${bouquet.entries ?? 0} entries${(bouquet.children || []).length ? ` · ${bouquet.children.length} season folder${bouquet.children.length === 1 ? '' : 's'}` : ''}`;
    // Which player on the box these entries open — the half of the story that
    // decides whether a Matroska output plays or shows a black screen.
    const player = $('#e2-player');
    if (player) {
      player.textContent = `service type ${bouquet.serviceType ?? '—'} · ${bouquet.player || 'unknown player'}`;
      player.className = `tag ${(data.warnings || []).length ? 'warn' : ''}`.trim();
    }
    const note = $('#e2-note');
    if (note) {
      const lines = [...(data.warnings || []), bouquet.serviceNote ? `Service type ${bouquet.serviceType}: ${bouquet.serviceNote}` : ''].filter(Boolean);
      note.innerHTML = lines.map((line, index) => `<div${index === 0 && (data.warnings || []).length ? ' style="color:var(--warn,#e0a33e)"' : ''}>${escapeHtml(line)}</div>`).join('');
      note.classList.toggle('hide', lines.length === 0);
    }
  } catch (error) {
    $('#e2-preview').textContent = `// could not build the bouquet: ${error.message}`;
  }
}

function renderStreamMonitor() {
  const host = $('#st-monitor');
  if (!host) return;
  const running = (state.playlist.items || []).filter((item) => item.session);
  if (!running.length) {
    host.innerHTML = '<div class="meta">no session running — the relay starts one when a player opens a URL.</div>';
    return;
  }
  host.innerHTML = running.map((item) => {
    const session = item.session;
    return `<div class="kv"><span>${escapeHtml(item.title)} <span class="mut">${escapeHtml(session.mode || '')}/${escapeHtml(session.encoder || '')}</span></span>
      <span>${session.clients} client(s) · ${fmtBytes(session.bytesOut || 0)} · up ${fmtDuration(session.uptimeSec)}${session.stats?.speed ? ` · ${escapeHtml(session.stats.speed)}` : ''}</span></div>`;
  }).join('');
}

async function pushBouquet({ dryRun = false } = {}) {
  const log = $('#st-push-log');
  log?.classList.remove('hide');
  if (log) log.textContent = dryRun ? 'building a dry run…' : 'pushing the bouquet to the receiver…';
  try {
    const data = await api('/api/playlist/enigma2', { method: 'POST', body: { action: 'push', dryRun }, silent: true });
    const lines = [
      dryRun ? '✓ dry run — nothing was written to the receiver' : (data.ok ? '✓ bouquet pushed to the receiver' : '✗ push failed'),
      // The push answers with the bundle of both bouquets (`bouquet.count` is
      // the total); the file/player fields live on the movie bouquet.
      `entries: ${data.bouquet?.count ?? '—'} · file: ${data.bouquet?.movie?.fileName || '—'}`,
      `service type: ${data.bouquet?.movie?.serviceType ?? '—'} · player: ${data.bouquet?.movie?.player || 'unknown'}`,
      // A container the box's player cannot demux is worth more than the
      // "pushed" line: the entries are on the receiver and will not play.
      ...(data.warnings || []).map((warning) => `⚠ ${warning}`),
      data.transport ? `transport: ${data.transport.via || JSON.stringify(data.transport)}` : '',
      data.error ? `error: ${data.error}` : '',
      data.epg ? `EPG: ${data.epg.message}` : '',
      data.reload ? `reload: ${data.reload.ok ? 'ok' : data.reload.error || 'failed'}` : '',
    ].filter(Boolean);
    if (log) log.textContent = lines.join('\n') + ((data.movie?.bouquet?.fullText || data.series?.bouquet?.fullText) ? `\n\n${(data.movie?.bouquet?.fullText || data.series?.bouquet?.fullText).slice(0, 4000)}` : '');
    const warned = (data.warnings || []).length;
    toast(dryRun ? 'Dry run finished' : (data.ok ? 'Bouquet pushed' : `Push failed: ${data.error || 'unknown error'}`),
      warned ? 'warn' : (data.ok ? 'ok' : 'err'), warned ? 12000 : 6000);
    if (warned) toast(data.warnings[0], 'warn', 14000);
    if (data.epg?.state === 'error') toast(data.epg.message, 'warn', 16000);
    if (data.epg?.requestId) watchBouquetEpg(data.epg.requestId, log);
    await refreshStream();
  } catch (error) {
    if (log) log.textContent = `✗ ${error.message}`;
    toast(error.message, 'err');
  }
}

// Import runs inside Enigma2 after the push. Report acknowledgements, not upload as success.
async function watchBouquetEpg(requestId, log) {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    try {
      const data = await api(`/api/playlist/enigma2/epg-status?requestId=${encodeURIComponent(requestId)}`, { silent: true });
      const epg = data.epg;
      if (!epg) return;
      if (log) {
        const line = `EPG [${epg.state}]: ${epg.message}${epg.events != null ? ` (${epg.events} events processed)` : ''}`;
        const old = log.textContent.split('\n').filter((part) => !part.startsWith('EPG [')).join('\n');
        log.textContent = `${old}\n${line}`;
      }
      if (['finished', 'error', 'superseded'].includes(epg.state)) {
        if (epg.state === 'error') toast(epg.message, 'warn', 16000);
        return;
      }
    } catch { return; }
  }
}

async function checkBouquetEpg() {
  const log = $('#st-push-log');
  log?.classList.remove('hide');
  if (log) log.textContent = 'Checking receiver EPG import…';
  try {
    const data = await api('/api/playlist/enigma2/epg-status', { silent: true });
    const epg = data.epg || {};
    if (log) log.textContent = `EPG [${epg.state || 'unknown'}]: ${epg.message || 'No status'}${epg.events != null ? ` (${epg.events} events processed)` : ''}`;
  } catch (error) {
    if (log) log.textContent = `Could not check EPG: ${error.message}`;
  }
}

async function testReceiver() {
  const host = $('#st-box');
  host.textContent = 'asking the receiver…';
  try {
    const data = await api('/api/enigma2/status', { silent: true });
    const status = data.status || {};
    host.innerHTML = `<div class="kv"><span>reachable</span><span><i class="dot ${dot(status.ok)}"></i> ${escapeHtml(status.message || '—')}</span></div>
      <div class="kv"><span>model</span><span>${escapeHtml(status.model || '—')}</span></div>
      <div class="kv"><span>webif</span><span>${escapeHtml(status.webif || status.via || '—')}</span></div>`;
    toast(status.ok ? 'Receiver reachable' : `Receiver: ${status.message || 'unreachable'}`, status.ok ? 'ok' : 'warn');
  } catch (error) {
    host.textContent = error.message;
  }
}

/* ====================================================================== *
 * transcode + test (the editor lives in ffmpeg-editor.js)
 * ====================================================================== */

/** The Test tab's own source picker, using the same options as the editor. */
function renderTestSourcePicker() {
  const select = $('#test-source');
  if (!select) return;
  const previous = select.value;
  const items = VMPlaylist.items();
  const saved = state.streams || [];
  const seen = new Set(items.map((item) => String(item.streamId)));
  const options = ['<option value="">(pick a source…)</option>'];
  if (items.length) {
    options.push('<optgroup label="Playlist">');
    for (const item of items) options.push(`<option value="stream:${escapeHtml(item.streamId)}">${escapeHtml(item.title)}${item.enabled ? '' : ' (disabled)'}</option>`);
    options.push('</optgroup>');
  }
  const others = saved.filter((stream) => !seen.has(String(stream.id)));
  if (others.length) {
    options.push('<optgroup label="Saved streams">');
    for (const stream of others) options.push(`<option value="stream:${escapeHtml(stream.id)}">${escapeHtml(stream.title)}${stream.year ? ` (${stream.year})` : ''}</option>`);
    options.push('</optgroup>');
  }
  options.push('<optgroup label="Other"><option value="url:">custom URL…</option></optgroup>');
  select.innerHTML = options.join('');
  const wanted = previous || readStoredText(TEST_SOURCE_KEY) || '';
  const candidate = wanted.startsWith('stream:') ? wanted : `stream:${wanted}`;
  if (wanted && [...select.options].some((option) => option.value === candidate)) select.value = candidate;
  else if (items.length) select.value = `stream:${items[0].streamId}`;
  syncTestTarget();
}

function wireTestSourcePicker() {
  $('#test-source')?.addEventListener('change', syncTestTarget);
  $('#test-url')?.addEventListener('input', syncTestTarget);
  $('#test-duration')?.addEventListener('change', syncTestTarget);
}

/** The Test tab's own start/stop/clear buttons drive the editor instance. */
function wireTestControls() {
  $('#btn-test-run')?.addEventListener('click', () => {
    syncTestTarget();
    VMFfmpegEditor.runTestTab();
  });
  $('#btn-test-stop')?.addEventListener('click', () => VMFfmpegEditor.stopTestTab());
  $('#btn-test-clear')?.addEventListener('click', () => {
    const editor = VMFfmpegEditor.testEditor;
    if (editor) VMFfmpegEditor.clearTestOutput?.(editor);
    const status = $('#test-status');
    if (status) status.textContent = '';
  });
  VMFfmpegEditor.syncTabButtons?.(false);
}

/** Keep the editor instance's working source in sync with the tab controls. */
function syncTestTarget() {
  const editor = VMFfmpegEditor.testEditor;
  const value = $('#test-source')?.value || '';
  $('#test-url-field')?.classList.toggle('hide', value !== 'url:');
  if (!editor) return;
  if (value === 'url:') editor.test.source = { kind: 'url', streamId: '', url: $('#test-url')?.value.trim() || '' };
  else if (value.startsWith('stream:')) editor.test.source = { kind: 'stream', streamId: value.slice(7), url: '' };
  else editor.test.source = { kind: 'stream', streamId: '', url: '' };
  editor.test.durationMs = (Number($('#test-duration')?.value) || 5) * 1000;
}

/* ====================================================================== *
 * logs (unchanged behaviour: level, component, text filter, live tail)
 * ====================================================================== */

function initLogs() {
  $('#btn-log-refresh')?.addEventListener('click', () => loadLogs());
  $('#btn-log-clear')?.addEventListener('click', () => { state.logs = []; renderLogs(); });
  $('#log-level')?.addEventListener('change', async () => {
    try {
      await api('/api/logs/level', { method: 'POST', body: { level: $('#log-level').value } });
      toast(`Server log level → ${$('#log-level').value}`, 'ok', 2500);
      loadLogs();
    } catch (error) { toast(error.message, 'err'); }
  });
  ['log-component', 'log-search'].forEach((id) => $(`#${id}`)?.addEventListener('input', renderLogs));
  subscribeToEvents();
}

async function loadLogs() {
  try {
    const data = await api('/api/logs?limit=400', { silent: true });
    state.logs = data.entries || [];
    const select = $('#log-component');
    if (select) {
      const previous = select.value;
      select.innerHTML = `<option value="">all components</option>${(data.components || []).map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join('')}`;
      select.value = previous;
    }
    if ($('#log-level')) $('#log-level').value = data.level || 'info';
    renderLogs();
  } catch { /* the toast is enough */ }
}

function logLineMarkup(entry) {
  const level = String(entry.level || 'info');
  const cls = level === 'error' ? 'err' : level === 'warn' ? 'warn' : level === 'debug' ? 'debug' : 'info';
  return `<div class="logline ${cls}"><span class="lt">${escapeHtml(fmtTime(entry.time || entry.timestamp))}</span>
    <span class="ll">${escapeHtml(level.slice(0, 4).toUpperCase())}</span>
    <span class="lc">${escapeHtml(entry.component || '')}</span>
    <span class="lm">${escapeHtml(entry.message || '')}${entry.meta && Object.keys(entry.meta).length ? ` <span class="mut">${escapeHtml(JSON.stringify(entry.meta))}</span>` : ''}</span></div>`;
}

function renderLogs() {
  const host = $('#log-view');
  if (!host) return;
  const level = $('#log-level')?.value || 'info';
  const levels = ['debug', 'info', 'warn', 'error'];
  const min = levels.indexOf(level);
  const component = $('#log-component')?.value || '';
  const search = ($('#log-search')?.value || '').toLowerCase();
  const rows = (state.logs || []).filter((entry) => {
    if (levels.indexOf(entry.level || 'info') < min) return false;
    if (component && entry.component !== component) return false;
    if (search && !`${entry.component} ${entry.message} ${JSON.stringify(entry.meta || {})}`.toLowerCase().includes(search)) return false;
    return true;
  });
  host.innerHTML = rows.length ? rows.map(logLineMarkup).join('') : '<div class="meta">no log lines match</div>';
  if ($('#log-live')?.checked) host.scrollTop = host.scrollHeight;
}

/** /api/events is the server's live log + job/session feed. */
function subscribeToEvents() {
  if (logStream?.readyState === EventSource.OPEN) return;
  try {
    logStream = new EventSource('/api/events');
  } catch { return; }
  logStream.addEventListener('log', (event) => {
    try {
      const entry = JSON.parse(event.data);
      state.logs = [...(state.logs || []).slice(-800), entry];
      if ($('#log-live')?.checked && !$('#p-logs')?.classList.contains('hide')) renderLogs();
    } catch { /* ignore malformed lines */ }
  });
  logStream.addEventListener('job', () => {
    // the server sends one job per event; re-reading the list keeps the bars
    // and the state tags in sync without guessing the payload shape
    if (!$('#p-dash')?.classList.contains('hide')) loadJobs();
  });
  logStream.addEventListener('sessions', (event) => {
    try { renderSessions(JSON.parse(event.data)); } catch { /* ignore */ }
  });
  logStream.addEventListener('error', () => { /* EventSource reconnects on its own */ });
}

/* ====================================================================== *
 * settings (same sections and behaviour as before)
 * ====================================================================== */

/**
 * The service types a bouquet entry can carry, as Settings lists them.
 *
 * A labelled choice rather than a number to type, because the value picks the
 * player that opens the stream on the box and that player decides which
 * container the `enigma2` output may write: 5002 (ServiceApp exteplayer3)
 * demuxes Matroska itself — the only way to get a soft subtitle track on the
 * TV — while 4097/5001 (GStreamer) show a black screen on Matroska arriving
 * through the bouquet's `.ts.enigma2` reference. The server knows the same four
 * (ENIGMA2_SERVICE_TYPES in src/core/config.js) and rejects anything else.
 */
const ENIGMA2_SERVICE_TYPE_OPTIONS = [
  { value: 4097, label: '4097 — Enigma2’s own player (servicemp3 / GStreamer) · MPEG-TS only' },
  { value: 5001, label: '5001 — ServiceApp: gstplayer (GStreamer) · MPEG-TS only' },
  { value: 5002, label: '5002 — ServiceApp: exteplayer3 · also plays the .mkv output' },
  { value: 1, label: '1 — DVB service (tuner; recordings only)' },
];

const SETTINGS_SECTIONS = [
  {
    key: 'transcode', title: 'Transcode',
    fields: [
      ['mode', 'select', ['auto', 'copy', 'vaapi', 'x264', 'h265']],
      ['resolution', 'number'], ['aspect', 'select', ['source', '169', '43']],
      ['videoBitrate', 'number'], ['audioBitrate', 'number'], ['audioChannels', 'number'],
      ['fps', 'select', ['source', '25', '30']],
      ['container', 'select', ['mpegts', 'matroska', 'hls']],
      ['alwaysTranscode', 'bool'], ['hardware', 'bool'], ['maxConcurrent', 'number'],
      ['device', 'text'], ['idleStopSeconds', 'number'], ['pauseKeepSeconds', 'number'],
      ['resumeHours', 'number'], ['clientStallSeconds', 'number'], ['encoderFallback', 'text'],
      ['realtime', 'bool'], ['probeDuration', 'bool'],
    ],
  },
  {
    key: 'subtitles', title: 'Subtitles',
    fields: [
      ['languages', 'list'], ['autoSearch', 'bool'], ['verifyCandidates', 'number'], ['autoRescale', 'bool'],
      ['useMovieHash', 'bool'], ['pushToReceiver', 'bool'],
      ['receiverDir', 'text'], ['disabledProviders', 'list'],
    ],
  },
  {
    key: 'metadata', title: 'Metadata',
    fields: [
      ['tmdbApiKey', 'password'], ['omdbApiKey', 'password'], ['tvdbApiKey', 'password'], ['language', 'text'],
    ],
  },
  {
    key: 'playlist', title: 'Playlist availability & watched items',
    fields: [
      ['autoCheckEnabled', 'bool'], ['autoCheckIntervalMinutes', 'number'], ['autoRepairEnabled', 'bool'],
      ['prewarmEnabled', 'bool'], ['prewarmTrustMinutes', 'number'],
      ['autoRemoveWatched', 'bool'], ['autoRemoveWatchedDelaySec', 'number'], ['watchedPercent', 'number'],
      ['seriesScheduleEnabled', 'bool'], ['seriesScheduleIntervalMinutes', 'number'], ['autoNextSeason', 'bool'],
    ],
  },
  {
    // Its own card (so the account is easy to find) but the same config
    // section: these two options live under `playlist` on disk.
    key: 'xtream', path: 'playlist', title: 'Xtream Codes',
    fields: [['xtreamUsername', 'text'], ['xtreamPassword', 'password']],
  },
  {
    key: 'watcharr', title: 'Watcharr',
    fields: [
      ['enabled', 'bool'], ['url', 'text'], ['username', 'text'], ['password', 'password'],
      ['autoSync', 'bool'], ['syncIntervalMinutes', 'number'], ['pushFinished', 'bool'], ['pushPlanned', 'bool'],
      ['pullHide', 'bool'], ['onFinished', 'select', ['none', 'disable', 'remove']],
    ],
  },
  {
    key: 'enigma2', title: 'Enigma2',
    fields: [
      ['host', 'text'], ['port', 'number'], ['username', 'text'], ['password', 'password'],
      ['bouquetName', 'text'], ['seriesBouquetName', 'text'], ['rootDir', 'text'], ['serviceType', 'select', ENIGMA2_SERVICE_TYPE_OPTIONS],
      ['ftpEnabled', 'bool'], ['ftpPort', 'number'], ['autoPush', 'bool'], ['autoPushDelaySec', 'number'],
      ['seriesLayout', 'select', ['seasons', 'markers']],
    ],
  },
  {
    key: 'scraper', title: 'Scraper',
    fields: [
      ['browserConcurrency', 'number'], ['browserIdleSeconds', 'number'], ['resolveTimeoutMs', 'number'],
      ['probeCandidates', 'bool'], ['maxCandidates', 'number'], ['sourceCheckIntervalMinutes', 'number'], ['flaresolverrUrl', 'text'],
      ['externalExtractorUrl', 'text'], ['sessionDir', 'text'], ['userAgent', 'text'],
    ],
  },
  {
    key: 'storage', title: 'Storage',
    fields: [['downloads', 'text'], ['tmp', 'text'], ['cacheBudgetMb', 'number']],
  },
  {
    key: 'app', title: 'Application',
    fields: [['port', 'number'], ['baseUrl', 'text'], ['username', 'text'], ['password', 'password'], ['logLevel', 'select', ['debug', 'info', 'warn', 'error']], ['tokenTtlMinutes', 'number']],
  },
];

/**
 * Human labels and one-line explanations for every settings field. The old
 * tab printed the raw config keys; these read like the section they belong to
 * (and the explanation is the "i" tooltip).
 */
const SETTINGS_NOTES = {
  transcode: 'Guided profile builder: what the relay does when a stream has no FFmpeg template of its own.',
  subtitles: 'Which languages are searched and whether a found subtitle is pushed to the receiver.',
  metadata: 'TMDB / OMDB for rich movie info — ratings, cast, plot, posters. Get a free key at themoviedb.org and omdbapi.com.',
  playlist: 'Stream health checks, automatic recovery and keep-warm: enabled items are kept proved-playable in the background, so zapping to a film on the box starts it at once instead of checking (or repairing) its link while the box waits. A refreshed upstream keeps the same stream id/token and existing playlist URLs.',
  xtream: 'The account an Xtream Codes app (TiviMate, IPTV Smarters, …) logs in with. The server address and the ready-to-paste credentials are on the Stream tab; the playlist token stays part of that address.',
  watcharr: 'Two-way sync with a self-hosted Watcharr (watcharr.io). vu-movie → Watcharr: a title seen here (play head past the “seen” share) becomes FINISHED, a title added to the playlist becomes PLANNED. Watcharr → vu-movie: titles FINISHED or DROPPED there are hidden from Search and Discover and tagged “seen (Watcharr)”, a playlist item FINISHED there can be disabled or removed, and what is PLANNED there is one click away in Search. Titles are matched by TMDB id, so a TMDB key (Metadata) is needed for titles that came without one. Movies and whole series; episodes are not synced yet.',
  enigma2: 'The receiver: where the bouquet goes (OpenWebif for the reload, FTP or a mounted /etc/enigma2 for the files), which player opens an entry, and whether the bouquet follows every playlist change by itself.',
  scraper: 'Headless-browser and ffprobe behaviour while resolving a stream.',
  storage: 'Folders inside the container, and how much disk the cache may use.',
  app: 'The web server itself — port, login and token lifetime. The login applies as soon as it is saved (the browser asks for it on the next request) and needs both fields: a username without a password, or a password without a username, leaves the UI open on the LAN. The port needs a container restart.',
};

const SETTINGS_LABELS = {
  'watcharr.enabled': ['Enabled', 'Sync on startup, every N minutes, and right after a title is seen or added.'],
  'watcharr.url': ['Watcharr URL', 'Where the Watcharr web UI lives as seen from the vu-movie container, e.g. http://192.168.1.10:3080 — a different Docker stack means the host IP, not a service name.'],
  'watcharr.username': ['Username', 'The Watcharr account whose watched list is synced (local account — Jellyfin/Plex logins are not supported).'],
  'watcharr.password': ['Password', 'Stored in /config/vumovie.json, never shown again here.'],
  'watcharr.autoSync': ['Sync automatically', 'On: a pass runs after start, on the interval and a few seconds after a title is seen or added. Off: nothing happens until you press “preview” or “sync now” here (or ⇄ on the History tab).'],
  'watcharr.syncIntervalMinutes': ['Sync every (minutes)', 'Full two-way pass while “sync automatically” is on. 0 switches the timer off; seen/added events still trigger a sync.'],
  'watcharr.pushFinished': ['Push “seen” → FINISHED', 'A title that reached the seen share here is marked FINISHED in Watcharr, dated with the last play. A DROPPED/HOLD you set in Watcharr after that play is respected.'],
  'watcharr.pushPlanned': ['Push “added” → PLANNED', 'A playlist item Watcharr does not know yet is added there as PLANNED — once; deleting it in Watcharr does not bring it back.'],
  'watcharr.pullHide': ['Hide what Watcharr has seen', 'FINISHED and DROPPED titles in Watcharr are left out of Search and Discover (like removed titles) and tagged in the playlist and History.'],
  'watcharr.onFinished': ['Playlist item FINISHED in Watcharr', 'none leaves it; disable unticks it; remove takes it out of the playlist (it lands in History as “finished (Watcharr)”). Applied once per title.'],
  'transcode.mode': ['Mode', 'auto picks copy vs. transcode from the source; copy/vaapi/x264/h265 force one.'],
  'transcode.resolution': ['Resolution cap', 'Longest edge the output may have. 0 or empty keeps the source.'],
  'transcode.aspect': ['Aspect ratio', 'source keeps the source, 169/43 force a specific ratio.'],
  'transcode.videoBitrate': ['Video bitrate', 'Target video bitrate in kbps for the software encoders.'],
  'transcode.audioBitrate': ['Audio bitrate', 'Target audio bitrate in kbps.'],
  'transcode.audioChannels': ['Audio channels', '1 mono, 2 stereo, 6 = 5.1. Empty keeps the source layout.'],
  'transcode.fps': ['Frame rate', 'source keeps the source, 25/30 force a rate.'],
  'transcode.container': ['Container', 'mpegts for live VLC/Enigma2, matroska for files, hls for segmented playback.'],
  'transcode.alwaysTranscode': ['Always transcode', 'Never stream-copy, even when the source already matches.'],
  'transcode.hardware': ['Use hardware (VAAPI)', 'Prefer the iGPU when the box exposes /dev/dri.'],
  'transcode.maxConcurrent': ['Max concurrent jobs', 'How many relay sessions and downloads may run at the same time.'],
  'transcode.device': ['VAAPI device', 'Usually /dev/dri/renderD128; renderD129 is the second GPU.'],
  'transcode.probeDuration': ['Probe movie length', 'Learn each movie length once with ffprobe, so the relay stops at the real end instead of restarting and repeating the film.'],
  'transcode.idleStopSeconds': ['Idle stop (s)', 'Stop a relay session this long after it starts, if no player ever attaches to it.'],
  'transcode.pauseKeepSeconds': ['Pause window (s)', 'After the last player leaves (a paused or closed VLC), keep the session this long, holding the movie where it was. 0 uses the idle stop. The Enigma2 box, the playlist and Xtream are not kept when they zap away: the next play starts at the beginning. A pause that keeps the connection continues from the same point.'],
  'transcode.resumeHours': ['Resume memory (h)', 'A movie stopped without anyone choosing it resumes at its play head for this many hours. 0 turns the memory off.'],
  'transcode.clientStallSeconds': ['Stalled player (s)', 'Drop a player that has not read for this long. Its response ends after the data it already has.'],
  'transcode.encoderFallback': ['Encoder fallback', 'Encoder chain used when the preferred one is unavailable, e.g. vaapi:x264.'],
  'transcode.realtime': ['Pace live output', 'Throttle the relay to the source rate so real-time players do not starve.'],

  'subtitles.languages': ['Languages', 'Search order, comma separated — e.g. nl, en.'],
  'subtitles.autoSearch': ['Auto search', 'Search subtitles automatically after a title is resolved.'],
  'subtitles.verifyCandidates': ['Candidates to check', 'How many ranked hits the automatic search downloads and measures against the video (length, cue density) before it settles. 1 = trust the ranking.'],
  'subtitles.autoRescale': ['Fix frame-rate drift', 'When a file is certainly timed for another frame rate (25 fps subtitles on a 23.976 fps video), rescale its timestamps on attach.'],
  'subtitles.useMovieHash': ['Exact-file hash', 'Send OpenSubtitles the hash of the exact file (two small Range requests to the CDN) so subtitles made for that file come first.'],
  'subtitles.pushToReceiver': ['Push to receiver', 'Upload the chosen subtitle to the Enigma2 box as well.'],
  'subtitles.receiverDir': ['Receiver directory', 'Folder on the box that receives the .srt files.'],
  'subtitles.disabledProviders': ['Disabled providers', 'Provider ids to skip, comma separated (see the Subtitles tab).'],

  'metadata.tmdbApiKey': ['TMDB API key', 'From https://www.themoviedb.org/settings/api — v3 key, free. Enables rich metadata in search and playlist.'],
  'metadata.omdbApiKey': ['OMDB API key', 'From https://www.omdbapi.com/apikey.aspx — optional, adds IMDb ratings.'],
  'metadata.tvdbApiKey': ['TVDB API key', 'From thetvdb.com → your account → API key (v4). Answers whether a series is still running: the “series continues / ended” part of the season status in the EPG, and the message on the Enigma2 box when the last season of a series is watched. Optional — without it the season status shows what the Playlist knows.'],
  'metadata.language': ['Metadata language', 'e.g. en-US, nl-NL, de-DE for TMDB results.'],

  'playlist.autoCheckEnabled': ['Scheduled checks', 'Check every stream in the Playlist after startup and repeat on the interval below.'],
  'playlist.autoCheckIntervalMinutes': ['Check interval (min)', '15–10080 minutes; default is every 6 hours. The first scheduled check starts shortly after boot.'],
  'playlist.autoRepairEnabled': ['Auto-refresh inactive streams', 'When a check fails, resolve the same title on its current provider first, then try other enabled providers. The stream token and output URLs stay the same.'],
  'playlist.prewarmEnabled': ['Keep-warm (prepare before playback)', 'Continuously prove every enabled playlist item in the background — and repair it before you watch — so playback on the Enigma2 box or in VLC starts instantly instead of probing (or re-resolving for minutes) after you press play. The Playlist tab also has a manual “prepare for playback” button; that works either way.'],
  'playlist.prewarmTrustMinutes': ['Ready-trust window (min)', 'How long one successful check is trusted at playback without re-probing (2–240; default 30). Keep-warm re-proves shortly before the window — or a signed link’s own expiry — runs out. If a trusted link dies mid-window anyway, the failed session forgets the proof and the next play re-checks.'],

  'playlist.autoRemoveWatched': ['Remove watched items', 'A movie or episode whose play head reached the watched share below leaves the Playlist by itself once it stopped playing (every output follows; the Enigma2 bouquet with Auto push). The stream stays in the library and the title is listed under Watched as “watched”. An episode is removed on its own; the rest of the season stays.'],
  'playlist.autoRemoveWatchedDelaySec': ['Grace period (s)', 'Seconds to wait after the session ended before the item is removed, 0–3600 (default 60) — zapping away and straight back does not lose it.'],
  'playlist.watchedPercent': ['Watched at (%)', 'A title counts as seen once its furthest play head reached this share of the length (default 75). Used for the Watched tab, the Watcharr “finished” push and the automatic removal.'],

  'playlist.seriesScheduleEnabled': ['Series schedule', 'Check the series in the Playlist for new seasons and episodes and add them automatically — in the same quality as the series’ existing episodes. The Enigma2 bouquet follows (Auto push). Off by default: a resolved episode costs a provider lookup and a probe.'],
  'playlist.seriesScheduleIntervalMinutes': ['Series schedule interval (min)', 'How often the new-season/new-episode check runs; 15–10080 minutes, default every 6 hours. The first run starts shortly after boot.'],
  'playlist.autoNextSeason': ['Load the next season when one is watched', 'When a season’s every episode is watched and the season leaves the Playlist: the next season is loaded automatically in the same quality as before. When it was the last season of a series TVDB says has ended, a message is shown on the Enigma2 box.'],

  'playlist.xtreamUsername': ['Username', 'Account name for the Xtream catalogue, “vumovie” by default. Letters, digits and . _ - ~ ! $ * + , ; : @ are safe — the account is part of the playback URL.'],
  'playlist.xtreamPassword': ['Password', 'Password the Xtream app sends. Leave it empty to keep using the playlist token as the password. Shown masked; leave it untouched to keep the current one. Changing it invalidates the links already saved in your IPTV app.'],

  'enigma2.host': ['Host', 'IP or hostname of the VU+ on the LAN.'],
  'enigma2.port': ['Port', 'Enigma2 web interface port, 80 by default.'],
  'enigma2.username': ['Username', 'Only needed when the box asks for a login.'],
  'enigma2.password': ['Password', 'Stored in /config/vumovie.json; shown masked after a reload.'],
  'enigma2.bouquetName': ['Bouquet name', 'Name the movie bouquet gets in the receiver bouquet list (movies). No spaces.'],
  'enigma2.seriesBouquetName': ['Series bouquet name', 'Bouquet the series episodes go to; movies go to the bouquet name above, so the box reads a clean “vu-movie (TV)” and “vu-series (TV)” folder. No spaces.'],
  'enigma2.rootDir': ['Root directory', 'Folder on the box for the bouquet and the subtitle files.'],
  'enigma2.serviceType': ['Service type', 'Which player on the box opens a bouquet entry: 4097 = Enigma2’s own servicemp3 (GStreamer), 5001 = ServiceApp gstplayer, 5002 = ServiceApp exteplayer3, 1 = DVB (tuner). This decides what the Enigma2 output may write — GStreamer shows a black screen on Matroska arriving through the bouquet’s .ts reference, while exteplayer3 (5002) demuxes Matroska itself and is the only player that shows a soft subtitle track. MPEG-TS plays on all of them. 5001/5002 need the ServiceApp plugin on the box; re-push the bouquet after changing this.'],
  'enigma2.ftpEnabled': ['FTP upload', 'Upload the bouquet and subtitles over FTP instead of HTTP.'],
  'enigma2.ftpPort': ['FTP port', '21 by default.'],
  'enigma2.autoPush': ['Push automatically on playlist changes', 'When the playlist changes — a title added or removed, the order changed, an item enabled or disabled, another template or subtitle, a stream deleted — the updated bouquet (and its EPG) is pushed to the box by itself, exactly like pressing “push bouquet” on the Playlist tab. Turning this on pushes the current list once. Needs FTP (or a mounted /etc/enigma2) like a manual push.'],
  'enigma2.seriesLayout': ['Series layout', '“seasons” (default): every show + season is a nested bouquet of its own — on the box: vu-movie (TV) / Trinity S01 / Trinity S01E01 … — like stalker-proxy-manager’s season bouquets; season files that leave the playlist are removed from the box on the next push. “markers”: one file, with a show marker and a “Show - Season N” marker above the episodes.'],
  'enigma2.autoPushDelaySec': ['Auto push delay (s)', 'How long a burst of edits is collected before the one push that follows — re-ordering five items or ticking three boxes is one upload. 0 = push right away; 5 by default.'],

  'scraper.browserConcurrency': ['Browser concurrency', 'How many headless pages may resolve at the same time.'],
  'scraper.sourceCheckIntervalMinutes': ['Source check interval (min)', 'Every N minutes the server tests every source — disabled sources included — with a test query. A source only counts as good when it hands back a stream that actually plays (a search page that answers is not enough). A source with a playable stream is (re-)enabled, one without is disabled until a later test gets a playable stream. A source that errors during a normal search also sits out the next one. 0 turns the periodic check off.'],
  'scraper.browserIdleSeconds': ['Browser idle (s)', 'Close the headless browser after this many idle seconds.'],
  'scraper.resolveTimeoutMs': ['Resolve timeout (ms)', 'Give up on one candidate after this long.'],
  'scraper.probeCandidates': ['Probe candidates', 'Run ffprobe on every candidate so dead mirrors are filtered out.'],
  'scraper.maxCandidates': ['Max candidates', 'How many mirrors are tried before a title is reported as failed.'],
  'scraper.flaresolverrUrl': ['FlareSolverr URL', 'Optional Cloudflare-bypass proxy, e.g. http://flaresolverr:8191.'],
  'scraper.externalExtractorUrl': ['External extractor URL', 'Optional helper service for sites the built-in resolvers cannot read.'],
  'scraper.sessionDir': ['Browser session dir', 'Where cookies and the browser profile are kept.'],
  'scraper.userAgent': ['User agent', 'User agent used for scraping and for the upstream requests.'],

  'storage.downloads': ['Downloads folder', 'Where “download to NAS” writes finished files.'],
  'storage.tmp': ['Temp folder', 'Scratch space for downloads and live tests.'],
  'storage.cacheBudgetMb': ['Cache budget (MB)', 'How much disk the relay cache may use before old segments are dropped.'],

  'app.port': ['HTTP port', 'Port the web interface listens on (restart required).'],
  'app.baseUrl': ['Public base URL', 'Address used in every output URL — set it when the box sits behind a proxy.'],
  'app.username': ['Username', 'Login for the web interface. Applied immediately — the browser asks for it on the next request. Needs a password to have any effect: either field left empty leaves the UI open on the LAN.'],
  'app.password': ['Password', 'Shown masked; leave it untouched to keep the current one. Applied immediately. Empty means no login at all, even with a username filled in — an empty password cannot be typed.'],
  'app.logLevel': ['Log level', 'debug for troubleshooting, info for normal use.'],
  'app.tokenTtlMinutes': ['Token lifetime (min)', 'How long a stream token stays valid. 0 = never expires.'],
};

async function initSettings() {
  wireSettings();
  await loadSettings();
}

/**
 * The Xtream card also says which account is in use right now: the password
 * field is masked like every other secret, and an empty password means the
 * playlist token doubles as it — neither is visible from the inputs alone.
 */
function xtreamAccountNote(playlistSection = {}) {
  const username = String(playlistSection.xtreamUsername || 'vumovie');
  const passwordNote = String(playlistSection.xtreamPassword || '')
    ? 'password set (masked here — the Stream tab shows the full account)'
    : 'no password set, so the playlist token doubles as it';
  return `<div class="mut" style="margin-top:10px">Account in use: <b>${escapeHtml(username)}</b> — ${escapeHtml(passwordNote)}. The Stream tab lists the server address to paste into the IPTV app.</div>`;
}

/** Status line under the Enigma2 settings card: what the automatic push did last. */
function enigma2AutoPushTools() {
  return `<div class="row" style="margin-top:10px">
      <button type="button" class="btn sm ghost" id="btn-autopush-now" title="push the playlist bouquet to the box now (same as the Playlist tab's button)">⇪ push bouquet now</button>
    </div>
    <div class="mut" id="autopush-status" role="status" aria-live="polite" style="margin-top:8px">…</div>`;
}

function autoPushStatusText(status) {
  if (!status) return 'automatic push: status unavailable';
  const when = (iso) => String(iso || '').slice(0, 16).replace('T', ' ');
  const parts = [status.enabled
    ? `automatic push on — a change is pushed ${status.delaySec ? `${status.delaySec} s after the last edit` : 'right away'}`
    : 'automatic push off — the box only gets the bouquet when you press push'];
  if (status.baseUrl) parts.push(`links point at ${status.baseUrl}`);
  else parts.push('no base URL known yet — set Settings → Application → Base URL so background pushes can build the links');
  if (status.running) parts.push('pushing now…');
  else if (status.pending) parts.push(`push scheduled (${(status.pending.reasons || []).join(', ')})`);
  const last = status.last;
  if (last) {
    parts.push(last.ok
      ? `last push ${when(last.at)} (${last.reason}): ${last.entries} entr${last.entries === 1 ? 'y' : 'ies'}${last.via ? ` via ${last.via}` : ''}${last.epg?.state === 'error' ? ` — EPG: ${last.epg.message}` : ''}`
      : `last push ${when(last.at)} (${last.reason}) failed: ${last.error}`);
  } else if (status.enabled) parts.push('no automatic push yet this run');
  if (status.counters && (status.counters.pushes || status.counters.failures)) parts.push(`${status.counters.pushes} pushed, ${status.counters.failures} failed since start`);
  return parts.join(' · ');
}

async function renderAutoPushStatus() {
  const out = $('#autopush-status');
  if (!out) return;
  try {
    const data = await api('/api/playlist/autopush', { silent: true });
    out.textContent = autoPushStatusText(data);
  } catch (error) {
    out.textContent = `automatic push: ${error.message}`;
  }
}

/** Status line under the Playlist settings card: what the watched-removal did last. */
function autoRemoveStatusText(status) {
  if (!status) return 'watched removal: status unavailable';
  const when = (iso) => String(iso || '').slice(0, 16).replace('T', ' ');
  const parts = [status.enabled
    ? `watched removal on — a title seen past ${status.watchedPercent}% leaves the playlist ${status.delaySec ? `${status.delaySec} s after` : 'as soon as'} it stopped playing`
    : 'watched removal off — seen titles stay in the playlist (they are still tagged ✓ seen)'];
  if (status.pending?.length) parts.push(`waiting: ${status.pending.map((entry) => entry.title || entry.streamId).join(', ')}`);
  const last = status.last;
  if (last) parts.push(last.ok ? `last removed ${when(last.at)}: ${last.title} (${last.percent}%)` : `last attempt ${when(last.at)} failed: ${last.error}`);
  else if (status.enabled) parts.push('nothing removed yet this run');
  if (status.counters?.removed) parts.push(`${status.counters.removed} removed since start`);
  return parts.join(' · ');
}

async function renderAutoRemoveStatus() {
  const out = $('#autoremove-status');
  if (!out) return;
  try {
    out.textContent = autoRemoveStatusText(await api('/api/playlist/autoremove', { silent: true }));
  } catch (error) {
    out.textContent = `watched removal: ${error.message}`;
  }
}

/** Status line + run button under the Playlist settings card: the series schedule. */
function seriesScheduleStatusText(status) {
  if (!status) return 'series schedule: status unavailable';
  const when = (iso) => String(iso || '').slice(0, 16).replace('T', ' ');
  const parts = [status.enabled
    ? `series schedule on — new seasons/episodes are checked every ${status.intervalMinutes} min`
    : 'series schedule off — new seasons/episodes are not added automatically'];
  if (status.running) parts.push('a check is running');
  else if (status.nextRunAt) parts.push(`next check ${when(status.nextRunAt)}`);
  const last = status.lastSummary;
  if (last) {
    parts.push(last.skipped
      ? 'last check skipped'
      : `last check ${when(status.lastFinishedAt || last.at)}: ${last.shows} series, ${last.added} episode(s) added${last.failed ? `, ${last.failed} failed` : ''}${last.completions ? `, ${last.completions} season(s) completed` : ''}`);
  } else if (status.enabled) parts.push('nothing checked yet this run');
  if (status.seasons) {
    const seen = status.seasons;
    if (seen.completed) parts.push(`${seen.completed} season(s) completed since start${seen.nextSeasons ? `, ${seen.nextSeasons} next season(s) loaded` : ''}${seen.endedMessages ? `, ${seen.endedMessages} ended-series message(s) sent` : ''}`);
  }
  return parts.join(' · ');
}

async function renderSeriesScheduleStatus() {
  const out = $('#series-schedule-status');
  if (!out) return;
  try {
    out.textContent = seriesScheduleStatusText(await api('/api/playlist/series-schedule', { silent: true }));
  } catch (error) {
    out.textContent = `series schedule: ${error.message}`;
  }
}

function wireSeriesScheduleTools() {
  $('#btn-series-schedule-run')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    const out = $('#series-schedule-status');
    if (out) out.innerHTML = '<span class="spin"></span> Checking the series…';
    try {
      const data = await api('/api/playlist/series-schedule/run', { method: 'POST', silent: true });
      toast(data.skipped
        ? 'A series check is already running'
        : `Series check: ${data.shows} series checked, ${data.added} episode(s) added`, data.added ? 'ok' : 'info', 8000);
    } catch (error) {
      toast(`Series check failed: ${error?.data?.error || error.message}`, 'err', 10000);
    } finally {
      button.disabled = false;
      renderSeriesScheduleStatus().catch(() => {});
    }
  });
}

function wireAutoPushTools() {
  $('#btn-autopush-now')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    const out = $('#autopush-status');
    if (out) out.innerHTML = '<span class="spin"></span> Pushing the bouquet…';
    try {
      const data = await api('/api/playlist/enigma2', { method: 'POST', body: { action: 'push' }, silent: true });
      toast(`Bouquet pushed: ${data.bouquet?.count ?? 0} entries${data.epg?.message ? ` — ${data.epg.message}` : ''}`, 'ok', 8000);
    } catch (error) {
      toast(`Bouquet push failed: ${error?.data?.error || error.message}`, 'err', 10000);
    } finally {
      button.disabled = false;
      renderAutoPushStatus().catch(() => {});
    }
  });
}

/** Buttons + status line under the Watcharr settings card. */
function watcharrTools() {
  return `<div class="row" style="margin-top:10px">
      <button type="button" class="btn sm ghost" id="btn-watcharr-test" title="log in with the URL/username/password as typed above (unsaved values are used)">⇄ test connection</button>
      <button type="button" class="btn sm ghost" id="btn-watcharr-preview" title="show what a sync would do — nothing is changed in Watcharr or in the playlist">👁 preview</button>
      <button type="button" class="btn sm" id="btn-watcharr-sync" title="run a full two-way pass now with the saved settings">↻ sync now</button>
    </div>
    <div class="mut" id="watcharr-status" role="status" aria-live="polite" style="margin-top:8px">…</div>
    <div id="watcharr-plan" class="hide" style="margin-top:8px"></div>`;
}

function watcharrStatusText(status) {
  if (!status) return 'status unavailable';
  if (!status.enabled) return status.configured ? 'sync is off — tick “Enabled” and save.' : 'not configured yet: enter the URL and the login of your Watcharr, tick “Enabled” and save.';
  const last = status.lastSync;
  const remote = status.remote || {};
  const counts = remote.counts || {};
  const parts = [];
  if (status.syncing) parts.push('syncing…');
  if (last) {
    parts.push(last.ok
      ? `last sync ${String(last.at).slice(0, 16).replace('T', ' ')} (${last.reason}): ${last.pulled} pulled, ${last.pushedFinished} finished${last.pushedEpisodes ? ` (+${last.pushedEpisodes} episodes)` : ''} + ${last.pushedPlanned} planned pushed${last.applied ? `, ${last.applied} playlist item(s) ${status.onFinished === 'remove' ? 'removed' : 'disabled'}` : ''}${last.skipped ? `, ${last.skipped} skipped` : ''}${last.unmatched ? `, ${last.unmatched} without TMDB id` : ''}`
      : `last sync ${String(last.at).slice(0, 16).replace('T', ' ')} failed: ${last.error}`);
  } else parts.push('no sync yet');
  if (remote.fetchedAt) parts.push(`Watcharr has ${remote.total} title(s): ${['FINISHED', 'WATCHING', 'PLANNED', 'HOLD', 'DROPPED'].filter((k) => counts[k]).map((k) => `${counts[k]} ${k.toLowerCase()}`).join(', ') || 'none'}`);
  if (status.enabled && !status.tmdbConfigured) parts.push('no TMDB key (Metadata): only titles that already carry a TMDB id are synced');
  if (status.enabled && !status.autoSync) parts.push('manual only — nothing runs until you press preview / sync now');
  const twice = status.playlistDuplicates || [];
  if (twice.length) parts.push(`${twice.length} title(s) in the playlist more than once — Watcharr gets each once; the copies are tagged “duplicate” on the Playlist tab: ${twice.slice(0, 3).map((d) => `${d.title} ×${d.streams.length}`).join(', ')}${twice.length > 3 ? ' …' : ''}`);
  if (status.unmatched?.length) parts.push(`not matched to TMDB (not synced): ${status.unmatched.slice(0, 5).map((u) => `${u.title}${u.year ? ` (${u.year})` : ''}`).join(', ')}${status.unmatched.length > 5 ? ` +${status.unmatched.length - 5}` : ''}`);
  return parts.join(' · ');
}

async function renderWatcharrStatus() {
  const out = $('#watcharr-status');
  if (!out) return;
  const status = await refreshWatcharrPresence();
  if (status?.enabled) {
    try { status.playlistDuplicates = (await api('/api/playlist/duplicates', { silent: true })).groups || []; } catch { status.playlistDuplicates = []; }
  }
  out.textContent = watcharrStatusText(status);
}

/** The action list of a preview (or of the pass just run), as a short table. */
function watcharrPlanMarkup(summary, { preview }) {
  const actions = Array.isArray(summary?.actions) ? summary.actions : [];
  const label = {
    'push-finished': (a) => `→ Watcharr: FINISHED${a.via === 'update' ? ` (was ${a.from})` : ''}`,
    'push-planned': () => '→ Watcharr: PLANNED',
    'push-episode': () => '→ Watcharr: episode FINISHED',
    'push-show': (a) => `→ Watcharr: show ${a.status || 'WATCHING'}${a.why ? ` (${a.why})` : ''}`,
    apply: (a) => `← playlist item ${a.what === 'remove' ? 'removed' : 'disabled'} (${a.why || 'FINISHED in Watcharr'})`,
    skip: (a) => `skipped: ${a.why}`,
    duplicate: (a) => `duplicate: ${a.why}`,
    unmatched: (a) => `not synced: ${a.why}`,
  };
  if (!summary) return '';
  if (!summary.ok) return `<div class="param-msg err">${escapeHtml(summary.error || 'failed')}</div>`;
  const head = preview
    ? `Preview — a sync now would: ${summary.pushedFinished} × FINISHED${summary.pushedEpisodes ? ` (+ ${summary.pushedEpisodes} episode${summary.pushedEpisodes === 1 ? '' : 's'})` : ''}, ${summary.pushedPlanned} × PLANNED, ${summary.applied} playlist item(s) ${summary.applied ? 'disabled/removed' : 'touched'}${summary.skipped ? `, ${summary.skipped} skipped` : ''}${summary.unmatched ? `, ${summary.unmatched} without TMDB id` : ''}. Nothing has been changed yet.`
    : `Done — ${summary.pushedFinished} × FINISHED${summary.pushedEpisodes ? ` (+ ${summary.pushedEpisodes} episode${summary.pushedEpisodes === 1 ? '' : 's'})` : ''}, ${summary.pushedPlanned} × PLANNED pushed, ${summary.applied} playlist item(s) disabled/removed${summary.skipped ? `, ${summary.skipped} skipped` : ''}${summary.unmatched ? `, ${summary.unmatched} without TMDB id` : ''}.`;
  const rows = actions.filter((a) => a.kind !== 'unmatched' || actions.length < 60).slice(0, 200).map((a) => `<tr><td>${escapeHtml(a.title || '')}${a.season && a.episode ? ` <b>${seriesLabel(a.season, a.episode)}</b>` : ''}${a.year ? ` <span class="mut">(${a.year})</span>` : ''} <span class="mut">${escapeHtml(a.type || '')}</span></td><td>${escapeHtml((label[a.kind] || (() => a.kind))(a))}</td></tr>`).join('');
  return `<div class="meta">${escapeHtml(head)}</div>
    ${rows ? `<table class="watcharr-plan" style="margin-top:6px"><tbody>${rows}</tbody></table>` : '<div class="mut">Nothing to do — both sides agree.</div>'}
    ${preview && (summary.pushedFinished + summary.pushedPlanned + summary.applied + (summary.pushedEpisodes || 0)) ? '<div class="row" style="margin-top:8px"><button type="button" class="btn sm pri" id="btn-watcharr-apply">✓ apply — sync now</button><button type="button" class="btn sm ghost" id="btn-watcharr-plan-close">close</button></div>' : '<div class="row" style="margin-top:8px"><button type="button" class="btn sm ghost" id="btn-watcharr-plan-close">close</button></div>'}`;
}

function showWatcharrPlan(summary, { preview }) {
  const host = $('#watcharr-plan');
  if (!host) return;
  host.innerHTML = watcharrPlanMarkup(summary, { preview });
  host.classList.remove('hide');
  $('#btn-watcharr-plan-close', host)?.addEventListener('click', () => { host.classList.add('hide'); host.innerHTML = ''; });
  $('#btn-watcharr-apply', host)?.addEventListener('click', () => $('#btn-watcharr-sync')?.click());
}

function wireWatcharrTools() {
  $('#btn-watcharr-preview')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    const host = $('#watcharr-plan');
    if (host) { host.classList.remove('hide'); host.innerHTML = '<div class="meta"><span class="spin"></span> Reading the Watcharr list and comparing…</div>'; }
    try {
      const data = await api('/api/watcharr/sync', { method: 'POST', body: { dryRun: true }, silent: true });
      showWatcharrPlan(data.summary, { preview: true });
    } catch (error) {
      showWatcharrPlan(error?.data?.summary || { ok: false, error: error.message }, { preview: true });
    } finally { button.disabled = false; }
  });
  $('#btn-watcharr-test')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const body = { url: $('#set-watcharr-url')?.value || '', username: $('#set-watcharr-username')?.value || '', password: $('#set-watcharr-password')?.value || '' };
    button.disabled = true;
    try {
      const result = await api('/api/watcharr/test', { method: 'POST', body, silent: true });
      if (result.ok) toast(`Watcharr answers: ${result.total} title(s) in the watched list of “${body.username}”${result.tmdb ? '' : ' — add a TMDB key under Metadata so titles without an id can be matched'}`, 'ok', 8000);
      else toast(`Watcharr: ${result.error}`, 'err', 10000);
    } catch (error) { toast(error.message, 'err'); } finally { button.disabled = false; }
  });
  $('#btn-watcharr-sync')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const out = $('#watcharr-status');
    button.disabled = true;
    if (out) out.textContent = 'syncing…';
    try {
      const data = await api('/api/watcharr/sync', { method: 'POST', body: {}, silent: true });
      const summary = data.summary || {};
      toast(summary.ok ? `Synced: ${summary.pulled} pulled, ${summary.pushedFinished} finished${summary.pushedEpisodes ? ` (+${summary.pushedEpisodes} episodes)` : ''} + ${summary.pushedPlanned} planned pushed` : `Sync failed: ${summary.error || data.error}`, summary.ok ? 'ok' : 'err', 8000);
      showWatcharrPlan(summary, { preview: false });
      if (initialized.has('hist')) VMHistory?.refresh?.();
      if (initialized.has('list')) VMPlaylist.refresh?.().catch(() => {});
    } catch (error) {
      toast(error?.data?.summary?.error || error.message, 'err', 10000);
      showWatcharrPlan(error?.data?.summary || { ok: false, error: error.message }, { preview: false });
    } finally {
      button.disabled = false;
      renderWatcharrStatus().catch(() => {});
    }
  });
}

async function loadSettings() {
  try {
    const res = await api('/api/config');
    state.config = res.config;
    const draft = structuredClone(res.config);
    $('#settings-grid').innerHTML = SETTINGS_SECTIONS.map((section) => {
      // A card is a UI grouping, not necessarily a config section: Xtream Codes
      // has its own card but its two options live under `playlist`.
      const configKey = section.path || section.key;
      const source = draft[configKey] || {};
      return `
      <div class="card" data-set-section="${escapeHtml(section.key)}">
        <div class="cardhead"><h2 style="margin:0">${titleWithTip(section.title, SETTINGS_NOTES[section.key])}</h2>
          <span class="mut">${section.fields.length} field(s)</span></div>
        <div class="set-fields">
        ${section.fields.map(([key, type, options]) => {
          const value = source[key];
          const id = `set-${section.key}-${key}`;
          const [label, hint] = SETTINGS_LABELS[`${configKey}.${key}`] || [key, ''];
          if (type === 'bool') {
            return `<div class="field" data-set-field="${id}"><label class="check-row" style="margin:0"><input type="checkbox" id="${id}" ${value ? 'checked' : ''}> ${escapeHtml(label)} ${tip(hint)}</label></div>`;
          }
          if (type === 'select') {
            // An option is either a plain string or a `{ value, label }` pair —
            // the receiver's service type needs the pair, because the number
            // that is saved says nothing on its own.
            const choices = (options || []).map((option) => (option && typeof option === 'object'
              ? { value: option.value, label: option.label || String(option.value) }
              : { value: option, label: String(option) }));
            return `<div class="field" data-set-field="${id}"><label for="${id}">${escapeHtml(label)} ${tip(hint)}</label><select id="${id}">${choices.map((choice) => `<option value="${escapeHtml(choice.value)}" ${String(value) === String(choice.value) ? 'selected' : ''}>${escapeHtml(choice.label)}</option>`).join('')}</select></div>`;
          }
          if (type === 'list') {
            const list = Array.isArray(value) ? value : String(value ?? '').split(',').map((part) => part.trim()).filter(Boolean);
            return `<div class="field" data-set-field="${id}"><label for="${id}">${escapeHtml(label)} ${tip(hint)}</label><input id="${id}" value="${escapeHtml(list.join(', '))}" placeholder="comma separated"></div>`;
          }
          const inputType = type === 'password' ? 'password' : type === 'number' ? 'number' : 'text';
          const constraints = section.key !== 'playlist' ? ''
            : key === 'autoCheckIntervalMinutes' ? ' min="15" max="10080" step="15"'
            : key === 'seriesScheduleIntervalMinutes' ? ' min="15" max="10080" step="15"'
            : key === 'prewarmTrustMinutes' ? ' min="2" max="240" step="1"'
            : key === 'autoRemoveWatchedDelaySec' ? ' min="0" max="3600" step="10"'
            : key === 'watchedPercent' ? ' min="1" max="100" step="1"' : '';
          return `<div class="field" data-set-field="${id}"><label for="${id}">${escapeHtml(label)} ${tip(hint)}</label><input id="${id}" type="${inputType}"${constraints} value="${escapeHtml(value ?? '')}"></div>`;
        }).join('')}
        </div>
        ${section.key === 'xtream' ? xtreamAccountNote(source) : ''}
        ${section.key === 'watcharr' ? watcharrTools() : ''}
        ${section.key === 'enigma2' ? enigma2AutoPushTools() : ''}
        ${section.key === 'playlist' ? `<div class="row" style="margin-top:10px">
          <button type="button" class="btn sm ghost" id="btn-series-schedule-run" title="check the playlist's series for new seasons/episodes right now (the same run the schedule does)">↻ run series check now</button>
        </div>
        <div class="mut" id="autoremove-status" role="status" aria-live="polite" style="margin-top:8px">…</div>
        <div class="mut" id="series-schedule-status" role="status" aria-live="polite" style="margin-top:8px">…</div>` : ''}
      </div>`;
    }).join('');
    wireWatcharrTools();
    renderWatcharrStatus().catch(() => {});
    wireAutoPushTools();
    renderAutoPushStatus().catch(() => {});
    renderAutoRemoveStatus().catch(() => {});
    wireSeriesScheduleTools();
    renderSeriesScheduleStatus().catch(() => {});
    const hint = $('#settings-hint');
    if (hint) hint.textContent = `${SETTINGS_SECTIONS.length} section(s) loaded from /api/config`;
  } catch (error) {
    const grid = $('#settings-grid');
    if (grid) grid.innerHTML = `<div class="card"><h2>Settings could not be loaded</h2>
      <div class="param-msg err">${escapeHtml(error.message)}</div>
      <div class="row"><button class="btn" id="btn-settings-retry">try again</button></div></div>`;
    $('#btn-settings-retry')?.addEventListener('click', () => loadSettings().catch(() => {}));
    throw error;
  }
}

async function saveSettings() {
  const patch = {};
  for (const section of SETTINGS_SECTIONS) {
    // Cards are a UI grouping: Xtream Codes has its own card but writes into the
    // `playlist` config section, so two cards can share one target. Merge into
    // what an earlier card collected instead of replacing it.
    const configKey = section.path || section.key;
    const target = patch[configKey] || (patch[configKey] = {});
    for (const [key, type, options] of section.fields) {
      const el = $(`#set-${section.key}-${key}`);
      if (!el) continue;
      let value;
      if (type === 'bool') value = el.checked;
      else if (type === 'number') value = Number(el.value);
      // A select whose options carry numbers (the receiver's service type)
      // saves the number, not the string the DOM hands back — the server
      // validates it against the same four types.
      else if (type === 'select' && (options || []).some((option) => typeof option === 'number' || typeof option?.value === 'number')) value = Number(el.value);
      else if (type === 'list') value = el.value.split(',').map((part) => part.trim()).filter(Boolean);
      else value = el.value;
      // A masked password field the operator did not touch means "keep it" —
      // the server drops the mask too, but never send it in the first place.
      if (type === 'password' && /^•+$/.test(String(value))) continue;
      target[key] = value;
    }
  }
  // The login is enforced by the very next request (the server reads it from
  // the live configuration), so say what the browser is about to ask for —
  // otherwise the first sign of the change is a 401 and a bare password
  // dialog. `password` only appears in the patch when it was retyped: the
  // form skips a field it could only show as a mask, and a mask (or an empty
  // field) in the loaded config is how we know whether one is stored.
  const loginBefore = String(state.config?.app?.username || '');
  const loginAfter = String(patch.app?.username || '');
  const passwordAfter = patch.app?.password === undefined
    ? Boolean(state.config?.app?.password)
    : Boolean(patch.app?.password);
  const loginTouched = loginAfter !== loginBefore || patch.app?.password !== undefined;
  const saved = await api('/api/config', { method: 'PUT', body: patch });
  if (saved?.config) state.config = saved.config;
  toast('Settings saved to /config/vumovie.json', 'ok');
  if (patch.watcharr) setTimeout(() => renderWatcharrStatus().catch(() => {}), 400);
  if (patch.enigma2 || patch.playlist) setTimeout(() => renderAutoPushStatus().catch(() => {}), 400);
  if (patch.playlist) setTimeout(() => renderAutoRemoveStatus().catch(() => {}), 400);
  if (patch.playlist) setTimeout(() => renderSeriesScheduleStatus().catch(() => {}), 400);
  if (loginTouched) {
    if (loginAfter && passwordAfter) toast(`Login “${loginAfter}” is active now — the browser asks for it on the next request`, 'warn', 10000);
    else if (loginAfter) toast(`No password set, so the login stays off — the UI is open on the LAN. Add a password to switch “${loginAfter}” on.`, 'warn', 10000);
    else toast('Login switched off — the web interface is open on the LAN again', 'info', 8000);
  }
  loadHealth();
  // The Stream tab prints the Xtream account and every URL that carries it, so
  // a new username/password has to show up there without a page reload.
  if (initialized.has('stream')) refreshStream().catch(() => {});
}

function wireSettings() {
  wireSubtitleSourceForm();
  $('#btn-save-settings')?.addEventListener('click', () => saveSettings().catch((error) => toast(error.message, 'err')));
  $('#btn-reload-settings')?.addEventListener('click', () => loadSettings().then(() => toast('Settings reloaded', 'ok', 2500)).catch((error) => toast(error.message, 'err')));
  $('#btn-hw-test')?.addEventListener('click', async () => {
    toast('Re-testing the hardware encoder — this can take ~30 s', 'info');
    try {
      const data = await api('/api/config/hwaccel/test', { method: 'POST', body: {} });
      const hw = data.hwaccel || {};
      toast(hw.available ? `VAAPI works (${hw.libvaDriver || hw.driver}, variant ${hw.fpsVariant})` : `No hardware acceleration: ${hw.reason || 'unknown reason'}`, hw.available ? 'ok' : 'warn', 10000);
      loadHealth();
    } catch (error) { toast(error.message, 'err'); }
  });
  $('#btn-diag')?.addEventListener('click', async () => {
    const out = $('#diag-out');
    out.textContent = 'running ffmpeg -version and a 2 s VAAPI encode per driver…';
    try {
      const data = await api('/api/diagnostics/ffmpeg', { silent: true });
      const report = data.report || {};
      out.textContent = JSON.stringify(report, null, 2);
      toast(report.ok ? 'ffmpeg diagnostics: ok' : 'ffmpeg diagnostics found a problem — see the report', report.ok ? 'ok' : 'warn');
    } catch (error) {
      out.textContent = error.message;
    }
  });
  $('#btn-cs-save')?.addEventListener('click', async () => {
    const id = $('#cs-id').value.trim();
    const home = $('#cs-home').value.trim();
    if (!/^[a-z0-9._-]+$/i.test(id) || !home) {
      toast('An id without spaces and a home URL are required', 'warn');
      return;
    }
    try {
      await api('/api/sources', {
        method: 'POST',
        body: {
          id,
          name: $('#cs-name').value.trim() || id,
          home,
          kind: 'browser',
          search: { url: $('#cs-search').value.trim() || `${home.replace(/\/$/, '')}/search/{query}` },
          resolve: { kind: 'browser' },
          enabled: true,
        },
      });
      toast('Custom source saved — it appears in the Search tab', 'ok');
      $('#cs-id').value = ''; $('#cs-name').value = ''; $('#cs-home').value = ''; $('#cs-search').value = '';
      await loadSources();
    } catch (error) { toast(error.message, 'err'); }
  });
}

/* ====================================================================== *
 * mobile — the same workflow, phone-sized
 * ====================================================================== */

async function initMobile() {
  await VMPlaylist.load().catch(() => {});
  // Mobile source selection — mirrors desktop but lives in state.mobile.selectedSources
  if (!Array.isArray(state.mobile.selectedSources)) state.mobile.selectedSources = [];
  try {
    const { sources } = await api('/api/sources', { silent: true });
    if (sources?.length) {
      state.sources = sources;
      state.mobile.selectedSources = state.mobile.selectedSources.length
        ? state.mobile.selectedSources.filter((id) => !sourceIsOff(sources.find((s) => s.id === id)))
        : sources.filter((s) => !sourceIsOff(s)).map((s) => s.id);
      renderMobSourceChips();
    }
  } catch {}
  renderMobileSourceLinks();
  $('#btn-mob-search')?.addEventListener('click', mobileSearch);
  $('#btn-mob-stop-all')?.addEventListener('click', stopAllSessions);
  renderMobileSessions();
  $('#btn-mob-discover')?.addEventListener('click', () => openDiscoveryModal('mobile'));
  $('#mob-q')?.addEventListener('keydown', (event) => { if (event.key === 'Enter') mobileSearch(); });
  $('#mob-sources')?.addEventListener('change', () => {
    const v = $('#mob-sources')?.value;
    if (v === 'all') {
      state.mobile.selectedSources = state.sources.filter((s) => !sourceIsOff(s)).map((s) => s.id);
    } else if (v === 'enabled') {
      state.mobile.selectedSources = state.sources.filter((s) => !sourceIsOff(s)).map((s) => s.id);
    }
    // custom keeps current selection
    renderMobSourceChips();
  });
  $('#mob-source-chips')?.addEventListener('click', (event) => {
    const chip = event.target.closest('.chip');
    if (!chip || !chip.dataset.id) return;
    const id = chip.dataset.id;
    const source = state.sources.find((entry) => entry.id === id);
    const cur = state.mobile.selectedSources || [];
    const wasOn = cur.includes(id) && !sourceIsOff(source);
    if (!wasOn && sourceIsOff(source)) {
      // Ticking an off source switches it back on (persisted), the same way
      // the Search tab does — it cannot be searched while it is disabled.
      api('/api/sources/enabled', { method: 'POST', body: { sources: [{ id, enabled: true }] }, silent: true })
        .then(() => {
          state.mobile.selectedSources = [...new Set([...cur, id])];
          return loadSources();
        })
        .catch((error) => toast(`Could not enable ${source?.name || id}: ${error?.message || error}`, 'err'));
      return;
    }
    state.mobile.selectedSources = wasOn ? cur.filter((x) => x !== id) : [...cur, id];
    // If user manually toggles, mark select as custom
    const sel = $('#mob-sources');
    if (sel) sel.value = 'custom';
    renderMobSourceChips();
  });
  // "✓ all" switches every source back on (persisted, the same call the Search
  // tab and the source check use) and ticks them all; "enabled only" just
  // ticks the sources that are on right now — it does not switch any on.
  $('#btn-mob-sources-all')?.addEventListener('click', async () => {
    await setEverySourceEnabled(true);
    state.mobile.selectedSources = state.sources.filter((s) => !sourceIsOff(s)).map((s) => s.id);
    const sel = $('#mob-sources');
    if (sel) sel.value = 'enabled';
    renderMobSourceChips();
  });
  $('#btn-mob-sources-enabled')?.addEventListener('click', () => {
    state.mobile.selectedSources = state.sources.filter((s) => !sourceIsOff(s)).map((s) => s.id);
    const sel = $('#mob-sources');
    if (sel) sel.value = 'enabled';
    renderMobSourceChips();
  });
  $('#mob-results')?.addEventListener('click', (event) => {
    const metaBtn = event.target.closest('[data-mob-meta]');
    if (metaBtn) {
      const group = state.mobile.results.find((c) => c.key === metaBtn.dataset.mobMeta);
      if (group) openSearchMetadata(group);
      return;
    }
    const previewBtn = event.target.closest('[data-mob-preview]');
    if (previewBtn) {
      const group = state.mobile.results.find((c) => c.key === previewBtn.dataset.mobPreview);
      if (group) previewGroup(group, previewBtn);
      return;
    }
    // A provider chip: only that provider's formats. The row itself: all of them.
    const provider = event.target.closest('[data-mprovider]');
    if (provider) {
      const row = provider.closest('[data-mgroup]');
      const group = state.mobile.results.find((candidate) => candidate.key === row?.dataset.mgroup);
      mobileSelect(group, { sourceId: provider.dataset.mprovider || '' });
      return;
    }
    const card = event.target.closest('[data-mgroup]');
    if (!card) return;
    const group = state.mobile.results.find((candidate) => candidate.key === card.dataset.mgroup);
    mobileSelect(group);
  });
  $('#mob-formats')?.addEventListener('click', (event) => {
    const scope = event.target.closest('[data-mscope-provider]');
    if (scope) {
      mobileSelect(state.mobile.group, { sourceId: scope.dataset.mscopeProvider || '' });
      return;
    }
    // Series picker: same data attributes as the Search tab's picker, scoped
    // here to the Mobile tab's own formats container.
    const seriesQuality = event.target.closest('[data-series-add-quality]');
    if (seriesQuality) {
      mobAddQuality(seriesQuality.dataset.seriesAddQuality, seriesQuality);
      return;
    }
    const seriesBest = event.target.closest('[data-series-add-best]');
    if (seriesBest) {
      const [season, episode] = String(seriesBest.dataset.seriesAddBest).split(':').map(Number);
      mobAddEpisodeBest(season, episode, seriesBest);
      return;
    }
    const seriesAdd = event.target.closest('[data-series-add]');
    if (seriesAdd) {
      const [season, episode, index] = String(seriesAdd.dataset.seriesAdd).split(':');
      const group = state.mobile.series?.episodes.get(seriesKey(season, episode));
      const candidate = group?.candidates?.[Number(index)];
      if (candidate) mobAddSeriesCandidate(candidate, Number(season), Number(episode), seriesAdd);
      return;
    }
    const seriesLoad = event.target.closest('[data-series-load]');
    if (seriesLoad) {
      const [season, episode] = String(seriesLoad.dataset.seriesLoad).split(':').map(Number);
      const group = state.mobile.series?.episodes.get(seriesKey(season, episode));
      if (group) group.open = true;
      mobLoadSeriesEpisode(season, episode);
      return;
    }
    const seriesReload = event.target.closest('[data-series-reload]');
    if (seriesReload) {
      const [season, episode] = String(seriesReload.dataset.seriesReload).split(':').map(Number);
      mobLoadSeriesEpisode(season, episode, { force: true });
      return;
    }
    const seasonAdd = event.target.closest('[data-season-add]');
    if (seasonAdd) { mobAddSeasonBest(seasonAdd.dataset.seasonAdd); return; }
    const seasonToggle = event.target.closest('[data-season-toggle]');
    if (seasonToggle) {
      const season = Number(seasonToggle.dataset.seasonToggle);
      if (state.mobile.series?.collapsed.has(season)) state.mobile.series.collapsed.delete(season);
      else state.mobile.series?.collapsed.add(season);
      mobRenderSeriesPicker();
      return;
    }
    if (event.target.closest('#mob-series-all')) { mobSetAllSeasons(true); return; }
    if (event.target.closest('#mob-series-clear')) { mobSetAllSeasons(false); return; }
    if (event.target.closest('#mob-series-load')) { mobLoadSelectedEpisodes({ announce: true }); return; }
    if (event.target.closest('#mob-manual-add')) { mobAddManualEpisodes(); return; }
    const probe = event.target.closest('[data-probe-url]');
    if (probe && probe.dataset.probeUrl) { probeUrl(probe.dataset.probeUrl); return; }
    const add = event.target.closest('[data-madd]');
    if (!add) return;
    mobileAdd(Number(add.dataset.madd));
  });
  $('#mob-formats')?.addEventListener('change', (event) => {
    const series = state.mobile.series;
    if (!series) return;
    const seasonCheck = event.target.closest('[data-season-check]');
    if (seasonCheck) {
      mobSetSeasonSelection(seasonCheck.dataset.seasonCheck, seasonCheck.checked);
    }
  });
  // Expanding an episode group resolves it on demand (first open only).
  $('#mob-formats')?.addEventListener('toggle', (event) => {
    const details = event.target?.closest?.('[data-ep-group]');
    if (!details || !details.open) return;
    const [season, episode] = String(details.dataset.epGroup).split(':').map(Number);
    const entry = state.mobile.series?.episodes.get(seriesKey(season, episode));
    if (entry) entry.open = true;
    if (entry && entry.status !== 'done' && entry.status !== 'loading') {
      mobLoadSeriesEpisode(season, episode);
    }
  }, true);
  $('#mob-formats')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.target?.id === 'mob-manual-episodes') {
      event.preventDefault();
      mobAddManualEpisodes();
    }
  });
  $('#btn-mob-refresh')?.addEventListener('click', () => VMPlaylist.refresh().then(refreshMobile));
  $('#mob-list')?.addEventListener('change', (event) => {
    const seasonSelect = event.target.closest('[data-mob-season-tpl]');
    if (seasonSelect) {
      VMPlaylist.assignSeasonTemplate(seasonSelect.dataset.mobSeasonTpl, seasonSelect.value).then(() => refreshMobile());
      return;
    }
    const select = event.target.closest('[data-mtpl]');
    if (!select) return;
    VMPlaylist.assignTemplate(select.dataset.mtpl, select.value).then(() => refreshMobile());
  });
  $('#mob-list')?.addEventListener('click', (event) => {
    const play = event.target.closest('[data-mob-play]');
    if (play) {
      const url = play.dataset.mobPlay;
      if (url) window.open(url, '_blank');
      return;
    }
    const prep = event.target.closest('[data-mob-prepare]');
    if (prep) {
      // Phone in hand, TV across the room: prove the link now, zap when the
      // tag says "ready ▶ instant" and the film starts at once.
      VMPlaylist.prepareStreams([prep.dataset.mobPrepare])
        .then(() => setTimeout(refreshMobile, 1600));
      return;
    }
    const rem = event.target.closest('[data-mob-remove]');
    if (rem) {
      VMPlaylist.removeItem(rem.dataset.mobRemove).then(() => refreshMobile());
      return;
    }
    const seasonToggle = event.target.closest('[data-mob-season-toggle]');
    if (seasonToggle) {
      VMPlaylist.patchSeason(seasonToggle.dataset.mobSeasonToggle, { enabled: seasonToggle.dataset.enabled === '1' }).then(() => refreshMobile());
      return;
    }
    const seasonPrepare = event.target.closest('[data-mob-season-prepare]');
    if (seasonPrepare) {
      VMPlaylist.prepareStreams(seasonPrepare.dataset.mobSeasonPrepare.split(',').filter(Boolean)).then(() => setTimeout(refreshMobile, 1600));
      return;
    }
    const seasonRemove = event.target.closest('[data-mob-season-remove]');
    if (seasonRemove) {
      const line = VMPlaylist.lines().find((candidate) => candidate.kind === 'season' && candidate.key === seasonRemove.dataset.mobSeasonRemove);
      if (!line || !window.confirm(`Remove “${line.show} · Season ${line.season}” (${line.items.length} episode(s)) from the playlist?`)) return;
      api(`/api/playlist/groups/${encodeURIComponent(line.key)}`, { method: 'DELETE' }).then(() => VMPlaylist.refresh()).then(() => refreshMobile());
      return;
    }
  });
  $('#btn-mob-sub-search')?.addEventListener('click', mobileSubtitleSearch);
  $('#mob-subs')?.addEventListener('click', (event) => {
    if (event.target.closest('[data-toggle-hidden]')) {
      state.mobile.subShowHidden = !state.mobile.subShowHidden;
      renderMobileSubtitles();
      if (state.mobile.subShowHidden) revealHiddenSection('mobile');
      return;
    }
    const button = event.target.closest('[data-mattach]');
    if (!button) return;
    const result = state.mobile.subs[Number(button.dataset.mattach)];
    if (!result) return;
    button.disabled = true;
    attachSubtitle(result, { streamId: $('#mob-sub-item').value })
      .then((data) => {
        state.mobile.subAttached = { ...result, language: data?.language || result.language, cues: data?.cues, check: data?.check, adjustment: data?.adjustment, attachedAt: new Date().toISOString() };
        renderMobileSubtitles();
        refreshMobile();
      })
      .catch((error) => { toast(error.message, 'err'); button.disabled = false; });
  });
  $('#mob-sub-lang')?.addEventListener('change', renderMobileSubtitles);
  $('#btn-mob-generate')?.addEventListener('click', () => {
    const url = state.playlist.urls?.m3u;
    if (!url) return toast('No playlist URL yet', 'warn');
    window.location.href = url;
    mobileHint('playlist .m3u handed to the browser');
  });
  $('#btn-mob-push')?.addEventListener('click', async () => {
    const log = $('#mob-push-log');
    log.classList.remove('hide');
    log.textContent = 'pushing…';
    try {
      const data = await api('/api/playlist/enigma2', { method: 'POST', body: { action: 'push' }, silent: true });
      log.textContent = data.ok ? `✓ pushed ${data.bouquet?.count ?? 0} entries (${data.transport?.via || data.transport || 'receiver'})${data.epg ? `\nEPG: ${data.epg.message}` : ''}` : `✗ ${data.error || 'push failed'}`;
      if (data.epg?.requestId) watchBouquetEpg(data.epg.requestId, log);
      if (data.epg?.state === 'error') toast(data.epg.message, 'warn', 16000);
      toast(data.ok ? 'Bouquet pushed to the box' : 'Push failed', data.ok ? 'ok' : 'err');
    } catch (error) {
      log.textContent = `✗ ${error.message}`;
    }
  });
  $('#btn-mob-copy-url')?.addEventListener('click', () => copyText(state.playlist.urls?.page || ''));
}

function renderMobSourceChips() {
  const host = $('#mob-source-chips');
  const count = $('#mob-sources-count');
  if (!host) return;
  const sources = state.sources || [];
  const selected = state.mobile.selectedSources || [];
  if (!sources.length) {
    host.innerHTML = '<span class="meta">no sources</span>';
    if (count) count.textContent = '';
    return;
  }
  host.innerHTML = sources.map((s) => {
    const domains = sourceHomeEntries(s).map((entry) => entry.label).join(', ');
    const details = [s.notes, domains ? `Domains: ${domains}` : ''].filter(Boolean).join(' — ');
    const off = sourceIsOff(s);
    return `<span class="source-chip-option">
      <span class="chip ${selected.includes(s.id) && !off ? 'on' : ''}${off ? ' off' : ''}" data-id="${escapeHtml(s.id)}" role="button" tabindex="0" title="${escapeHtml(details || s.name)}${sourceStateNote(s)}">${escapeHtml(s.name)}${s.mirrors?.length ? ` <small class="chip-count">+${s.mirrors.length}</small>` : ''}${off || s.health?.ok === false ? ' ⚠' : ''}</span>
      ${sourceHomeOpenLink(s)}
    </span>`;
  }).join('');
  if (count) count.textContent = `${selected.length}/${sources.length} selected`;
  // Sync the quick select
  const sel = $('#mob-sources');
  if (sel) {
    const selectable = sources.filter((x) => !sourceIsOff(x));
    if (selected.length === selectable.length && selectable.every((x) => selected.includes(x.id))) sel.value = 'all';
    else if (selected.length === selectable.length && selected.every((id) => selectable.some((x) => x.id === id))) sel.value = 'enabled';
    else sel.value = 'custom';
  }
}

function mobileHint(text) {
  const hint = $('#mob-search-hint');
  if (hint) hint.textContent = text;
}

/**
 * The Mobile pane's version of beginSearch: the previous rows, the open title
 * and its formats must go before the request goes out — a search that takes
 * half a minute must not look like it answered with the old titles.
 */
function beginMobileSearch(query) {
  mobAbortSeriesLoads();
  state.mobile.results = [];
  state.mobile.group = null;
  state.mobile.activeSource = '';
  state.mobile.candidates = [];
  state.mobile.series = null;
  const host = $('#mob-results');
  if (host) host.innerHTML = `<div class="meta">searching “${escapeHtml(query)}”…</div>`;
  const formats = $('#mob-formats');
  if (formats) formats.innerHTML = '<div class="meta">Pick a title above — its metadata and every playable format appear here.</div>';
}

async function mobileSearch() {
  const q = ($('#mob-q')?.value || '').trim();
  if (!q) { mobileHint('type a title first'); return; }
  mobileHint('searching…');
  beginMobileSearch(q);
  const params = new URLSearchParams({ q, moviebox: 'true' });
  if ($('#mob-type')?.value) params.set('type', $('#mob-type').value);
  const selSources = state.mobile.selectedSources || [];
  if (selSources.length && selSources.length !== (state.sources||[]).length) {
    params.set('sources', selSources.join(','));
  } else if (!selSources.length) {
    // No sources selected -> fallback to enabled
    const enabled = (state.sources||[]).filter((s) => s.enabled).map((s) => s.id);
    if (enabled.length) params.set('sources', enabled.join(','));
  }
  try {
    const data = await api(`/api/find/search?${params}`, { silent: true });
    state.mobile.results = buildGroups(data.results || []).slice(0, 12);
    const host = $('#mob-results');
    host.innerHTML = state.mobile.results.length ? state.mobile.results.map((group) => {
      const providers = [...new Set(group.entries.map((entry) => entry.sourceId))];
      const poster = group.poster || group.entries.find((e) => e.poster)?.poster || '';
      return `<div class="mob-result-wrap" data-mgroup="${escapeHtml(group.key)}">
        <div class="row" style="gap:6px;align-items:flex-start">
          <button class="mob-result" style="flex-direction:row;align-items:flex-start;gap:10px;flex:1">
            ${poster ? `<img src="${escapeHtml(poster)}" alt="" style="width:54px;height:81px;object-fit:cover;border-radius:6px;flex-shrink:0" loading="lazy" onerror="this.remove()">` : '<div style="width:54px;height:81px;border-radius:6px;background:var(--card2);display:grid;place-items:center;flex-shrink:0">—</div>'}
            <span style="display:flex;flex-direction:column;gap:2px;min-width:0;text-align:left">
              <span class="mob-title">${escapeHtml(titleText(group))}</span>
              <span class="meta">${escapeHtml(group.kind)} · ${group.entries.length} format(s) from ${providers.length} provider(s)</span>
              <span class="meta" style="white-space:normal">${providers.map((id) => escapeHtml(sourceName(id))).join(', ')}</span>
            </span>
          </button>
          <button type="button" class="btn sm ghost" data-mob-preview="${escapeHtml(group.key)}" title="Preview in the browser without adding to the playlist" aria-label="Preview in the browser without adding to the playlist" style="flex-shrink:0">▶</button>
          <button class="btn sm ghost" data-mob-meta="${escapeHtml(group.key)}" title="TMDB/IMDb metadata" style="flex-shrink:0">ⓘ</button>
        </div>
        ${providers.length > 1 ? `<div class="row mob-provider-label">${providerChipsMarkup(group, { attr: 'data-mprovider' })}</div>` : ''}
      </div>`;
    }).join('') : '<div class="meta">nothing found</div>';
    const hiddenNote = hiddenKnownText(data.hidden);
    mobileHint(`${state.mobile.results.length} title(s)${hiddenNote ? ` · ${hiddenNote}` : ''}`);
  } catch (error) {
    mobileHint(error.message);
    const host = $('#mob-results');
    if (host) host.innerHTML = `<div class="meta">search failed — ${escapeHtml(error.message)}</div>`;
  }
}

async function mobileSelect(group, { sourceId = '' } = {}) {
  if (!group) return;
  const full = state.mobile.results.find((candidate) => candidate.key === group.key) || group;
  const entries = sourceId ? full.entries.filter((entry) => entry.sourceId === sourceId) : full.entries;
  if (!entries.length) { mobileHint(`no ${sourceName(sourceId)} format`); return; }
  mobAbortSeriesLoads();
  state.mobile.group = full;
  state.mobile.activeSource = sourceId || '';
  state.mobile.series = null;
  if (full.kind === 'series') {
    renderMobSeriesSkeleton(full, sourceId);
    mobLoadSeriesSeasons();
    return;
  }
  const host = $('#mob-formats');
  host.innerHTML = `<div class="meta">resolving ${entries.length} provider(s)${sourceId ? ` from ${escapeHtml(sourceName(sourceId))}` : ''}…</div>`;
  const collected = [];
  for (const entry of entries) {
    try {
      const data = await api('/api/find/resolve', {
        method: 'POST', silent: true,
        body: { url: entry.url, sourceId: entry.sourceId, title: entry.title, year: entry.year || null, kind: entry.kind || group.kind, probe: true, useBrowser: entry.sourceId !== 'moviebox' },
      });
      for (const candidate of data.candidates || []) collected.push({ ...candidate, _entry: entry });
    } catch { /* show what the other providers gave */ }
  }
  state.mobile.candidates = expandCandidateQualities(collected);
  const providerCount = new Set(full.entries.map((entry) => entry.sourceId)).size;
  const baseHtml = `
    <div class="mob-head"><b>${escapeHtml(titleText(full))}</b>
      <span class="meta">${escapeHtml(full.kind)} · ${sourceId ? `formats from ${escapeHtml(sourceName(sourceId))} only` : `formats from all ${providerCount} provider(s)`} · pick a quality to add it to the playlist</span></div>
    <div id="mob-enriched" class="meta" style="margin:6px 0">loading TMDB/IMDb…</div>
    ${providerCount > 1 ? `<div class="row mob-provider-label">${providerChipsMarkup(full, { activeSource: sourceId, attr: 'data-mscope-provider', all: true })}</div>` : ''}
    ${state.mobile.candidates.filter((candidate) => candidate.ok !== false).map((candidate) => {
      const index = state.mobile.candidates.indexOf(candidate);
      return `<button class="mob-format" data-madd="${index}">
        <span>${escapeHtml(fmtResolution(candidate) || candidate.quality || candidate.label || 'format')}</span>
        <span class="meta">${escapeHtml(sourceName(candidate.sourceId || candidate._entry?.sourceId))}${candidate.probe?.video?.codec ? ` · ${escapeHtml(candidate.probe.video.codec)}` : ''}</span>
      </button>`;
    }).join('') || '<div class="meta">no playable formats</div>'}`;
  host.innerHTML = baseHtml;
  fillMobileEnriched(host, full);
}

function fillMobileEnriched(host, full) {
  // Enrich async
  fetchEnrichedSearch(full).then((enriched)=>{
    const eh = host.querySelector('#mob-enriched');
    if (!eh) return;
    if (!enriched || (!enriched.tmdb && !enriched.omdb)) {
      eh.textContent = 'No TMDB/IMDb — add API key in Settings → Metadata';
      return;
    }
    const tmdb = enriched.tmdb;
    const omdb = enriched.omdb;
    const parts = [];
    if (tmdb?.overview) parts.push(`<div style="margin:4px 0">${escapeHtml(tmdb.overview.slice(0,280))}${tmdb.overview.length>280?'…':''}</div>`);
    if (tmdb?.genres?.length) parts.push(`<div class="meta">Genres: ${escapeHtml(tmdb.genres.join(', '))}</div>`);
    if (tmdb?.rating) parts.push(`<div class="meta">TMDB ★ ${tmdb.rating} (${tmdb.votes||0})</div>`);
    if (omdb?.imdbRating) parts.push(`<div class="meta">IMDb ★ ${omdb.imdbRating}</div>`);
    if (tmdb?.director?.length) parts.push(`<div class="meta">Director: ${escapeHtml(tmdb.director.join(', '))}</div>`);
    const links = [];
    if (tmdb?.tmdbUrl) links.push(`<a href="${escapeHtml(tmdb.tmdbUrl)}" target="_blank" rel="noreferrer">TMDB ↗</a>`);
    if (tmdb?.imdbUrl||omdb?.imdbUrl) links.push(`<a href="${escapeHtml(tmdb?.imdbUrl||omdb?.imdbUrl)}" target="_blank" rel="noreferrer">IMDb ↗</a>`);
    if (links.length) parts.push(`<div class="row" style="gap:6px;margin-top:4px">${links.join(' · ')}</div>`);
    eh.innerHTML = parts.join('') || 'No extra metadata';
  }).catch(()=>{ const eh=host.querySelector('#mob-enriched'); if(eh) eh.textContent='TMDB/IMDb failed'; });
}

async function mobileAdd(index) {
  const candidate = state.mobile.candidates[index];
  const group = state.mobile.group;
  if (!candidate || !group) return;
  const entry = candidate._entry || {};
  try {
    await createStreamChecked({
      title: group.title,
      year: entry.year || group.year || null,
      kind: entry.kind || group.kind || 'movie',
      poster: group.poster || entry.poster || '',
      description: entry.description || '',
      sourceId: candidate.sourceId || entry.sourceId || '',
      candidate: candidatePayload(candidate, entry.sourceId),
    });
    await VMPlaylist.refresh({ render: false });
    refreshMobile();
    toast(`“${group.title}” added to the playlist`, 'ok');
  } catch (error) {
    toast(error.message, error.cancelled ? 'info' : 'err');
  }
}

/* ---------------- mobile series picker (same cards as the Search tab) ----------------
 *
 * A series selected on the Mobile tab gets the same picker as the Search tab:
 * one card per season with episode pills above the formats, then the
 * quality-first matrix plus one collapsible per-episode group resolved on
 * demand when expanded. The card/group/matrix markup is shared
 * (seasonCardMarkup / seriesMatrixMarkup / seriesEpisodeGroupMarkup); only the
 * state (state.mobile.series) and the add path (mobile group instead of the
 * Search selection) are mobile-specific.
 */

function mobAbortSeriesLoads() {
  const series = state.mobile.series;
  if (!series) return;
  series.stopLoader = true;
  for (const group of series.episodes.values()) {
    try { group.controller?.abort(); } catch { /* already settled */ }
    if (group.status === 'loading' || group.status === 'queued') group.status = 'idle';
  }
  series.seq = (series.seq || 0) + 1;
}

/** Provider entries for the mobile series loads, honoring the scope chips. */
function mobSeriesEntries() {
  const group = state.mobile.group;
  if (!group) return [];
  const scope = state.mobile.activeSource || '';
  return scope
    ? (group.entries || []).filter((entry) => entry.sourceId === scope)
    : (group.entries || []);
}

function mobSeriesEpisodeKey() {
  const group = state.mobile.group;
  return `${group?.key || ''}|${state.mobile.activeSource || ''}`;
}

function mobSeriesSelectedEpisodes() {
  const series = state.mobile.series;
  if (!series) return [];
  return [...series.episodes.values()]
    .filter((group) => group.selected)
    .sort((a, b) => a.season - b.season || a.episode - b.episode);
}

function mobSeriesLoadedEpisodes() {
  return mobSeriesSelectedEpisodes().filter((group) => group.status === 'done' && (group.candidates || []).length);
}

function renderMobSeriesSkeleton(full, sourceId) {
  const host = $('#mob-formats');
  const providerCount = new Set((full.entries || []).map((entry) => entry.sourceId)).size;
  host.innerHTML = `
    <div class="mob-head"><b>${escapeHtml(titleText(full))}</b>
      <span class="meta">${escapeHtml(full.kind)} · ${sourceId ? `formats from ${escapeHtml(sourceName(sourceId))} only` : `formats from all ${providerCount} provider(s)`} · tick a season below (or “+ add season”), expand an episode to load it</span></div>
    <div id="mob-enriched" class="meta" style="margin:6px 0">loading TMDB/IMDb…</div>
    ${providerCount > 1 ? `<div class="row mob-provider-label">${providerChipsMarkup(full, { activeSource: sourceId, attr: 'data-mscope-provider', all: true })}</div>` : ''}
    <div class="series-picker">
      <div class="series-picker-head"><b>Seasons &amp; episodes</b><span class="mut" id="mob-series-source"></span></div>
      <div id="mob-seasons" class="season-cards"><div class="meta"><span class="spin"></span> loading seasons…</div></div>
      <div id="mob-series-manual" class="series-manual hide">
        <div class="field"><label for="mob-manual-season">Season</label><input id="mob-manual-season" type="number" min="0" value="1"></div>
        <div class="field"><label for="mob-manual-episodes">Episodes (e.g. 1-8)</label><input id="mob-manual-episodes" placeholder="1-8"></div>
        <button type="button" class="btn sm pri" id="mob-manual-add">add</button>
      </div>
      <div class="row series-picker-actions">
        <button type="button" class="btn sm ghost" id="mob-series-all">✓ all</button>
        <button type="button" class="btn sm ghost" id="mob-series-clear">✕ clear</button>
        <button type="button" class="btn sm pri" id="mob-series-load">⤓ load selected</button>
        <span class="mut" id="mob-series-summary"></span>
      </div>
      <div id="mob-series-status" class="meta episode-status" role="status" aria-live="polite"></div>
    </div>
    <div id="mob-series-formats"></div>`;
  fillMobileEnriched(host, full);
}

async function mobLoadSeriesSeasons() {
  const full = state.mobile.group;
  if (!full || full.kind !== 'series') return;
  const subjectEntry = (full.entries || []).find((entry) => entry.movieboxSubjectId);
  const series = newSeriesState({ key: full.key, title: full.title, year: full.year, movieboxSubjectId: subjectEntry?.movieboxSubjectId || null });
  state.mobile.series = series;
  const seq = ++series.seq;
  mobRenderSeriesCandidates();
  try {
    const params = new URLSearchParams({ title: full.title || '' });
    if (full.year) params.set('year', String(full.year));
    if (series.subjectId) params.set('subjectId', series.subjectId);
    const meta = (full.entries || []).find((entry) => entry.imdbId || entry.tmdbId) || {};
    if (meta.tmdbId) params.set('tmdbId', meta.tmdbId);
    if (meta.imdbId) params.set('imdbId', meta.imdbId);
    const data = await api(`/api/find/series?${params}`, { silent: true });
    if (state.mobile.series !== series || seq !== series.seq) return;
    series.source = data.source || 'none';
    series.seasons = Array.isArray(data.seasons) ? data.seasons : [];
    series.subjectId = data.subjectId || series.subjectId;
    series.tmdbId = data.tmdbId || null;
    series.errors = Array.isArray(data.errors) ? data.errors : [];
    if (!series.seasons.length) {
      mobRenderSeriesManual();
      return;
    }
    // Default: first season, all episodes selected — the first episode group
    // auto-loads so the formats area is not empty.
    const firstSeason = series.seasons[0];
    for (const entry of series.seasons) {
      for (const ep of entry.episodes || []) {
        series.episodes.set(seriesKey(entry.season, ep.episode), {
          season: entry.season,
          episode: ep.episode,
          name: ep.name || '',
          airDate: ep.airDate || null,
          selected: entry.season === firstSeason.season,
          status: 'idle',
          candidates: [],
          error: null,
          controller: null,
          open: entry.season === firstSeason.season && ep.episode === (entry.episodes[0]?.episode ?? 1),
        });
      }
    }
    mobRenderSeriesPicker();
    mobRenderSeriesCandidates();
    mobKickSeriesLoader();
  } catch (error) {
    if (state.mobile.series !== series) return;
    series.source = 'none';
    series.errors = [{ source: 'series', error: error.message }];
    mobRenderSeriesManual();
  }
}

/** No season source answered: manual season/episode number inputs. */
function mobRenderSeriesManual() {
  const series = state.mobile.series;
  $('#mob-series-source').textContent = 'manual entry';
  const host = $('#mob-seasons');
  if (host) {
    const reasons = (series?.errors || []).map((entry) => `${entry.source}: ${entry.error}`).join(' · ');
    host.innerHTML = `<div class="meta">No season list available${reasons ? ` — ${escapeHtml(reasons)}` : ''}. Add episodes by hand:</div>`;
  }
  $('#mob-series-manual')?.classList.remove('hide');
  mobUpdateSeriesSummary();
  mobRenderSeriesCandidates();
}

function mobAddManualEpisodes() {
  const series = state.mobile.series;
  if (!series) return;
  const season = Number($('#mob-manual-season')?.value) || 0;
  const episodes = parseEpisodeList($('#mob-manual-episodes')?.value);
  if (!season || !episodes.length) {
    toast('Enter a season and at least one episode (e.g. 1-8)', 'warn');
    return;
  }
  if (!series.seasons.some((entry) => entry.season === season)) {
    series.seasons.push({ season, name: `Season ${season}`, episodeCount: 0, episodes: [] });
    series.seasons.sort((a, b) => a.season - b.season);
  }
  const seasonEntry = series.seasons.find((entry) => entry.season === season);
  for (const episode of episodes) {
    const key = seriesKey(season, episode);
    if (!series.episodes.has(key)) {
      series.episodes.set(key, {
        season, episode, name: '', airDate: null,
        selected: true, status: 'idle', candidates: [], error: null, controller: null, open: false,
      });
    } else {
      series.episodes.get(key).selected = true;
    }
    if (!seasonEntry.episodes.some((item) => item.episode === episode)) {
      seasonEntry.episodes.push({ episode, name: `Episode ${episode}` });
      seasonEntry.episodes.sort((a, b) => a.episode - b.episode);
    }
  }
  if (series.source === 'none') series.source = 'manual';
  $('#mob-manual-episodes').value = '';
  mobRenderSeriesPicker();
  mobRenderSeriesCandidates();
  mobUpdateSeriesSummary();
}

function mobRenderSeriesPicker() {
  const series = state.mobile.series;
  const host = $('#mob-seasons');
  if (!series || !host) return;
  const sourceLabel = {
    moviebox: 'MovieBox', tmdb: 'TMDB', manual: 'manual', loading: '…', none: 'manual entry',
  }[series.source] || series.source;
  $('#mob-series-source').textContent = series.seasons.length
    ? `${sourceLabel} · ${series.seasons.length} season(s)`
    : sourceLabel;
  $('#mob-series-manual')?.classList.toggle('hide', series.source !== 'none' && series.source !== 'manual');
  host.innerHTML = series.seasons.map((entry) => seasonCardMarkup(series, entry)).join('') || '<div class="meta">No seasons listed.</div>';
  mobUpdateSeriesSummary();
}

function mobUpdateSeriesSummary() {
  const series = state.mobile.series;
  const host = $('#mob-series-summary');
  if (!host) return;
  if (!series) { host.textContent = ''; return; }
  const selected = mobSeriesSelectedEpisodes();
  const loaded = selected.filter((group) => group.status === 'done').length;
  const loading = selected.filter((group) => group.status === 'loading').length;
  const queued = selected.filter((group) => group.status === 'queued' || (group.status === 'idle' && series.loader)).length;
  const failed = selected.filter((group) => group.status === 'error').length;
  host.textContent = selected.length
    ? `${selected.length} episode(s) selected · ${loaded} loaded${loading ? ` · ${loading} loading` : ''}${queued ? ` · ${queued} queued` : ''}${failed ? ` · ${failed} without a format` : ''}`
    : 'nothing selected';
}

function mobSetSeasonSelection(season, selected) {
  const series = state.mobile.series;
  if (!series) return;
  for (const group of series.episodes.values()) {
    if (group.season !== Number(season)) continue;
    group.selected = selected;
    if (!selected && (group.status === 'loading' || group.status === 'queued')) { group.controller?.abort(); group.status = 'idle'; group.candidates = []; group.error = null; }
  }
  mobRenderSeriesPicker();
  mobRenderSeriesCandidates();
  if (selected) mobKickSeriesLoader();
}

function mobSetAllSeasons(selected) {
  const series = state.mobile.series;
  if (!series) return;
  for (const group of series.episodes.values()) {
    group.selected = selected;
    if (!selected && (group.status === 'loading' || group.status === 'queued')) { group.controller?.abort(); group.status = 'idle'; group.candidates = []; group.error = null; }
  }
  mobRenderSeriesPicker();
  mobRenderSeriesCandidates();
  if (selected) mobKickSeriesLoader();
}

/**
 * Resolve one S/E across the mobile result's (scoped) provider entries.
 * Cached: a loaded episode is not re-resolved unless `force`. Renders
 * progressively — each provider's answer appears as soon as it arrives.
 */
async function mobLoadSeriesEpisode(season, episode, { force = false } = {}) {
  const group = state.mobile.group;
  const series = state.mobile.series;
  if (!group || !series) return;
  const key = seriesKey(season, episode);
  const ep = series.episodes.get(key);
  if (!ep || !ep.selected) return;
  if (ep.status === 'loading') return;
  if (ep.status === 'done' && !force && ep.scopeKey === mobSeriesEpisodeKey()) {
    mobRenderSeriesCandidates();
    return;
  }
  ep.controller?.abort();
  const controller = new AbortController();
  ep.controller = controller;
  ep.status = 'loading';
  ep.error = null;
  ep.candidates = [];
  ep.scopeKey = mobSeriesEpisodeKey();
  mobRenderSeriesCandidates();
  mobUpdateSeriesSummary();
  const status = $('#mob-series-status');
  const entries = mobSeriesEntries();
  const collected = [];
  const errors = [];
  let finished = 0;
  const render = () => {
    if (state.mobile.series !== series || ep.controller !== controller) return;
    ep.candidates = expandCandidateQualities(collected);
    mobRenderSeriesCandidates();
    const playable = ep.candidates.filter((candidate) => candidate.ok !== false).length;
    if (status) {
      status.textContent = finished < entries.length
        ? `${seriesLabel(season, episode)}: resolving ${finished}/${entries.length} provider(s) · ${playable} format(s) ready…`
        : `${seriesLabel(season, episode)}: ${playable}/${ep.candidates.length} playable`;
    }
  };
  await Promise.all(entries.map(async (entry) => {
    if (controller.signal.aborted) return;
    try {
      const data = await api('/api/find/resolve', {
        method: 'POST',
        silent: true,
        signal: controller.signal,
        body: {
          url: entry.url,
          sourceId: entry.sourceId,
          title: entry.title || group.title,
          year: entry.year || group.year || null,
          kind: entry.kind || group.kind || 'series',
          season, episode,
          probe: true,
          useBrowser: entry.sourceId !== 'moviebox',
        },
      });
      if (controller.signal.aborted) return;
      for (const candidate of data.candidates || []) {
        collected.push({
          ...candidate,
          season, episode,
          sourceId: candidate.sourceId || entry.sourceId,
          _entry: entry,
        });
      }
      if (data.error) errors.push(data.error);
    } catch (error) {
      if (error?.name !== 'AbortError') errors.push(`${sourceName(entry.sourceId)}: ${error.message}`);
    } finally {
      finished += 1;
      render();
    }
  }));
  if (state.mobile.series !== series || ep.controller !== controller) return;
  ep.status = errors.length && !collected.length ? 'error' : 'done';
  ep.error = ep.status === 'error' ? errors[0] : (errors.length ? `${errors.length} provider(s) failed` : null);
  ep.candidates = expandCandidateQualities(collected);
  ep.controller = null;
  mobRenderSeriesCandidates();
  mobUpdateSeriesSummary();
}

/** Mobile "load selected": the background loader, awaited for the selection (see loadSelectedEpisodes). */
async function mobLoadSelectedEpisodes({ announce = false, force = false } = {}) {
  const series = state.mobile.series;
  if (!series) return;
  const selected = mobSeriesSelectedEpisodes();
  for (const group of selected) {
    if (group.status === 'error' || (force && group.status === 'done')) { group.status = 'idle'; group.candidates = []; group.error = null; }
  }
  const queue = seriesLoaderQueue(series);
  if (!queue.length && !series.loader) {
    if (announce) toast('Every selected episode is already loaded', 'info', 3000);
    return;
  }
  if (queue.length > 25) {
    toast(`Loading ${queue.length} episodes — each browser-source episode costs a full page sniff`, 'warn', 8000);
  }
  mobKickSeriesLoader();
  await waitForEpisodes(series, selected, () => state.mobile.series === series);
  if (state.mobile.series !== series) return;
  mobUpdateSeriesSummary();
  if (announce) {
    const loaded = mobSeriesLoadedEpisodes().length;
    toast(loaded ? `${loaded} episode(s) loaded` : 'No episode formats resolved', loaded ? 'ok' : 'warn');
  }
}

/** Mobile formats area for a series: quality matrix + per-episode groups. */
function mobRenderSeriesCandidates() {
  const series = state.mobile.series;
  const group = state.mobile.group;
  const host = $('#mob-series-formats');
  if (!host) return;
  if (!group || group.kind !== 'series' || !series) return;
  const selected = mobSeriesSelectedEpisodes();
  if (series.source === 'loading') {
    host.innerHTML = '<div class="meta"><span class="spin"></span> loading seasons…</div>';
    return;
  }
  if (!selected.length) {
    host.innerHTML = '<div class="meta">Tick a season above (or press “+ add season”) — its episodes resolve on demand when expanded.</div>';
    return;
  }
  const rows = seriesMatrixRows(mobSeriesLoadedEpisodes());
  const loadedCount = mobSeriesLoadedEpisodes().length;
  host.innerHTML = `
    ${rows.length ? seriesMatrixMarkup(rows, selected.length, loadedCount) : `<div class="meta">No episode loaded yet — expand one below or press “load selected”. ${selected.length} episode(s) selected.</div>`}
    <div class="episode-groups">
      ${selected.map((ep) => seriesEpisodeGroupMarkup(ep, mobSeriesEntries().length)).join('')}
    </div>`;
}

/** Mobile counterpart of addCandidateToPlaylist: adds from the mobile group. */
async function mobAddSeriesCandidate(candidate, season, episode, button = null) {
  const group = state.mobile.group;
  if (!candidate || !group) return null;
  const entry = candidate._entry || {};
  if (button) button.disabled = true;
  try {
    const se = Number(season ?? candidate.season) || null;
    const ep = Number(episode ?? candidate.episode) || null;
    const data = await createStreamChecked({
        title: se && ep ? `${group.title} ${seriesLabel(se, ep)}` : group.title,
        year: entry.year || group.year || null,
        kind: entry.kind || group.kind || 'series',
        poster: group.poster || entry.poster || '',
        description: entry.description || '',
        sourceId: candidate.sourceId || entry.sourceId || '',
        candidate: candidatePayload(candidate, entry.sourceId),
        season: se,
        episode: ep,
    });
    await VMPlaylist.refresh({ render: false });
    refreshMobile();
    toast(`Added “${data.stream.title}” to the playlist`, 'ok');
    if (button) button.textContent = '✓ added';
    return data.stream;
  } catch (error) {
    toast(error.message, error.cancelled ? 'info' : 'err');
    if (button) button.disabled = false;
    return null;
  }
}

/** Add one mobile episode in its preferred format (1080p first, see seriesPreferredCandidate). */
async function mobAddEpisodeBest(season, episode, button = null) {
  const series = state.mobile.series;
  const group = series?.episodes.get(seriesKey(season, episode));
  if (!group?.candidates?.length) return;
  const best = seriesPreferredCandidate(group.candidates);
  if (button) button.disabled = true;
  try {
    const stream = await mobAddSeriesCandidate(best, season, episode, button);
    if (stream) group.inPlaylist = true;
    return stream;
  } finally {
    mobRenderSeriesCandidates();
  }
}

function mobAddSeasonBest(season) {
  return addSeasonToPlaylist(state.mobile.series, season, {
    renderPicker: mobRenderSeriesPicker,
    renderCandidates: mobRenderSeriesCandidates,
    kick: mobKickSeriesLoader,
    waitFor: (groups) => waitForEpisodes(state.mobile.series, groups, () => state.mobile.series === series),
    addBest: (s, e) => mobAddEpisodeBest(s, e),
  });
}

/** Bulk add: one playlist item per episode for the given quality row. */
async function mobAddQuality(quality, button = null) {
  const series = state.mobile.series;
  if (!series) return;
  const rows = seriesMatrixRows(mobSeriesLoadedEpisodes());
  const row = rows.find((candidate) => candidate.quality === quality);
  if (!row) return;
  if (button) button.disabled = true;
  toast(`Adding ${row.episodes.length} episode(s) in ${row.resolution || quality}…`, 'info', 4000);
  let added = 0;
  let failed = 0;
  try {
    for (const { season, episode } of row.episodes) {
      const group = series.episodes.get(seriesKey(season, episode));
      const candidate = (group?.candidates || []).find((c) => seriesQualityKey(c) === quality && c.ok !== false)
        || (group?.candidates || []).find((c) => seriesQualityKey(c) === quality);
      if (!candidate) { failed += 1; continue; }
      const stream = await mobAddSeriesCandidate(candidate, season, episode);
      if (stream) added += 1; else failed += 1;
    }
  } finally {
    if (button) button.disabled = false;
  }
  toast(added ? `Added ${added} episode(s) in ${row.resolution || quality}${failed ? ` (${failed} failed)` : ''}` : `Nothing added in ${row.resolution || quality}`, added ? 'ok' : 'warn');
  mobRenderSeriesCandidates();
}

function refreshMobile() {
  const host = $('#mob-list');
  const summary = $('#mob-list-summary');
  const items = VMPlaylist.items();
  if (summary) summary.textContent = `${items.filter((item) => item.enabled).length}/${items.length} enabled`;
  if (!host) return;
  if (!items.length) {
    host.innerHTML = '<div class="meta">the playlist is empty — search above and pick a format</div>';
  } else {
    // A season of a series is one line here too (the whole season on/off,
    // one template, remove the season); the episodes are listed under it.
    const seasonMarkup = (line) => {
      const first = line.items[0] || {};
      const poster = first.poster || '';
      const on = line.items.filter((item) => item.enabled).length;
      const templateIds = [...new Set(line.items.map((item) => item.templateId || ''))];
      const current = templateIds.length === 1 ? templateIds[0] : '';
      return `
      <div class="mob-item mob-season" style="gap:10px">
        ${poster ? `<img src="${escapeHtml(poster)}" alt="" style="width:48px;height:72px;object-fit:cover;border-radius:6px;flex-shrink:0" loading="lazy" onerror="this.remove()">` : '<div style="width:48px;height:72px;border-radius:6px;background:var(--card2);display:grid;place-items:center;flex-shrink:0">—</div>'}
        <div class="mob-item-main">
          <div class="mob-title">${escapeHtml(line.show)}${line.year ? ` <span class="mut">(${line.year})</span>` : ''} · Season ${line.season}</div>
          <div class="meta">${line.items.length} episode(s) · ${on === line.items.length ? 'all on' : `${on}/${line.items.length} on`} ${templateIds.length > 1 ? tag('mixed templates', 'warn') : ''}</div>
          <div class="meta">${line.items.map((item) => `E${item.episode || '?'}${item.enabled ? '' : ' (off)'}`).join(' · ')}</div>
          <div class="row" style="margin-top:6px;gap:6px">
            <button class="btn sm" data-mob-season-toggle="${escapeHtml(line.key)}" data-enabled="${on === line.items.length ? '0' : '1'}" title="${on === line.items.length ? 'disable' : 'enable'} every episode">${on === line.items.length ? '⏸ season off' : '▶ season on'}</button>
            <button class="btn sm" data-mob-season-prepare="${escapeHtml(line.items.map((item) => item.streamId).join(','))}" title="prepare every episode now">🔥 prepare</button>
            <button class="btn sm ghost" data-mob-season-remove="${escapeHtml(line.key)}" title="remove the whole season from the playlist">⊖</button>
          </div>
        </div>
        <select class="mob-tpl" data-mob-season-tpl="${escapeHtml(line.key)}" aria-label="FFmpeg template for ${escapeHtml(line.show)} season ${line.season}" title="FFmpeg template (all episodes)">
          <option value="">${templateIds.length > 1 ? 'mixed' : 'guided builder'}</option>
          ${VMPlaylist.templates().map((tpl) => `<option value="${escapeHtml(tpl.id)}"${current === tpl.id ? ' selected' : ''}>${escapeHtml(tpl.name)}</option>`).join('')}
        </select>
      </div>`;
    };
    host.innerHTML = VMPlaylist.lines().map((line) => {
      if (line.kind === 'season') return seasonMarkup(line);
      const item = line.item;
      const poster = item.poster || '';
      const watchUrl = item.urls?.watch || '';
      const tsUrl = item.urls?.ts || '';
      return `
      <div class="mob-item" style="gap:10px">
        ${poster ? `<img src="${escapeHtml(poster)}" alt="" style="width:48px;height:72px;object-fit:cover;border-radius:6px;flex-shrink:0" loading="lazy" onerror="this.remove()">` : '<div style="width:48px;height:72px;border-radius:6px;background:var(--card2);display:grid;place-items:center;flex-shrink:0">—</div>'}
        <div class="mob-item-main">
          <div class="mob-title">${escapeHtml(item.title)}${item.year ? ` <span class="mut">(${item.year})</span>` : ''}</div>
          <div class="meta">${escapeHtml(fmtResolution(item))} ${item.subtitlePath ? tag(item.subtitleLanguage || 'sub', 'ok') : ''} ${item.enabled ? '' : '<span class="tag warn">off</span>'} ${(() => { const r = VMPlaylist.readinessOf?.(item.streamId); return r?.preparing ? tag('preparing…', 'info') : r?.ready ? tag('ready ▶ instant', 'ok') : r?.state === 'failed' ? tag('not working', 'err') : ''; })()}</div>
          <div class="row" style="margin-top:6px;gap:6px">
            <button class="btn sm pri" data-mob-play="${escapeHtml(watchUrl || tsUrl)}" title="stream on your mobile">▶ stream</button>
            <button class="btn sm" data-mob-prepare="${escapeHtml(item.streamId)}" title="prepare now: prove (or repair) this link in the background, so it starts instantly on the box">🔥 prepare</button>
            <button class="btn sm ghost" data-mob-remove="${escapeHtml(item.streamId)}" title="remove from playlist">⊖</button>
          </div>
        </div>
        <select class="mob-tpl" data-mtpl="${escapeHtml(item.streamId)}" aria-label="FFmpeg template for ${escapeHtml(item.title)}" title="FFmpeg template">
          <option value="">guided builder</option>
          ${VMPlaylist.templates().map((tpl) => `<option value="${escapeHtml(tpl.id)}"${(item.templateId || item.profileTemplateId) === tpl.id ? ' selected' : ''}>${escapeHtml(tpl.name)}</option>`).join('')}
        </select>
      </div>`;
    }).join('');
  }
  const select = $('#mob-sub-item');
  if (select) {
    const previous = select.value;
    select.innerHTML = items.map((item) => `<option value="${escapeHtml(item.streamId)}">${escapeHtml(item.title)}</option>`).join('') || '<option value="">(playlist empty)</option>';
    if (items.some((item) => item.streamId === previous)) select.value = previous;
  }
  const hint = $('#mob-output-hint');
  if (hint) hint.textContent = state.playlist.urls?.m3u ? `${items.filter((item) => item.enabled).length} item(s) in the outputs` : '';
  $('#btn-mob-copy-url')?.classList.toggle('hide', !state.playlist.urls?.page);
}

async function mobileSubtitleSearch() {
  const streamId = $('#mob-sub-item')?.value;
  if (!streamId) { toast('The playlist is empty', 'warn'); return; }
  const item = VMPlaylist.itemFor(streamId);
  const host = $('#mob-subs');
  host.innerHTML = '<div class="meta">searching…</div>';
  try {
    const data = await api('/api/subtitles/search', {
      method: 'POST', silent: true,
      body: { streamId, title: item?.title, year: item?.year || null, kind: item?.kind || 'movie', season: item?.season || null, episode: item?.episode || null },
    });
    state.mobile.subAnswer = { ...data, item };
    state.mobile.subShowHidden = false;
    renderMobileSubtitles();
  } catch (error) {
    host.innerHTML = `<div class="meta">${escapeHtml(error.message)}</div>`;
  }
}

function renderMobileSubtitles() {
  const host = $('#mob-subs');
  const data = state.mobile.subAnswer;
  if (!host || !data) return;
  const item = data.item;
  {
    const filter = $('#mob-sub-lang')?.value || 'nl';
    const inLanguage = (result) => filter === 'all' || (result.language || '').startsWith(filter);
    const results = (data.results || []).filter(inLanguage);
    const hidden = state.mobile.subShowHidden ? (data.hidden || []).filter(inLanguage).map((result) => ({ ...result, hidden: true })) : [];
    state.mobile.subs = results.concat(hidden);
    const attached = state.mobile.subAttached || data.attached || null;
    const toggle = hiddenToggleMarkup(data, 'mobile', state.mobile.subShowHidden);
    const head = `<div class="meta" style="margin-bottom:6px">${escapeHtml(item?.title || '')}${item?.year ? ` (${item.year})` : ''} ${videoMetaTags(data.video)} ${droppedHitsNote(data)} ${relaxedSearchNote(data)} ${toggle}</div>${attachedSubtitleMarkup(attached)}`;
    const firstHidden = state.mobile.subs.findIndex((result) => result.hidden);
    host.innerHTML = head + (state.mobile.subs.length ? state.mobile.subs.slice(0, 40).map((result, index) => {
      const isAttached = sameSubtitle(result, attached);
      return `${index === firstHidden ? '<div class="meta" id="sub-hidden-mobile-0" style="padding:10px 0 4px">hidden — the title or year did not match this film:</div>' : ''}
      <div class="mob-sub${isAttached ? ' is-attached' : ''}${result.hidden ? ' is-hidden' : ''}">
        <div><b>${escapeHtml(result.language || '??')}</b> <span class="meta">${escapeHtml(result.providerId || '')}</span>
          ${isAttached ? tag('✓ attached', 'ok') : ''}${result.hidden ? tag(`hidden: ${result.hiddenReason || 'did not match'}`, 'warn') : ''} ${subtitleNoteTags(result)}
          <div class="meta">${escapeHtml(result.release || result.title || '')}</div>
          ${subtitleMetaChips(result)}</div>
        <button class="btn sm pri" data-mattach="${index}"${isAttached ? ' disabled' : ''}>${isAttached ? '✓' : 'attach'}</button>
      </div>`;
    }).join('') : '<div class="meta">nothing found for this language</div>')
      + (toggle && !state.mobile.subShowHidden ? `<div class="row" style="padding:6px 0">${toggle}</div>` : '');
  }
}

/* ====================================================================== *
 * bootstrap
 * ====================================================================== */

/* ---------------- sidebar: mini (icons) / pinned (icons + labels) ---------------- */

const NAV_PIN_KEY = 'vu-movie.nav-pinned';

function initSidebar() {
  const app = $('.app');
  const button = $('#btn-nav-pin');
  const apply = (pinned) => {
    app.classList.toggle('nav-mini', !pinned);
    app.classList.toggle('nav-pinned', pinned);
    if (button) {
      button.textContent = pinned ? '⇤' : '⇥';
      button.title = pinned ? 'unpin — collapse to icons (hover expands)' : 'pin the large menu';
      button.setAttribute('aria-pressed', pinned ? 'true' : 'false');
      button.classList.toggle('on', pinned);
    }
    writeStoredText(NAV_PIN_KEY, pinned ? '1' : '0');
  };
  apply(readStoredText(NAV_PIN_KEY) === '1');
  button?.addEventListener('click', () => apply(!app.classList.contains('nav-pinned')));
}

/* ---------------- collapsible panes (the mobile sub-panes) ---------------- */

/**
 * Where a pane remembers that it was opened or closed.
 *
 * `.v2`: the Mobile tab's five panes now start **collapsed** (they are the five
 * steps of one workflow, and a phone should show the steps, not their forms).
 * A preference stored under the old key says "everything open" — it would
 * silently undo that default — so the key is bumped once; choices made from now
 * on are remembered again.
 */
const FOLD_KEY = 'vu-movie.folded.v2';

function foldedState() {
  const stored = readStoredJson(FOLD_KEY);
  return stored && typeof stored === 'object' ? stored : {};
}

/** Open/close one pane: body, glyph, aria and title move together. */
function setFold(button, folded, persist = true) {
  const key = button.dataset.fold;
  const body = $(`[data-fold-body="${key}"]`);
  if (!body) return;
  body.classList.toggle('hide', folded);
  button.textContent = folded ? '▸' : '▾';
  button.setAttribute('aria-expanded', folded ? 'false' : 'true');
  button.title = folded ? 'show this pane' : 'hide this pane';
  if (persist) writeStoredText(FOLD_KEY, JSON.stringify({ ...foldedState(), [key]: folded }));
  syncFoldAll();
}

/** Every foldable pane of the Mobile tab (the only tab that has them today). */
const mobileFoldButtons = () => $$('#p-mobile .foldbtn[data-fold]');

/** Keep the “collapse all / expand all” button in step with the panes. */
function syncFoldAll() {
  const button = $('#btn-mob-fold');
  if (!button) return;
  const buttons = mobileFoldButtons();
  const folded = buttons.filter((entry) => entry.getAttribute('aria-expanded') !== 'true').length;
  const allFolded = buttons.length > 0 && folded === buttons.length;
  button.textContent = allFolded ? '▾ expand all' : '▸ collapse all';
  button.title = allFolded ? 'open every pane of this tab' : 'close every pane of this tab';
}

function wireFolds() {
  const stored = foldedState();
  $$('.foldbtn[data-fold]').forEach((button) => {
    // The markup carries the default: a button rendered with aria-expanded
    // "false" means "this pane starts collapsed" (the five Mobile panes).
    const fallback = button.getAttribute('aria-expanded') === 'false';
    const saved = stored[button.dataset.fold];
    setFold(button, typeof saved === 'boolean' ? saved : fallback, false);
    const toggle = () => {
      const body = $(`[data-fold-body="${button.dataset.fold}"]`);
      if (body) setFold(button, !body.classList.contains('hide'));
    };
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      toggle();
    });
    const head = button.closest('.cardhead');
    if (head) {
      head.style.cursor = 'pointer';
      head.addEventListener('click', (e) => {
        if (e.target.closest('.tip')) return;
        if (e.target.closest('.foldbtn')) return;
        toggle();
      });
    }
  });
  $('#btn-mob-fold')?.addEventListener('click', () => {
    const buttons = mobileFoldButtons();
    const allFolded = buttons.every((entry) => entry.getAttribute('aria-expanded') !== 'true');
    buttons.forEach((entry) => setFold(entry, !allFolded));
  });
  syncFoldAll();
}

function wireShell() {
  $('#nav')?.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-p]');
    if (button) go(button.dataset.p);
  });
  window.addEventListener('hashchange', () => {
    const page = pageFromHash();
    if (page && page !== currentPage) go(page, { hash: false });
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && event.target?.matches?.('input,select,textarea')) event.target.blur();
  });
  document.addEventListener('click', (event) => {
    const hashLink = event.target.closest('a[href^="#"]');
    if (hashLink && APP_PAGES.includes(hashLink.getAttribute('href').slice(1))) {
      event.preventDefault();
      go(hashLink.getAttribute('href').slice(1));
    }
  });
}

Object.assign(App, {
  go,
  copy: copyText,
  openModal,
  closeModal,
  loadHealth,
  loadJobs,
  loadStreams,
  loadSources,
  loadFfmpegTemplates: async () => {
    const data = await api('/api/ffmpeg/templates', { silent: true });
    state.ffmpegTemplates = data.templates || [];
    state.defaultFfmpegTemplateId = data.defaultFfmpegTemplateId || '';
    state.ffmpegDefaults = data.ffmpegDefaults || {};
    state.ffmpegTemplatesLoaded = true;
    return state.ffmpegTemplates;
  },
  onTemplatesChanged: async () => {
    await VMPlaylist.refresh({ render: currentPage === 'list' }).catch(() => {});
    VMFfmpegEditor.renderLibrary();
    VMFfmpegEditor.renderTestTemplatePicker();
    if (VMFfmpegEditor.libraryEditor) VMFfmpegEditor.renderTestSources(VMFfmpegEditor.libraryEditor);
    if (currentPage === 'tpl-test') renderTestSourcePicker();
  },
  openStream: (id) => VMPlaylist.openMetadata(id, { popup: true }),
  cancelJob: async (id) => { await api(`/api/jobs/${id}/cancel`, { method: 'POST' }); loadJobs(); },
});
window.App = App;

async function bootstrap() {
  initTips();
  initSidebar();
  wireFolds();
  wireShell();
  VMPlaylist.wire();
  loadHealth();
  refreshWatcharrPresence();
  healthTimer = setInterval(() => {
    if (document.hidden) return;
    loadHealth();
    if (currentPage === 'dash') loadJobs();
  }, 15000);
  window.addEventListener('beforeunload', () => clearInterval(healthTimer));

  // The Mobile tab is the front door: it walks the same workflow as the desktop
  // tabs, in the order it has to be used, so the site always opens there. A
  // `#page` in the URL still wins, so deep links and bookmarks keep working.
  await go(pageFromHash() || 'mobile', { hash: false });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootstrap);
else bootstrap();
