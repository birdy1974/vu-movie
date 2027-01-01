/* vu-movie — the History tab.
 *
 * One row per title the app knows the fate of (GET /api/playlist/viewing):
 *   - seen      the play head reached the configured share of the length
 *   - played    started but not finished (bar shows how far)
 *   - removed   left the playlist; hidden from Search/Discover until shown again
 * Actions per row: search the title again, mark it as not seen, show a removed
 * title in search again. The data itself is written by the server
 * (src/playlist/history.js) — this file only presents it.
 */
'use strict';

const VMHistory = (() => {
  let data = { rows: [], counts: {}, watchedPercent: 75 };
  let view = 'seen';
  let filter = '';
  let loading = null;

  const reasonText = { removed: 'removed by you', 'stream-deleted': 'stream deleted', expired: 'expired', watched: 'watched' };
  const day = (iso) => (iso ? String(iso).slice(0, 10) : '');
  const minutes = (sec) => Math.round((Number(sec) || 0) / 60);

  function rowsFor(name) {
    const rows = data.rows || [];
    switch (name) {
      case 'seen': return rows.filter((row) => row.watch?.seen);
      case 'played': return rows.filter((row) => row.watch && !row.watch.seen);
      case 'removed': return rows.filter((row) => row.state === 'removed');
      case 'watcharr': return rows.filter((row) => row.external);
      default: return rows;
    }
  }

  function sortRows(rows) {
    // Most recent activity first: last play, else the removal, else the addition.
    const stamp = (row) => row.watch?.lastPlayedAt || row.removal?.removedAt || row.addedAt || row.external?.at || '';
    return [...rows].sort((a, b) => String(stamp(b)).localeCompare(String(stamp(a))));
  }

  function watchMarkup(watch) {
    if (!watch || !watch.plays) return '<span class="mut">not played</span>';
    const sessions = `${watch.plays} session${watch.plays === 1 ? '' : 's'}`;
    const last = watch.lastPlayedAt ? ` · last ${day(watch.lastPlayedAt)}` : '';
    if (watch.percent === null || watch.percent === undefined) {
      return `${tag(`played ${minutes(watch.playheadSec)} min`)} <span class="mut">length unknown · ${sessions}${last}</span>`;
    }
    const length = watch.durationSec ? ` of ${minutes(watch.durationSec)} min` : '';
    return `<span class="hist-bar${watch.seen ? ' seen' : ''}" aria-hidden="true"><i style="width:${Math.max(2, Math.min(100, watch.percent))}%"></i></span>`
      + `${tag(`${watch.seen ? '✓ seen' : 'played'} ${watch.percent}%`, watch.seen ? 'ok' : 'info')} `
      + `<span class="mut">${minutes(watch.playheadSec)}${length} · ${sessions}${last}</span>`;
  }

  /** "seen (Watcharr)" / "planned (Watcharr)": what the synced Watcharr says about the title. */
  function externalMarkup(external) {
    if (!external?.status) return '';
    const status = String(external.status).toLowerCase();
    const word = { finished: 'seen', planned: 'planned', watching: 'watching', dropped: 'dropped', hold: 'on hold' }[status] || status;
    const cls = status === 'finished' ? 'ok' : status === 'planned' ? 'info' : status === 'dropped' ? 'warn' : '';
    const when = external.at ? ` ${day(external.at)}` : '';
    const code = (ep) => `S${String(ep.season).padStart(2, '0')}E${String(ep.episode || 0).padStart(2, '0')}`;
    const scope = external.scope === 'episode' && external.season ? ` ${code(external)}` : external.scope === 'show' ? ' show' : '';
    const next = external.progress?.next ? tag(`next ${code(external.progress.next)}${external.progress.next.guessed ? '?' : ''}`, 'info') : '';
    return `<span title="status in Watcharr${scope}: ${escapeHtml(external.status)}${when}">${tag(`${word}${scope} (Watcharr)`, cls)}</span>${next}`;
  }

  function stateMarkup(row) {
    const external = externalMarkup(row.external);
    if (row.state === 'in-playlist') return tag('in playlist', 'info') + external;
    if (row.state === 'removed') {
      const why = reasonText[row.removal?.reason] || row.removal?.reason || 'removed';
      return `${tag(`${why} ${day(row.removal?.removedAt)}`.trim(), 'warn')}${row.removal?.forgotten ? tag('shown in search') : tag('hidden from search', 'warn')}${external}`;
    }
    if (row.state === 'watcharr') return `${external}${['FINISHED', 'DROPPED'].includes(row.external?.status) && row.kind !== 'series' ? tag('hidden from search', 'warn') : ''}`;
    return tag('not in playlist') + external;
  }

  function thumbMarkup(row) {
    const initials = String(row.title || '').split(/\s+/).slice(0, 2).map((w) => w[0] || '').join('').toUpperCase();
    return `<div class="pl-thumb" style="width:46px;height:69px">
      <span class="pl-thumb-fallback">${escapeHtml(initials || '▶')}</span>
      ${row.poster ? `<img src="${escapeHtml(row.poster)}" alt="" loading="lazy" onerror="this.remove()">` : ''}
    </div>`;
  }

  function rowMarkup(row) {
    const meta = row.kind === 'series' ? 'series' : 'movie';
    const actions = [
      `<button type="button" class="btn sm ghost" data-hist-search="${escapeHtml(row.key)}" title="search this title on the sources again">⌕ search</button>`,
      row.watch ? `<button type="button" class="btn sm ghost" data-hist-unsee="${escapeHtml(row.key)}" title="forget the plays of this title — it counts as not seen">↺ not seen</button>` : '',
      row.state === 'removed' && !row.removal?.forgotten
        ? `<button type="button" class="btn sm ghost" data-hist-forget="${escapeHtml(row.key)}" title="show this title in Search and Discover again (the history record stays)">👁 show in search</button>`
        : '',
      // A removed title whose stream still exists can go straight back into the
      // playlist — one click instead of searching for it again.
      row.state === 'removed' && row.streamId
        ? `<button type="button" class="btn sm ghost" data-hist-restore="${escapeHtml(row.key)}" title="put this title back in the playlist (its stream still exists)">↩ put back</button>`
        : '',
      row.state === 'in-playlist' ? `<button type="button" class="btn sm ghost" data-hist-playlist title="open the Playlist tab">☰ playlist</button>` : '',
    ].filter(Boolean).join('');
    return `<article class="hist-row" data-hist-row="${escapeHtml(row.key)}">
      ${thumbMarkup(row)}
      <div>
        <div class="hist-title">${escapeHtml(row.title || 'Untitled')}${row.year ? ` <span class="mut">(${row.year})</span>` : ''} <span class="mut" style="font-weight:400">${escapeHtml(meta)}</span></div>
        <div class="hist-tags">${watchMarkup(row.watch)}</div>
        <div class="hist-tags">${stateMarkup(row)}</div>
      </div>
      <div class="hist-actions">${actions}</div>
    </article>`;
  }

  function render() {
    const host = $('#hist-rows');
    if (!host) return;
    const counts = data.counts || {};
    $$('[data-hist-watcharr]').forEach((el) => el.classList.toggle('hide', !data.watcharr));
    if (view === 'watcharr' && !data.watcharr) view = 'seen';
    $$('[data-hist-count]').forEach((el) => {
      const n = counts[el.dataset.histCount];
      el.textContent = Number.isFinite(n) ? `(${n})` : '';
    });
    $$('[data-hist-view]').forEach((button) => {
      const on = button.dataset.histView === view;
      button.classList.toggle('on', on);
      button.setAttribute('aria-pressed', String(on));
    });
    const needle = filter.trim().toLowerCase();
    const rows = sortRows(rowsFor(view)).filter((row) => !needle || String(row.title || '').toLowerCase().includes(needle));
    const summary = $('#hist-summary');
    if (summary) {
      const parts = [
        `${counts.seen ?? 0} seen`,
        `${counts.played ?? 0} played but not finished`,
        `${counts.removed ?? 0} removed${counts.hidden ? ` (${counts.hidden} hidden from search)` : ''}`,
        data.watcharr ? `${counts.watcharr ?? 0} known to Watcharr` : '',
      ].filter(Boolean);
      summary.textContent = `${parts.join(' · ')} · seen = play head reached ${data.watchedPercent || 75}% of the length on the relay`;
    }
    if (!rows.length) {
      const empty = {
        seen: 'No title has been played to the end yet. Play one on the box, in VLC or in the browser preview and it appears here.',
        played: 'Nothing half-watched: every played title was either finished or never started.',
        removed: 'Nothing has been removed from the playlist yet.',
        watcharr: 'Watcharr has no titles that match anything here yet — run a sync in Settings → Watcharr.',
        all: 'No titles yet — add one in Search.',
      }[view];
      host.innerHTML = `<div class="meta">${needle ? 'No title matches the filter.' : empty}</div>`;
      return;
    }
    host.innerHTML = rows.map(rowMarkup).join('');
  }

  async function refresh({ silent = true } = {}) {
    if (loading) return loading;
    loading = (async () => {
      try {
        const next = await api('/api/playlist/viewing', { silent });
        data = { rows: next.rows || [], counts: next.counts || {}, watchedPercent: next.watchedPercent || 75 };
        render();
      } catch (error) {
        const host = $('#hist-rows');
        if (host) host.innerHTML = `<div class="meta">Could not load the history: ${escapeHtml(error.message)}</div>`;
        if (!silent) toast(error.message, 'err');
      } finally {
        loading = null;
      }
    })();
    return loading;
  }

  const rowByKey = (key) => (data.rows || []).find((row) => row.key === key) || null;

  async function onClick(event) {
    const search = event.target.closest('[data-hist-search]');
    if (search) {
      const row = rowByKey(search.dataset.histSearch);
      if (!row) return;
      await go('find');
      if ($('#q')) $('#q').value = row.title || '';
      if ($('#q-type')) $('#q-type').value = row.kind === 'series' ? 'series' : 'movie';
      if (typeof renderSourceChips === 'function') renderSourceChips();
      // The title is probably in the playlist or removed — that is why the
      // user is here — so the search is run with known titles shown.
      ui.search.includeKnown = true;
      doSearch();
      return;
    }
    const unsee = event.target.closest('[data-hist-unsee]');
    if (unsee) {
      const row = rowByKey(unsee.dataset.histUnsee);
      if (!row) return;
      unsee.disabled = true;
      try {
        const params = new URLSearchParams({ title: row.title || '', year: row.year || '', kind: row.kind || '' });
        const result = await api(`/api/playlist/plays/${encodeURIComponent(row.streamId || '-')}?${params}`, { method: 'DELETE', silent: true });
        toast(`${result.dropped || 0} play record(s) forgotten — "${row.title}" counts as not seen`, 'ok', 3000);
        await refresh();
        if (typeof VMPlaylist !== 'undefined') VMPlaylist.load?.({ silent: true }).catch(() => {});
      } catch (error) {
        unsee.disabled = false;
        toast(error.message, 'err');
      }
      return;
    }
    const restore = event.target.closest('[data-hist-restore]');
    if (restore) {
      const row = rowByKey(restore.dataset.histRestore);
      if (!row?.removal?.eventId) return;
      restore.disabled = true;
      try {
        const result = await api(`/api/playlist/removals/${encodeURIComponent(row.removal.eventId)}/restore`, { method: 'POST', silent: true });
        toast(result.restored ? `"${row.title}" is back in the playlist` : `"${row.title}" was already in the playlist`, 'ok', 3000);
        await refresh();
        if (typeof VMPlaylist !== 'undefined') VMPlaylist.load?.({ silent: true }).catch(() => {});
      } catch (error) {
        restore.disabled = false;
        toast(error.message, 'err');
      }
      return;
    }
    const forget = event.target.closest('[data-hist-forget]');
    if (forget) {
      const row = rowByKey(forget.dataset.histForget);
      if (!row?.removal?.eventId) return;
      forget.disabled = true;
      try {
        await api(`/api/playlist/removals/${encodeURIComponent(row.removal.eventId)}/forget`, { method: 'POST', silent: true });
        toast(`"${row.title}" shows up in Search and Discover again`, 'ok', 3000);
        await refresh();
      } catch (error) {
        forget.disabled = false;
        toast(error.message, 'err');
      }
      return;
    }
    if (event.target.closest('[data-hist-playlist]')) go('list');
  }

  function init() {
    $$('[data-hist-view]').forEach((button) => button.addEventListener('click', () => {
      view = button.dataset.histView;
      render();
    }));
    $('#hist-filter')?.addEventListener('input', (event) => { filter = event.target.value || ''; render(); });
    $('#btn-hist-refresh')?.addEventListener('click', () => refresh({ silent: false }).then(() => toast('History reloaded', 'ok', 2000)));
    $('#btn-hist-watcharr-sync')?.addEventListener('click', async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        const data = await api('/api/watcharr/sync', { method: 'POST', body: {}, silent: true });
        const s = data.summary || {};
        toast(`Watcharr synced: ${s.pulled} pulled, ${s.pushedFinished} finished${s.pushedEpisodes ? ` (+${s.pushedEpisodes} episodes)` : ''} + ${s.pushedPlanned} planned pushed${s.applied ? `, ${s.applied} playlist item(s) updated` : ''}`, 'ok', 8000);
        await refresh();
      } catch (error) {
        toast(`Watcharr sync failed: ${error?.data?.summary?.error || error.message}`, 'err', 10000);
      } finally { button.disabled = false; }
    });
    $('#hist-rows')?.addEventListener('click', (event) => { onClick(event).catch((error) => toast(error.message, 'err')); });
  }

  return { init, refresh, render, rowsFor, setView: (name) => { view = name; render(); } };
})();

if (typeof window !== 'undefined') window.VMHistory = VMHistory;
