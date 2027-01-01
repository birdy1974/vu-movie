/**
 * vu-movie — Enigma2 bouquets for the VU+ Duo2.
 *
 * What we write (both files live in /etc/enigma2 on the box):
 *
 *   userbouquet.vumovie.tv
 *     #NAME vu-movie (TV)
 *     #SERVICE 4097:0:1:1A2B:3C4D:5E6F:0:0:0:0:http%3a//192.168.1.10%3a8080/s/<token>/x.ts:Title (2024) [NL]
 *     (the three hex words are the service's EPG identity, hashed from its URL)
 *     #DESCRIPTION Title (2024) — 1080p · NL subs
 *
 *   bouquets.tv  (one line per bouquet, added only once)
 *     #SERVICE 1:7:1:0:0:0:0:0:0:0:FROM BOUQUET "userbouquet.vumovie.tv" ORDER BY bouquet
 *
 * File writes use the receiver's FTP server (OpenWebif has no portable upload
 * endpoint); OpenWebif handles servicelistreload and getservices verification.
 * Every file is staged under a temporary name and renamed in-place, and the
 * previous bouquets.tv is kept as one restore point.
 *
 * The service type at the front of every reference picks the player that opens
 * the stream on the box — 4097 is Enigma2's own servicemp3 (GStreamer), 5001
 * ServiceApp's gstplayer, 5002 ServiceApp's exteplayer3 (see
 * ENIGMA2_SERVICE_TYPES in core/config.js). It is a setting, not a constant,
 * because that player decides which container the `enigma2` output slot may
 * write: GStreamer shows a black screen on Matroska arriving through a `.ts`
 * reference, exteplayer3 demuxes it itself. The service reference numbers must
 * be unique per entry or Enigma2 will silently drop duplicates, which is why we
 * generate them from the stream token.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { log, truncate } from '../core/log.js';
import {
  getConfig, describeEnigma2ServiceType, normaliseEnigma2ServiceType, ENIGMA2_SERVICE_TYPE_VALUES,
} from '../core/config.js';
import { repo } from '../core/db.js';
import { kindOf } from '../playlist/history.js';

/** Enigma2 expects the URL percent-encoded, but with the slashes readable. */
export function encodeE2Url(url) {
  return String(url)
    .split('?')[0] // keep it simple: query strings confuse many E2 players
    .replace(/:/g, '%3a')
    .replace(/\s/g, '%20');
}

/**
 * Service reference: <type>:0:1:<sid>:<tsid>:<onid>:0:0:0:0:<url>:<name>
 *
 * The (sid, tsid, onid) triple is the service's identity everywhere in
 * Enigma2 — EPG included (see epg.js). It used to be a 16-bit hash of the
 * URL with tsid/onid pinned at 0, which failed twice over: our own
 * entries started colliding (birthday bound: ~300 items), and every
 * other bouquet on the box shares the same (sid, 0, 0) namespace, so an
 * IPTV list with sequential SIDs collided too. One collision made the
 * whole EPG push refuse to publish and the box kept whatever EPG a
 * much earlier push had imported. The triple is now three 16-bit words
 * of the URL's SHA-256: stable per URL, and collisions — ours or with
 * anyone else's bouquet — are a 48-bit coincidence. Explicit sid/tsid/
 * onid arguments still win when a caller provides them.
 */
export function serviceRef({ url, name, type = 4097, sid = null, tsid = null, onid = null }) {
  const cleanName = String(name || 'vu-movie').replace(/:/g, '-').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (sid === null || tsid === null || onid === null) {
    const digest = createHash('sha256').update(String(url)).digest('hex');
    sid ??= Number.parseInt(digest.slice(0, 4), 16);
    tsid ??= Number.parseInt(digest.slice(4, 8), 16);
    onid ??= Number.parseInt(digest.slice(8, 12), 16);
  }
  const hexWord = (value) => (Number(value) % 0x10000).toString(16).padStart(4, '0').toUpperCase();
  // Normalised, not taken verbatim: a type Enigma2 does not know produces an
  // entry that zaps to a black screen and logs nothing on this side.
  const serviceType = normaliseEnigma2ServiceType(type, 4097);
  return `#SERVICE ${serviceType}:0:1:${hexWord(sid)}:${hexWord(tsid)}:${hexWord(onid)}:0:0:0:0:${encodeE2Url(url)}:${cleanName}`;
}

/** A non-playable separator line: how a flat bouquet gets series/season headings. */
export const MARKER_REF = '1:64:0:0:0:0:0:0:0:0';

export function markerLines(label) {
  const clean = String(label || '').replace(/:/g, '-').replace(/\s+/g, ' ').trim().slice(0, 60) || '—';
  return [`#SERVICE ${MARKER_REF}::${clean}`, `#DESCRIPTION ${clean}`];
}

/** "S01E02" for the episode labels in the bouquet. */
export function episodeCode(season, episode) {
  const s = `S${String(Number(season) || 0).padStart(2, '0')}`;
  return Number(episode) > 0 ? `${s}E${String(Number(episode)).padStart(2, '0')}` : s;
}

/**
 * Whether a bouquet entry is a series episode (and so belongs to the series
 * bouquet, never to the movie bouquet's root). `kind` is authoritative when
 * present: an episode whose season/episode number could not be parsed still
 * carries `kind: 'series'` (or 'tv' / 'show' / 'episode'), and used to fall
 * through the `series || season` check into the movie bouquet.
 */
export function isSeriesEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  return Boolean(entry.series || Number(entry.season) > 0 || (entry.kind && kindOf(entry.kind) === 'series'));
}

/** How a series is laid out on the box (Settings → Enigma2 → Series layout). */
export const SERIES_LAYOUTS = ['seasons', 'markers'];
export function normaliseSeriesLayout(value, fallback = 'seasons') {
  const text = String(value || '').trim().toLowerCase();
  return SERIES_LAYOUTS.includes(text) ? text : fallback;
}

/** "Trinity S01" — the label of a season as the box shows it. */
export function seasonLabel(show, season) {
  return `${String(show || 'Series').trim()} S${String(Number(season) || 0).padStart(2, '0')}`;
}

/** Safe part of a bouquet file name (`userbouquet.<name>.<slug>.tv`). */
export function bouquetSlug(text, max = 40) {
  return String(text || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/g, '') || 'x';
}

function bouquetFileBase(name) {
  return String(name || 'vu-movie').replace(/[^A-Za-z0-9._-]/g, '') || 'vu-movie';
}

/** The `#SERVICE` line that nests another bouquet (a folder on the box). */
export function bouquetRefLine(fileName) {
  return `#SERVICE 1:7:1:0:0:0:0:0:0:0:FROM BOUQUET "${fileName}" ORDER BY bouquet`;
}

/**
 * Build the bouquet file(s).
 * @param {object} o
 * @param {string} o.name      bouquet name ("vu-movie")
 * @param {number} o.serviceType  4097 | 5001 | 5002 | 1 — picks the box's player
 * @param {object[]} o.entries [{ title, url, description, poster, subtitle, series, season, episode, audio }]
 * @param {string} o.layout    'seasons' (default) | 'markers'
 *
 * Movies are one `#SERVICE` + `#DESCRIPTION` each, in playlist order.
 *
 * A series gets the structure stalker-proxy-manager writes with its
 * `season_bouquets` layout — **`seasons`**: every show + season is a bouquet
 * of its own (`subbouquet.vu-movie.trinity-s01.tv`, `#NAME Trinity S01`)
 * listing the episodes as `Trinity S01E01`, and the main bouquet references
 * it where the show first appears in the playlist, so on the box it reads
 * `vu-movie (TV) / Trinity S01 / Trinity S01E01`. The `subbouquet.` prefix
 * is load-bearing: Enigma2's bouquet loader promotes every `userbouquet.*`
 * file not referenced in bouquets.tv to the TOP-LEVEL bouquet list
 * (`load_unlinked_userbouquets`, default on) and flushes it back into
 * bouquets.tv, so a season file named `userbouquet.…` resurfaces as a
 * top-level "<Show> S01" bouquet on every reload — no bouquets.tv scrub can
 * outrun that. `subbouquet.*` files are invisible to that scan and are
 * skipped when bouquets.tv is written, which is exactly Enigma2's own
 * nesting convention. The alternative
 * **`markers`** keeps everything in one file: a 1:64 marker with the show's
 * name, a marker `Show - Season N` per season, then the episodes.
 *
 * The result carries `serviceType` and `player` next to the text, so the
 * preview and the push log can say *which player on the box* these entries
 * open — that is the half of the story the container warning on the relay
 * needs to be readable ("Matroska + GStreamer" is a black screen, "Matroska +
 * exteplayer3" is the combination that shows a soft subtitle track). It also
 * carries `services`: every playable entry in the order it was written
 * (main file first, then the season files), which the EPG mapping needs
 * because that order is not the input order; `children` are the season
 * files; `fileNames` every file the push writes.
 */
export function buildBouquet({ name = 'vu-movie', serviceType = 4097, entries = [], layout = 'seasons' } = {}) {
  const service = describeEnigma2ServiceType(normaliseEnigma2ServiceType(serviceType, 4097));
  const seriesLayout = normaliseSeriesLayout(layout);
  const base = bouquetFileBase(name);
  const fileName = `userbouquet.${base}.tv`;
  const used = new Set();
  let count = 0;
  let markers = 0;

  /** One bouquet file being written. */
  const file = (title, fname) => ({ title, fileName: fname, lines: [`#NAME ${title}`], services: [], entries: 0, topLevel: 0 });
  const write = (target, entry, label) => {
    let ref = serviceRef({ url: entry.url, name: label, type: service.type });
    // Duplicate service references are dropped by Enigma2 → disambiguate.
    if (used.has(ref)) ref = `${ref}${count}`;
    used.add(ref);
    target.lines.push(ref, `#DESCRIPTION ${entry.description || label}`);
    target.services.push({ ref: ref.slice('#SERVICE '.length), entry });
    target.entries += 1;
    target.topLevel += 1;
    count += 1;
  };
  const marker = (target, label) => { target.lines.push(...markerLines(label)); markers += 1; };
  // The audio channels the probe found (e.g. "AC-3 5.1 (NL)") ride every
  // entry's label as a trailing bracket, after the subtitle one. A custom
  // `label` (callers that bring their own text) gets the audio appended too:
  // the channels are metadata about the entry, not part of its title.
  const audioSuffix = (entry) => entry.audio ? ` [${entry.audio}]` : '';
  const movieLabel = (entry) => `${entry.label || `${entry.title}${entry.year ? ` (${entry.year})` : ''}${entry.subtitle ? ` [${entry.subtitle}]` : ''}`}${audioSuffix(entry)}`;
  const episodeLabel = (show, season, entry) => `${entry.label || `${show} ${episodeCode(season, entry.episode)}${entry.subtitle ? ` [${entry.subtitle}]` : ''}`}${audioSuffix(entry)}`;
  // Episodes oldest first (S01E01 on top), and seasons oldest first — the
  // Map iteration order is the order the episodes were added to the playlist,
  // which is not the order the box should read them in.
  const byEpisode = (a, b) => (Number(a.episode) || 0) - (Number(b.episode) || 0);
  const bySeasonPair = ([a], [b]) => (Number(a) || 0) - (Number(b) || 0);

  // Playlist order, with every episode of a show folded into the show's first
  // position: [movie, movie, { show, seasons: Map(season → [episodes]) }, …]
  const sequence = [];
  const shows = new Map();
  for (const entry of entries) {
    if (!entry?.url) continue;
    const season = Number(entry.season) || 0;
    if (!isSeriesEntry(entry) || !season) { sequence.push(entry); continue; }
    const show = String(entry.series || entry.title || '').trim() || 'Series';
    const key = show.toLowerCase();
    if (!shows.has(key)) {
      const block = { show, seasons: new Map() };
      shows.set(key, block);
      sequence.push(block);
    }
    const block = shows.get(key);
    if (!block.seasons.has(season)) block.seasons.set(season, []);
    block.seasons.get(season).push(entry);
  }

  const main = file(`${name} (TV)`, fileName);
  const children = [];
  const slugs = new Set();
  for (const step of sequence) {
    if (!step.seasons) { write(main, step, movieLabel(step)); continue; }
    if (seriesLayout === 'markers') {
      marker(main, step.show);
      for (const [season, episodes] of [...step.seasons].sort(bySeasonPair)) {
        marker(main, `${step.show} - Season ${season}`);
        for (const entry of [...episodes].sort(byEpisode)) {
          const label = episodeLabel(step.show, season, entry);
          write(main, { ...entry, description: label }, label);
        }
      }
      continue;
    }
    // seasons: one nested bouquet per show + season.
    for (const [season, episodes] of [...step.seasons].sort(bySeasonPair)) {
      const label = seasonLabel(step.show, season);
      let slug = `${bouquetSlug(step.show)}-s${String(season).padStart(2, '0')}`;
      for (let n = 2; slugs.has(slug); n += 1) slug = `${bouquetSlug(step.show)}-s${String(season).padStart(2, '0')}-${n}`;
      slugs.add(slug);
      const child = file(label, `subbouquet.${base}.${slug}.tv`);
      child.show = step.show;
      child.season = season;
      for (const entry of [...episodes].sort(byEpisode)) {
        const text = episodeLabel(step.show, season, entry);
        write(child, { ...entry, description: text }, text);
      }
      children.push(child);
      main.lines.push(bouquetRefLine(child.fileName), `#DESCRIPTION ${label.replace(/\s+/g, ' ').trim()}`);
      main.topLevel += 1;
    }
  }

  const finish = (target) => ({
    name: target.title,
    fileName: target.fileName,
    text: `${target.lines.join('\n')}\n`,
    entries: target.entries,
    services: target.services,
    ...(target.show ? { show: target.show, season: target.season } : {}),
  });
  const mainOut = finish(main);
  const childOut = children.map(finish);
  const fullText = [mainOut, ...childOut].map((item, index) => (index ? `\n# ── ${item.fileName} ──\n${item.text}` : item.text)).join('');
  return {
    name,
    layout: seriesLayout,
    text: mainOut.text,
    fullText,
    entries: count,
    markers,
    // Lines Enigma2 lists directly under the main bouquet: movies + season folders.
    topLevel: main.topLevel,
    services: [...mainOut.services, ...childOut.flatMap((child) => child.services)],
    children: childOut,
    fileName,
    fileNames: [fileName, ...childOut.map((child) => child.fileName)],
    bouquetsLine: bouquetRefLine(fileName),
    serviceType: service.type,
    player: service.short,
  };
}

/**
 * Our season files on the receiver that this bouquet no longer has (seasons removed from the playlist).
 * Both prefixes: current season files are `subbouquet.<base>.<slug>.tv`, but
 * pushes before the rename wrote `userbouquet.<base>.<slug>.tv` — those must
 * be collected too, because Enigma2 promotes every such leftover to the
 * top-level bouquet list on reload (see buildBouquet).
 *
 * `extraBases` covers the sibling bouquet family (series ↔ movies): a push of
 * only one family must also delete the other's orphaned season files, or the
 * box re-promotes them on reload even though bouquets.tv was scrubbed.
 * `extraKeep` lists sibling season files still referenced by the sibling's
 * main bouquet (which is about to be pushed with the same playlist).
 */
export function staleChildFiles(names, bouquet, extraBases = [], extraKeep = []) {
  const bases = [bouquetFileBase(bouquet.name), ...extraBases.map(bouquetFileBase)];
  const prefixes = bases.flatMap((base) => [`subbouquet.${base}.`, `userbouquet.${base}.`]);
  // The main bouquet files of every family are never "stale children", even
  // when a push carries only one of the two families.
  const keep = new Set([
    ...(bouquet.fileNames || [bouquet.fileName]),
    ...bases.map((base) => `userbouquet.${base}.tv`),
    ...extraKeep,
  ]);
  return [...names].filter((candidate) => prefixes.some((prefix) => candidate.startsWith(prefix))
    && candidate.endsWith('.tv') && candidate !== bouquet.fileName && !keep.has(candidate));
}

/**
 * Whether a Matroska output can be played by the box at all — one sentence
 * when it cannot, `null` when it can (or when the container is not Matroska).
 *
 * The bouquet has to hand the receiver a `.ts.enigma2` service reference (the
 * service-ref encoding strips query strings, so the slot cannot be renamed to
 * `.mkv` the way the VLC and playlist slots are). What the box then does with
 * Matroska bytes on that reference depends entirely on the player the service
 * type selects:
 *
 *   5002 exteplayer3  demuxes Matroska itself — this is the supported way to
 *                     give the box a soft subtitle track;
 *   4097 / 5001       GStreamer, which shows a black screen and leaves the
 *                     movie (the relay logs "receiver left …" seconds later);
 *   1 DVB             does not play an HTTP stream at all.
 *
 * Pure on purpose: the relay, the Settings save and the playlist's template
 * picker all ask the same question and must give the same answer.
 */
export function matroskaOnBoxAdvice({ container = '', serviceType = null } = {}) {
  const written = String(container || '').trim().toLowerCase();
  if (written !== 'matroska' && written !== 'mkv') return null;
  const type = serviceType === null || serviceType === undefined || serviceType === ''
    ? getConfig().enigma2.serviceType
    : serviceType;
  const service = describeEnigma2ServiceType(normaliseEnigma2ServiceType(type, 4097));
  if (service.matroska) return null;
  return `Matroska on the Enigma2 output cannot be played by service type ${service.type} (${service.short}): the bouquet hands the box a .ts service reference and ${service.player === 'dvb' ? 'a DVB service does not play an HTTP stream' : 'GStreamer shows a black screen on Matroska bytes arriving through it'}. Either bind an MPEG-TS template to the Enigma2 / Duo2 output, or set Settings → Enigma2 → Service type to 5002 (ServiceApp exteplayer3), which demuxes Matroska itself.`;
}

/**
 * Add our bouquet to bouquets.tv exactly once (idempotent), and remove
 * this bouquet family's season-file lines from it. Season files are
 * nested INSIDE the main bouquet (FROM BOUQUET references in the main
 * file); a season line in bouquets.tv itself surfaces on the box as a
 * top-level "<Show> S01" bouquet next to ours — Enigma2 shows every
 * bouquets.tv entry at the highest level. Such lines were written there by
 * Enigma2 itself: its loader promotes every `userbouquet.*` file missing
 * from bouquets.tv (`load_unlinked_userbouquets`) and flushes the result
 * back to disk, resurrecting any line a scrub removed — which is why the
 * season files are `subbouquet.*` now (invisible to that promotion). This
 * scrub cleans up the lines that promotion already wrote on long-lived
 * boxes. Foreign bouquets — including any nested files of theirs — are
 * untouched.
 *
 * `scrubFiles` names the sibling family's main bouquet file (series when
 * pushing movies and vice versa): its season lines are scrubbed too —
 * a publish that pushes only one family (the other list momentarily
 * empty) must not leave the sibling's seasons at the top level — while
 * the sibling's own registration is left exactly as it is.
 */
export function patchBouquetsTv(existingText, bouquetFile, scrubFiles = []) {
  const line = bouquetRefLine(bouquetFile);
  const current = String(existingText || '');
  // Our own family plus any sibling families passed in (the series bouquet
  // when pushing movies and vice versa): a publish that pushes only one
  // family — the other list momentarily empty — must still not leave the
  // sibling's season lines sitting at the top level.
  const escape = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Both prefixes: season files are subbouquet.* now, but bouquets.tv on
  // long-lived boxes still carries legacy userbouquet.* season lines (written
  // there by Enigma2's unlinked-userbouquet promotion — see buildBouquet);
  // the scrub removes those, the naming prevents new ones.
  const childPatterns = [bouquetFile, ...scrubFiles].flatMap((file) => {
    const base = String(file).replace(/^(?:userbouquet|subbouquet)\./, '').replace(/\.tv$/, '');
    return [
      new RegExp(`^userbouquet\\.${escape(base)}\\.[^"]+\\.tv$`),
      new RegExp(`^subbouquet\\.${escape(base)}\\.[^"]+\\.tv$`),
    ];
  });
  const mains = new Set([bouquetFile, ...scrubFiles]);
  const seenMains = new Set();
  let hasMain = false;
  const kept = [];
  for (const existing of current.split('\n')) {
    const target = /FROM BOUQUET "([^"]+)"/.exec(existing)?.[1];
    if (target && !mains.has(target) && childPatterns.some((re) => re.test(target))) continue;
    if (target && mains.has(target)) {
      if (seenMains.has(target)) continue;
      seenMains.add(target);
      if (target === bouquetFile) hasMain = true;
    }
    kept.push(existing);
  }
  let text = kept.join('\n');
  if (!hasMain) {
    const trimmed = text.trim().length ? text.replace(/\s*$/, '') : '#NAME User - bouquets (TV)';
    text = `${trimmed}\n${line}\n`;
  }
  return { text, changed: text !== current, line };
}

/* ------------------------------------------------------------------ *
 * OpenWebif transport
 * ------------------------------------------------------------------ */

function webifBase(cfg = getConfig().enigma2) {
  return `http://${cfg.host}:${cfg.port || 80}`;
}

function authHeader(cfg = getConfig().enigma2) {
  if (!cfg.username) return {};
  const token = Buffer.from(`${cfg.username}:${cfg.password || ''}`).toString('base64');
  return { Authorization: `Basic ${token}` };
}

/** First non-empty `<tag>…</tag>` in an OpenWebif XML response. */
export function xmlTag(text, tags = []) {
  for (const tag of tags) {
    // Deliberately escape-free: XML values here never contain '<', and a
    // character class inside a template literal is a backslash-quoting trap
    // (a stray '\s' silently becomes 's', so the tag never matches).
    const match = new RegExp(`<${tag}>([^<]*)</${tag}>`, 'i').exec(String(text || ''));
    if (match && String(match[1]).trim()) return String(match[1]).trim();
  }
  return '';
}

/**
 * How long a cached status stays valid.
 *
 * `/api/health` answers the container healthcheck (every 30 s) *and* the
 * dashboard (every 15 s), and both used to forward a fresh request to the
 * receiver — a VU+ Duo2 got woken up every 15 seconds for a value that changes
 * roughly never. Callers that really need the truth (the UI's "test
 * connection", a bouquet push) pass `force: true`.
 */
export const STATUS_TTL_MS = 60_000;
let statusCache = { at: 0, value: null };
let lastReachability = null;

/** Forget a cached receiver status (after the host/credentials change). */
export function resetStatusCache() {
  statusCache = { at: 0, value: null };
  lastReachability = null;
}

/**
 * The last known receiver state, or a placeholder that says it was never
 * checked. **Never contacts the box** — this is what `/api/health` reports.
 *
 * The container healthcheck hits `/api/health` every 30 s and the dashboard
 * every 15 s; neither is a reason to wake a VU+. The receiver is checked when
 * the operator asks (Settings → Enigma2 → test connection) or when we actually
 * need it (a bouquet push), and the dashboard simply shows the outcome.
 */
export function cachedStatus() {
  const cfg = getConfig().enigma2;
  if (!cfg.host) return { configured: false, ok: false, checked: false, message: 'no receiver configured (Settings → Enigma2)' };
  if (statusCache.value) {
    return { ...statusCache.value, cached: true, checked: true, ageMs: Date.now() - statusCache.at };
  }
  return {
    configured: true, ok: null, checked: false, ageMs: null,
    message: 'not checked — press “test connection” in Settings → Enigma2',
  };
}

/**
 * Log the receiver state only when it *changes*.
 *
 * The old code logged `receiver reachable: <model>` at INFO on every poll, so
 * the log filled with identical lines every 15 s while the dashboard was open
 * and the one line worth reading (the receiver going away) drowned in them.
 */
function logReachability(result) {
  const state = result.ok
    ? `up|${result.model}|${result.version}`
    : `down|${result.status || result.message || 'unreachable'}`;
  const changed = state !== lastReachability;
  const previous = lastReachability;
  lastReachability = state;
  if (result.ok) {
    if (changed || !previous) {
      log.info('enigma2', `receiver reachable: ${result.model}`, {
        version: result.version, ...(previous ? { was: previous } : {}),
      });
    } else {
      log.debug('enigma2', `receiver still reachable (${result.model})`, { cached: true });
    }
    return;
  }
  if (changed || !previous) log.warn('enigma2', `receiver unreachable: ${result.message}`, { status: result.status || null });
  else log.debug('enigma2', 'receiver still unreachable', { cached: true, message: result.message });
}

async function requestStatus(cfg, timeoutMs) {
  if (!cfg.host) return { configured: false, ok: false, message: 'no receiver configured (Settings → Enigma2)' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(`${webifBase(cfg)}/web/about`, { headers: authHeader(cfg), signal: controller.signal });
    const text = await res.text();
    if (!res.ok) {
      return { configured: true, ok: false, status: res.status, message: `WebIF HTTP ${res.status} (check user/password)` };
    }
    // OpenWebif's /web/about answers with <e2model>, <e2enigmaversion>,
    // <e2imageversion>, <e2webifversion>; plain <model>/<version> only turn
    // up on some images. Read both, otherwise `version` is silently "".
    const model = xmlTag(text, ['model', 'e2model']) || 'unknown';
    const version = xmlTag(text, ['e2enigmaversion', 'e2imageversion', 'e2distroversion', 'e2webifversion', 'image', 'version']);
    return { configured: true, ok: true, model, version, message: `WebIF ok (${model}${version ? `, ${version}` : ''})` };
  } catch (err) {
    const message = controller.signal.aborted
      ? `connection timed out after ${Math.ceil(timeoutMs / 1000)}s`
      : String(err?.message || err);
    return { configured: true, ok: false, message };
  } finally {
    clearTimeout(timer);
  }
}

/** Test the values currently entered in Settings without persisting them. */
export async function testConnection(overrides = {}, { timeoutMs = 6000 } = {}) {
  const saved = getConfig().enigma2;
  const cfg = { ...saved, ...overrides };
  // The UI deliberately leaves a stored password blank; blank means reuse the
  // saved credential for a test. Saving settings can still clear it explicitly.
  if (!overrides.password) cfg.password = saved.password;

  const webif = await requestStatus(cfg, timeoutMs);
  let upload = {
    configured: false,
    ok: false,
    message: 'FTP file upload is disabled and no mounted receiver share was found',
  };
  if (cfg.ftpEnabled) {
    try {
      const names = createFtpFileTransport(cfg).list();
      upload = {
        configured: true,
        ok: true,
        files: names.size,
        hasBouquetsTv: names.has('bouquets.tv'),
        message: `FTP ok (${names.size} files in ${cfg.rootDir || '/etc/enigma2'})`,
      };
    } catch (err) {
      upload = { configured: true, ok: false, message: String(err?.message || err) };
    }
  } else if (cfg.rootDir && fs.existsSync(cfg.rootDir)) {
    upload = { configured: false, ok: true, via: 'mount', message: `FTP disabled; mounted directory found at ${cfg.rootDir}` };
  }

  return {
    ...webif,
    ok: webif.ok && upload.ok !== false,
    upload,
    message: `${webif.message}; ${upload.message}`,
  };
}

export async function status({ timeoutMs = 6000, maxAgeMs = STATUS_TTL_MS, force = false } = {}) {
  const cfg = getConfig().enigma2;
  if (!cfg.host) return { configured: false, ok: false, message: 'no receiver configured (Settings → Enigma2)' };
  const age = Date.now() - statusCache.at;
  if (!force && statusCache.value && age < maxAgeMs) {
    return { ...statusCache.value, cached: true, ageMs: age };
  }
  const result = await requestStatus(cfg, timeoutMs);
  // Cache the outcome either way: a receiver that is down is polled just as
  // often as one that is up, and the healthcheck must not amplify that.
  statusCache = { at: Date.now(), value: result };
  logReachability(result);
  return result;
}

async function webifGet(urlPath) {
  const res = await fetch(`${webifBase()}${urlPath}`, { headers: authHeader() });
  const text = await res.text();
  if (!res.ok) throw new Error(`WebIF ${urlPath} → HTTP ${res.status}`);
  return text;
}

/* ------------------------------------------------------------------ *
 * Receiver file transport
 *
 * OpenWebif can reload/query services, but it does not provide a portable
 * upload API for files under /etc/enigma2. In particular, /web/upload is not a
 * standard route, and POSTing multipart data to /file?action=upload produces
 * "Request did not return bytes" on OpenPLi. Use the receiver's FTP server for
 * file I/O; OpenWebif is retained for reload and verification only.
 *
 * Each FTP write is staged in the same directory and renamed into place. This
 * prevents Enigma2 from seeing a half-written bouquets.tv while it is reading
 * the service list. A one-file backup of bouquets.tv is kept before updates.
 * ------------------------------------------------------------------ */

const FTP_TIMEOUT_MS = 25_000;
const FTP_CONNECT_TIMEOUT_SECONDS = 8;
const FTP_MAX_BUFFER = 1024 * 1024;
const FTP_TEMP_PREFIX = '.spm-upload-';
const BOUQUETS_BACKUP = 'bouquets.tv.spm-backup';

function ftpHostPart(rawHost) {
  let host = String(rawHost || '').trim().replace(/^(?:https?|ftp):\/\//i, '').split('/')[0];
  if (host.startsWith('[')) host = host.slice(0, host.indexOf(']') >= 0 ? host.indexOf(']') + 1 : undefined);
  else if ((host.match(/:/g) || []).length > 1) host = `[${host}]`;
  else host = host.replace(/:\d+$/, '');
  if (!host) throw new Error('no Enigma2 FTP host configured');
  return host;
}

function remoteDirectorySegments(rootDir) {
  const segments = String(rootDir || '/etc/enigma2').replace(/\\/g, '/').split('/').filter(Boolean);
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw new Error(`unsafe Enigma2 root directory: ${rootDir}`);
  }
  return segments;
}

function safeRemoteFileName(name) {
  const fileName = String(name || '');
  if (!/^[A-Za-z0-9._-]+$/.test(fileName) || fileName === '.' || fileName === '..') {
    throw new Error(`unsafe Enigma2 file name: ${fileName}`);
  }
  return fileName;
}

function ftpUrl(cfg, fileName = null) {
  const port = Number(cfg.ftpPort || 21);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid Enigma2 FTP port: ${cfg.ftpPort}`);
  const parts = remoteDirectorySegments(cfg.rootDir);
  if (fileName !== null) parts.push(safeRemoteFileName(fileName));
  const host = ftpHostPart(cfg.host);
  const suffix = parts.map((part) => encodeURIComponent(part)).join('/');
  return `ftp://${host}:${port}/${suffix}${fileName === null ? '/' : ''}`;
}

function ftpCommandPath(cfg, fileName) {
  return `/${[...remoteDirectorySegments(cfg.rootDir), safeRemoteFileName(fileName)].join('/')}`;
}

function outputText(value) {
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return String(value ?? '');
}

/**
 * A small FTP adapter implemented with the system curl already shipped in the
 * runtime image. `runCommand` is injectable so tests can assert the FTP command
 * sequence without needing a receiver or a real FTP daemon.
 */
export function createFtpFileTransport(cfg = getConfig().enigma2, { runCommand = null, createDirs = false } = {}) {
  const username = cfg.username || 'root';
  const password = cfg.password || '';
  const baseArgs = [
    '--silent', '--show-error', '--fail', '--ftp-pasv',
    '--connect-timeout', String(FTP_CONNECT_TIMEOUT_SECONDS),
    '--max-time', String(Math.ceil(FTP_TIMEOUT_MS / 1000)),
    '--user', `${username}:${password}`,
  ];
  const run = runCommand || ((args, options) => spawnSync('curl', args, options));

  function invoke(label, args) {
    let result;
    try {
      result = run(args, { timeout: FTP_TIMEOUT_MS + 5000, maxBuffer: FTP_MAX_BUFFER });
    } catch (err) {
      throw new Error(`FTP ${label} failed: ${String(err?.message || err)}`);
    }
    if (result?.error || result?.status !== 0) {
      let detail = outputText(result?.stderr).trim() || result?.error?.message || `curl exited ${result?.status ?? 'without a status'}`;
      if (password) detail = detail.split(password).join('[redacted]');
      throw new Error(`FTP ${label} failed: ${truncate(detail, 220)}`);
    }
    return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(outputText(result.stdout), 'utf8');
  }

  function quote(commands, label) {
    const args = [...baseArgs];
    for (const command of commands) args.push('--quote', command);
    // Use absolute command paths below instead of relying on curl's ordering
    // of --quote commands versus the URL's own CWD/transfer commands.
    args.push(ftpUrl(cfg));
    return invoke(label, args);
  }

  function list() {
    const bytes = invoke(`listing ${cfg.rootDir || '/etc/enigma2'}`, [...baseArgs, '--list-only', ftpUrl(cfg)]);
    const names = outputText(bytes).split(/\r?\n/).map((name) => name.trim()).filter(Boolean);
    return new Set(names.map((name) => name.replace(/\/+$/, '').split('/').at(-1)));
  }

  function read(name, knownNames = null) {
    const fileName = safeRemoteFileName(name);
    const existing = knownNames ? new Set(knownNames) : list();
    if (!existing.has(fileName)) return null;
    return outputText(invoke(`reading ${fileName}`, [...baseArgs, ftpUrl(cfg, fileName)]));
  }

  function writeAtomic(name, content) {
    const fileName = safeRemoteFileName(name);
    const temporary = `${FTP_TEMP_PREFIX}${fileName}-${randomUUID()}`;
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vu-movie-ftp-'));
    const localFile = path.join(tempDir, 'payload');
    try {
      fs.writeFileSync(localFile, Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8'), { mode: 0o600 });
      invoke(`uploading ${fileName}`, [...baseArgs, ...(createDirs ? ['--ftp-create-dirs'] : []), '--upload-file', localFile, ftpUrl(cfg, temporary)]);
      const temporaryPath = ftpCommandPath(cfg, temporary);
      const targetPath = ftpCommandPath(cfg, fileName);
      try {
        quote([`RNFR ${temporaryPath}`, `RNTO ${targetPath}`], `renaming ${fileName}`);
      } catch (renameError) {
        // Some FTP servers refuse RNTO over an existing file. Match the
        // receiver-safe fallback used by stalker-proxy-manager: remove the old
        // target only after the complete new file is staged, then rename.
        try {
          quote([`DELE ${targetPath}`], `replacing ${fileName}`);
          quote([`RNFR ${temporaryPath}`, `RNTO ${targetPath}`], `renaming ${fileName}`);
        } catch (replaceError) {
          try { quote([`DELE ${temporaryPath}`], `cleaning temporary ${fileName}`); } catch { /* best effort */ }
          throw new Error(`${renameError.message}; FTP replacement failed: ${replaceError.message}`);
        }
      }
    } catch (err) {
      // A failed STOR or rename should not leave a partial/temporary bouquet on
      // the receiver. The final file remains untouched unless the server only
      // supports delete-then-rename (the fallback above).
      try { quote([`DELE ${ftpCommandPath(cfg, temporary)}`], `cleaning temporary ${fileName}`); } catch { /* best effort */ }
      throw err;
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  function remove(name) {
    const fileName = safeRemoteFileName(name);
    quote([`DELE ${ftpCommandPath(cfg, fileName)}`], `deleting ${fileName}`);
  }

  return { via: 'ftp', list, read, writeAtomic, remove };
}

function createMountedFileTransport(rootDir) {
  const directory = path.resolve(rootDir);
  return {
    via: 'mount',
    list() { return new Set(fs.readdirSync(directory)); },
    read(name, knownNames = null) {
      const fileName = safeRemoteFileName(name);
      const existing = knownNames ? new Set(knownNames) : this.list();
      return existing.has(fileName) ? fs.readFileSync(path.join(directory, fileName), 'utf8') : null;
    },
    writeAtomic(name, content) {
      const fileName = safeRemoteFileName(name);
      const temporary = path.join(directory, `.${fileName}.${randomUUID()}.tmp`);
      try {
        fs.writeFileSync(temporary, content, { mode: 0o644 });
        fs.renameSync(temporary, path.join(directory, fileName));
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    },
    remove(name) {
      fs.rmSync(path.join(directory, safeRemoteFileName(name)), { force: true });
    },
  };
}

/** Select FTP (the normal Enigma2 file transport) or an explicitly mounted share. */
function openReceiverFileTransport(cfg, injected = null) {
  if (injected) return { transport: injected, names: injected.list() };
  let ftpError = null;
  if (cfg.ftpEnabled) {
    const ftp = createFtpFileTransport(cfg);
    try { return { transport: ftp, names: ftp.list() }; }
    catch (err) { ftpError = err; }
  }
  if (cfg.rootDir && fs.existsSync(cfg.rootDir)) {
    const mount = createMountedFileTransport(cfg.rootDir);
    try { return { transport: mount, names: mount.list() }; }
    catch (err) {
      if (!ftpError) ftpError = err;
    }
  }
  if (ftpError) throw ftpError;
  throw new Error('FTP uploads are disabled and no mounted /etc/enigma2 share is available. Enable FTP in Settings → Enigma2; OpenWebif can reload bouquets but cannot upload these files.');
}


/**
 * Push a bouquet for the given entries.
 * @param {object[]} entries [{ title, url, year, description, subtitle, season, series }]
 */
export async function pushBouquet(entries, { name = null, dryRun = false } = {}, { fileTransport = null } = {}) {
  const cfg = getConfig().enigma2;
  const bouquetName = name || cfg.bouquetName;
  const bouquet = buildBouquet({ name: bouquetName, serviceType: cfg.serviceType, entries, layout: cfg.seriesLayout });
  // The service type is the player the box will use, so it belongs in the line
  // that says a bouquet went out: a zap to a black screen is answered by
  // reading which player these entries were written for.
  log.info('enigma2', `preparing bouquet "${bouquetName}"`, {
    entries: bouquet.entries, file: bouquet.fileName, seasons: bouquet.children.length, layout: bouquet.layout, dryRun,
    serviceType: bouquet.serviceType, player: bouquet.player,
  });
  if (Number(cfg.serviceType) !== bouquet.serviceType) {
    log.warn('enigma2', `service type ${cfg.serviceType} is not one Enigma2 plays — the bouquet was written with ${bouquet.serviceType} (${bouquet.player})`,
      { configured: cfg.serviceType, used: bouquet.serviceType, known: ENIGMA2_SERVICE_TYPE_VALUES.join(', ') });
  }

  if (bouquet.entries === 0) {
    return { ok: false, error: 'nothing to push — no streams selected', bouquet };
  }
  if (dryRun) {
    return { ok: true, dryRun: true, bouquet, bouquetsLine: bouquet.bouquetsLine };
  }

  // OpenWebif is not a file-upload service. FTP (or an explicitly mounted
  // share) must be reachable before we touch anything on the receiver. In
  // particular, never treat an unreadable bouquets.tv as empty: that could
  // silently replace a user's satellite/favourites bouquet index.
  let transport = null;
  let transportName = null;
  let bouquetUploaded = false;
  try {
    const opened = openReceiverFileTransport(cfg, fileTransport);
    transport = opened.transport;
    transportName = transport.via || 'receiver-file-transport';
    const reachable = await status({ force: true });
    if (!reachable.ok) {
      // OpenWebif is only needed for reload/verification. Do not discard a
      // successful FTP path just because an image has WebIF disabled/misrouted.
      log.warn('enigma2', 'OpenWebif is unreachable; FTP upload will continue, but automatic reload may fail', { error: reachable.message });
    }
    const bouquetsTv = transport.read('bouquets.tv', opened.names);

    if (bouquetsTv !== null) {
      transport.writeAtomic(BOUQUETS_BACKUP, bouquetsTv);
      log.info('enigma2', 'saved bouquets.tv restore point', { via: transportName, backup: BOUQUETS_BACKUP });
    } else {
      log.warn('enigma2', 'receiver has no bouquets.tv; creating it without a backup');
    }

    // Season bouquets first (the main file references them), then the main
    // file: the index never points to a bouquet file that has not been fully
    // staged, and the main file never to a season file that is not there yet.
    for (const child of bouquet.children) {
      transport.writeAtomic(child.fileName, child.text);
      log.info('enigma2', `uploaded ${child.fileName}`, { via: transportName, episodes: child.entries });
    }
    transport.writeAtomic(bouquet.fileName, bouquet.text);
    bouquetUploaded = true;
    log.info('enigma2', `uploaded ${bouquet.fileName}`, { via: transportName, bytes: Buffer.byteLength(bouquet.text), seasons: bouquet.children.length });
    // Both bouquet families (movies ↔ series): a publish that pushes only one
    // family must still remove the other's stale season files AND scrub its
    // top-level season lines, or Enigma2 re-promotes them on reload.
    const familyFiles = [
      `userbouquet.${bouquetFileBase(cfg.bouquetName)}.tv`,
      `userbouquet.${bouquetFileBase(cfg.seriesBouquetName)}.tv`,
    ].filter((file) => file !== bouquet.fileName);
    const familyBases = familyFiles.map((file) => file.replace(/^(?:userbouquet|subbouquet)\./, '').replace(/\.tv$/, ''));
    // The sibling's current season files are still live (its main bouquet
    // references them), so never delete those while pushing the other family.
    const siblingSeasons = [];
    for (const sibling of familyFiles) {
      const text = transport.read(sibling, opened.names);
      if (text) for (const [, ref] of text.matchAll(/FROM BOUQUET "([^"]+)"/g)) siblingSeasons.push(ref);
    }

    // Season files of an earlier push that this list no longer has.
    for (const stale of staleChildFiles(opened.names, bouquet, familyBases, siblingSeasons)) {
      if (typeof transport.remove !== 'function') { log.warn('enigma2', `${stale} is no longer used but this transport cannot delete it`); continue; }
      try { transport.remove(stale); log.info('enigma2', `removed ${stale} (season no longer in the playlist)`, { via: transportName }); }
      catch (err) { log.warn('enigma2', `could not remove ${stale}`, { error: String(err?.message || err) }); }
    }

    const scrubFiles = [...new Set(familyFiles)];
    const patched = patchBouquetsTv(bouquetsTv || '', bouquet.fileName, scrubFiles);
    if (patched.changed) {
      transport.writeAtomic('bouquets.tv', patched.text);
      log.info('enigma2', 'bouquets.tv patched with our entry; existing bouquets preserved', { via: transportName });
    } else {
      log.info('enigma2', 'bouquets.tv already references our bouquet — left unchanged');
    }
  } catch (err) {
    const detail = String(err?.message || err);
    const message = bouquetUploaded
      ? `bouquet uploaded but bouquets.tv could not be updated: ${detail}`
      : `upload failed: ${detail}`;
    log.error('enigma2', message, { via: transportName });
    return { ok: false, error: message, bouquet, ...(transportName ? { transport: transportName } : {}), partial: bouquetUploaded };
  }

  // OpenWebif is control-plane only. Mode 2 reloads bouquets without needlessly
  // re-reading lamedb; endpoint aliases vary between images, so try both.
  let reloadOk = false;
  for (const endpoint of ['/api/servicelistreload?mode=2', '/web/servicelistreload?mode=2']) {
    try {
      await webifGet(endpoint);
      reloadOk = true;
      log.info('enigma2', `service list reloaded via ${endpoint}`);
      break;
    } catch (err) {
      log.warn('enigma2', `servicelistreload failed via ${endpoint}`, { error: String(err?.message || err) });
    }
  }

  let verified = null;
  try {
    const services = await webifGet(`/web/getservices?sRef=${encodeURIComponent(bouquetsLineRef(bouquet.fileName))}`);
    const count = (services.match(/<e2service>/g) || []).length;
    verified = count;
    const expected = bouquet.topLevel ?? bouquet.entries;
    if (count < expected) {
      log.warn('enigma2', `receiver reports ${count} of ${expected} entries — duplicate service refs or a reload in progress`);
    } else {
      log.info('enigma2', `verified ${count} entries on the receiver`, bouquet.children.length ? { seasonFolders: bouquet.children.length, episodes: bouquet.entries - (expected - bouquet.children.length) } : {});
    }
  } catch (err) {
    log.warn('enigma2', 'could not verify the bouquet with getservices', { error: String(err?.message || err) });
  }

  await repo.saveBouquet({ name: bouquetName, entries: bouquet.entries, pushed_at: new Date().toISOString(), payload: { via: transportName, verified } });

  return {
    ok: true,
    entries: bouquet.entries,
    verified,
    transport: transportName,
    reloadOk,
    bouquet,
  };
}

function bouquetsLineRef(fileName) {
  return `1:7:1:0:0:0:0:0:0:0:FROM BOUQUET "${fileName}" ORDER BY bouquet`;
}

/** Build a bouquet preview without touching the box (used by the UI). */
export function previewBouquet(entries, { name = null } = {}) {
  const cfg = getConfig().enigma2;
  const bouquet = buildBouquet({ name: name || cfg.bouquetName, serviceType: cfg.serviceType, entries, layout: cfg.seriesLayout });
  const service = describeEnigma2ServiceType(bouquet.serviceType);
  return {
    ...bouquet,
    bouquetsLine: bouquet.bouquetsLine,
    rootDir: cfg.rootDir,
    // Shown next to the preview text: which player opens these entries, and
    // what that player can demux (the reason 5002 exists as an option).
    serviceNote: service.note,
  };
}

/**
 * Preview of both bouquets the playlist publishes: movies in the movie
 * bouquet, series episodes in the series bouquet (the split the push uses).
 */
export function previewBouquets(entries, { movieName = null, seriesName = null } = {}) {
  const cfg = getConfig().enigma2;
  const movie = previewBouquet(
    entries.filter((entry) => !isSeriesEntry(entry)),
    { name: movieName || cfg.bouquetName },
  );
  const series = previewBouquet(
    entries.filter(isSeriesEntry),
    { name: seriesName || cfg.seriesBouquetName },
  );
  return { movie, series };
}

export default {
  buildBouquet, patchBouquetsTv, pushBouquet, previewBouquet, previewBouquets, isSeriesEntry,
  status, encodeE2Url, serviceRef, matroskaOnBoxAdvice,
};
