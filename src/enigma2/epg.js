/** Playlist VOD metadata expressed as synthetic XMLTV events for OpenPLi. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createFtpFileTransport } from './index.js';

export const EPG_DIR = '/etc/epgimport';
export const STATUS_DIR = '/tmp';
export const HELPER_DIR = '/usr/lib/enigma2/python/Plugins/Extensions/VuMovieEpg';
export const SOURCE_NAME = 'vu-movie plot information';
/** Must match HELPER_VERSION in receiver/plugin.py (see readPlaylistEpgStatus). */
export const HELPER_VERSION = 2;
const helperFile = new URL('./receiver/plugin.py', import.meta.url);
const cleanXml = (text) => String(text ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '');
const escapeXml = (text) => cleanXml(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const timeXml = (date) => `${date.toISOString().replace(/[-:T]/g, '').slice(0, 14)} +0000`;

/** OpenPLi eEPGCache keys events by SID/TSID/ONID, not URL, type or namespace. */
export function epgIdentity(ref) {
  const parts = String(ref).replace(/^#SERVICE\s+/, '').split(':');
  // Bouquet references (1:7:…) and the 1:64 markers the "markers" series
  // layout writes are not services: they carry no SID/TSID/ONID of their
  // own. A marker would otherwise parse as "0:0:0" — the same identity for
  // every marker — and make the bouquet look changed at every import.
  if (parts.length < 10 || parts[1] === '7' || parts[1] === '64') return null;
  const values = parts.slice(3, 6);
  if (!values.every((value) => /^[0-9a-f]+$/i.test(value))) return null;
  return values.map((value) => Number.parseInt(value, 16)).join(':');
}

/**
 * Accept either one bouquet or the list of bouquets a push wrote (the movie
 * bouquet + the series bouquet): everything below keys off the union of their
 * service pairs and file names.
 */
function asBouquetList(bouquet) {
  if (Array.isArray(bouquet)) return bouquet.filter(Boolean);
  return bouquet ? [bouquet] : [];
}

/**
 * Our items whose EPG identity another bouquet on the box also uses (with
 * a different stream behind it): publishing events for them would put our
 * plot on that other service. The push drops exactly these items and
 * publishes the rest — never overwriting the other service, and never
 * letting one collision freeze the whole EPG the way refusing the entire
 * push used to (the box then kept an old bouquet/EPG pairing that its
 * helper validator rejected for weeks). The same movie deliberately
 * added to a second bouquet shares its EPG and is not a collision.
 */
export function externalEpgCollisions(items, bouquet, receiver) {
  const own = new Map(items.map((item) => [epgIdentity(item.ref), item]));
  const ours = new Set(asBouquetList(bouquet).flatMap((entry) => entry.fileNames || [entry.fileName]));
  const colliding = new Map();
  const names = receiver.list();
  for (const name of names) {
    // subbouquet.* included: foreign nested season files can collide too;
    // ours (main + subbouquet season files, via fileNames) are skipped above.
    if (!/^(?:userbouquet|subbouquet)\.[A-Za-z0-9._-]+\.(?:tv|radio)$/.test(name) || ours.has(name)) continue;
    // Best-effort: one unreadable foreign bouquet (odd name, FTP hiccup)
    // must not abort the whole EPG push before anything is written.
    let text;
    try { text = receiver.read(name, names); } catch { continue; }
    for (const line of String(text || '').split(/\r?\n/)) {
      if (!line.startsWith('#SERVICE ')) continue;
      const key = epgIdentity(line);
      const item = own.get(key);
      if (!item) continue;
      // The same movie added to another bouquet intentionally shares its EPG.
      const externalUrl = line.slice(9).split(':')[10];
      const ownUrl = item.ref.split(':')[10];
      if (externalUrl && externalUrl === ownUrl) continue;
      if (!colliding.has(key)) colliding.set(key, { ...item, externalBouquet: name });
    }
  }
  return [...colliding.values()];
}

/**
 * Use the actual generated service references, not a second approximation.
 * `onDuplicate({ ref, key, title })` is called for every service dropped
 * because an earlier service already carries its EPG identity.
 */
export function epgItems(entries, bouquet, { onDuplicate = null } = {}) {
  // The bouquets write series as show/season blocks, so their order is not
  // the playlist order: take the pairs they recorded, bouquet by bouquet.
  // Markers (1:64:…) are not services and get no EPG. Older callers hand in
  // a bouquet without `services`; for those the lines are paired with the
  // entries by index.
  const list = asBouquetList(bouquet);
  const pairs = [];
  for (const item of list) {
    if (Array.isArray(item.services)) {
      pairs.push(...item.services.map((service) => [service.ref, service.entry]));
    } else {
      const refs = item.text.split('\n').filter((line) => line.startsWith('#SERVICE ') && !line.startsWith('#SERVICE 1:64:')).map((line) => line.slice(9));
      const selected = entries.filter((entry) => entry?.url);
      if (refs.length !== selected.length) throw new Error('bouquet and EPG entries do not match');
      pairs.push(...refs.map((ref, index) => [ref, selected[index]]));
    }
  }
  if (!pairs.length) {
    const refs = list[0]?.text.split('\n').filter((line) => line.startsWith('#SERVICE ') && !line.startsWith('#SERVICE 1:64:')).map((line) => line.slice(9));
    const selected = entries.filter((entry) => entry?.url);
    if (!refs?.length) return [];
    if (refs.length !== selected.length) throw new Error('bouquet and EPG entries do not match');
    pairs.push(...refs.map((ref, index) => [ref, selected[index]]));
  }
  const ids = new Set();
  const items = [];
  for (const [ref, entry] of pairs) {
    const key = epgIdentity(ref);
    if (!key) throw new Error('invalid bouquet service reference for EPG');
    if (ids.has(key)) {
      // Two services, one EPG identity (the same URL written twice, or a
      // hash coincidence): Enigma2's EPG cache can only hold one plot per
      // identity, and publishing both would also make the receiver helper
      // refuse the import. Keep the first, report the rest — one missing
      // plot must never again freeze the EPG of the whole bouquet.
      onDuplicate?.({ ref: cleanXml(ref), key, title: entry.title || 'Untitled' });
      continue;
    }
    ids.add(key);
    // The season status line (when the entry carries one) belongs in the EPG
    // title: it is what the operator reads for a series episode.
    const title = entry.seriesStatus
      ? `${entry.title || 'Untitled'}${entry.year ? ` (${entry.year})` : ''} · ${entry.seriesStatus}`
      : `${entry.title || 'Untitled'}${entry.year ? ` (${entry.year})` : ''}`;
    const id = `vumovie-${crypto.createHash('sha256').update(ref).digest('hex').slice(0, 24)}`;
    items.push({ id, ref: cleanXml(ref), title: cleanXml(title), plot: cleanXml(entry.plot || '').trim().slice(0, 1500) || 'No plot available.' });
  }
  return items;
}

/** VOD has no schedule: identical, bounded 6-hour slots, not playback time. */
export function buildXmltv(items, now = Date.now()) {
  const day = Math.floor(now / 86400000) * 86400000;
  const start = day - 86400000;
  const end = day + 8 * 86400000;
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<tv generator-info-name="vu-movie">'];
  for (const item of items) {
    lines.push(`<channel id="${escapeXml(item.id)}"><display-name>${escapeXml(item.title)}</display-name></channel>`);
    for (let t = start; t < end; t += 6 * 3600000) {
      lines.push(`<programme channel="${escapeXml(item.id)}" start="${timeXml(new Date(t))}" stop="${timeXml(new Date(t + 6 * 3600000))}"><title>${escapeXml(item.title)}</title><desc>${escapeXml(item.plot)}</desc></programme>`);
    }
  }
  lines.push('</tv>');
  return `${lines.join('\n')}\n`;
}

export function buildChannels(items) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<channels>\n${items.map((item) => `  <channel id="${escapeXml(item.id)}">${escapeXml(item.ref)}</channel>`).join('\n')}\n</channels>\n`;
}

export function buildSource() {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<sources><sourcecat sourcecatname="vu-movie"><source type="gen_xmltv" channels="vumovie.channels.xml" nocheck="1"><description>${SOURCE_NAME}</description><url>${EPG_DIR}/vumovie.xml</url></source></sourcecat></sources>\n`;
}

function ftpFor(cfg, rootDir) {
  if (!cfg.ftpEnabled) throw new Error('EPG installation needs FTP access to /etc/epgimport and the Enigma2 plugin directory; a bouquet-only mount is not sufficient');
  return createFtpFileTransport({ ...cfg, rootDir }, { createDirs: rootDir === HELPER_DIR });
}

/**
 * Called only after a successful playlist bouquet push.
 *
 * `bouquet` may be one bouquet or the list the push wrote (the movie
 * bouquet + the series bouquet); one EPG import covers all of their
 * service references.
 */
export function pushPlaylistEpg(entries, bouquet, cfg, { transportFor = ftpFor, now = Date.now(), requestId = crypto.randomUUID() } = {}) {
  const list = asBouquetList(bouquet);
  const duplicates = [];
  let items = epgItems(entries, list, { onDuplicate: (dropped) => duplicates.push(dropped) });
  const receiver = transportFor(cfg, cfg.rootDir || '/etc/enigma2');
  const external = externalEpgCollisions(items, list, receiver);
  if (external.length) {
    const externalKeys = new Set(external.map((item) => epgIdentity(item.ref)));
    items = items.filter((item) => !externalKeys.has(epgIdentity(item.ref)));
  }
  const epg = transportFor(cfg, EPG_DIR);
  // Fail before creating a plugin when EPGImport's directory is not accessible.
  epg.list();
  const helper = transportFor(cfg, HELPER_DIR);
  const plugin = fs.readFileSync(helperFile, 'utf8');
  let previous = null;
  try { previous = helper.read('plugin.py'); } catch { /* first install */ }
  if (previous !== plugin) {
    helper.writeAtomic('__init__.py', '');
    helper.writeAtomic('plugin.py', plugin);
  }
  epg.writeAtomic('vumovie.channels.xml', buildChannels(items));
  epg.writeAtomic('vumovie.sources.xml', buildSource());
  const bouquetFiles = list.flatMap((entry) => entry.fileNames || [entry.fileName]);
  epg.writeAtomic('vumovie.json', JSON.stringify({ version: 1, requestId, bouquetFile: list[0]?.fileName || '', bouquetFiles, items }));
  epg.writeAtomic('vumovie.xml', buildXmltv(items, now));
  // Commit marker last: the helper must never import a partially published set.
  epg.writeAtomic('vumovie.request.json', JSON.stringify({ id: requestId, at: now }));
  const skipped = [];
  if (duplicates.length) skipped.push(`${duplicates.length} duplicate service(s) share an EPG identity with an earlier entry`);
  if (external.length) skipped.push(`${external.length} entr${external.length === 1 ? 'y' : 'ies'} share an EPG identity with ${[...new Set(external.map((item) => item.externalBouquet))].join(', ')}`);
  return { state: 'queued', requestId, items: items.length, helperChanged: previous !== plugin,
    skippedDuplicates: duplicates.map((dropped) => dropped.title),
    skippedExternalCollisions: external.map((item) => item.title),
    message: (previous !== plugin ? 'EPG files uploaded; restart the Enigma2 GUI once to load the helper. Import is queued.' : 'EPG files uploaded; import request queued on the receiver.')
      + (skipped.length ? ` Left out of the EPG (they keep the other service's plot untouched): ${skipped.join('; ')}.` : '') };
}

export function readPlaylistEpgStatus(cfg, requestId = '', { transportFor = ftpFor } = {}) {
  const epg = transportFor(cfg, EPG_DIR);
  const names = epg.list();
  const request = JSON.parse(epg.read('vumovie.request.json', names) || '{}');
  const statusTransport = transportFor(cfg, STATUS_DIR);
  const statusNames = statusTransport.list();
  const status = JSON.parse(statusTransport.read('vumovie-epg.status.json', statusNames) || '{}');
  if (requestId && request.id !== requestId) return { state: 'superseded', requestId, message: 'A newer EPG push replaced this request.' };
  if (!request.id) return { state: 'not_configured', message: 'No vu-movie EPG request found on the receiver.' };
  if (status.requestId !== request.id || !Number.isFinite(Number(status.heartbeat)) || Date.now() - Number(status.heartbeat) > 45000) {
    return { state: 'queued', requestId: request.id, message: 'Waiting for the receiver helper. If newly installed, restart the Enigma2 GUI; otherwise check that the receiver is running.' };
  }
  // A helper already loaded in Enigma2 keeps running the code it started
  // with: uploading a newer plugin.py does not replace it until the GUI
  // restarts. That helper rejects the newer data (the subbouquet.* season
  // files) with "Invalid vu-movie bouquet name in EPG data.", which reads
  // like corrupt data instead of the restart it is. Report the version so
  // the message says what to do.
  const running = Number(status.helperVersion);
  if (!Number.isFinite(running) || running < HELPER_VERSION) {
    return {
      ...status,
      state: 'error',
      helperStale: true,
      helperVersion: Number.isFinite(running) ? running : 0,
      message: `The receiver is running an older vu-movie EPG helper (v${Number.isFinite(running) ? running : '1'} this app expects v${HELPER_VERSION}): it cannot read the current EPG data and refuses the import. Restart the Enigma2 GUI once (the updated helper was already uploaded) and push again.${status.message ? ` Receiver said: ${status.message}` : ''}`,
    };
  }
  return status;
}
