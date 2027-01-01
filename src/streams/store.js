/**
 * vu-movie — stream registry.
 *
 * A "stream" is a scraped title that has been resolved to a concrete upstream
 * source and a transcoding profile. It gets a short id plus an unguessable token;
 * every URL handed to VLC or the VU+ Duo2 contains the token, never the upstream
 * URL (which expires within minutes and often needs Referer/Cookie headers).
 */

import crypto from 'node:crypto';
import { log } from '../core/log.js';
import { getConfig } from '../core/config.js';
import { repo, storeDegraded } from '../core/db.js';
import {
  normaliseProfile, streamKind, formatResolution, audioTrackFromRendition, allHlsAudioRenditions,
} from '../core/media.js';

const shortId = () => crypto.randomBytes(5).toString('hex');
const token = () => crypto.randomBytes(12).toString('base64url');

/**
 * How long a preview (ephemeral) stream survives without being watched.
 * Ephemeral streams back the ▶ preview button on search results: they are
 * deleted when the preview modal closes, and this TTL is the backstop for
 * previews abandoned by closing the browser (see sweepEphemeralStreams).
 */
export const EPHEMERAL_TTL_MINUTES = 60;

/**
 * The candidate that re-creates `stream` unchanged: its whole stored
 * upstream (url, headers, probe, variants, HLS master/rendition fields), so
 * a re-save — subtitle attach, profile or template change — cannot quietly
 * drop the master reference (and with it the separate audio renditions) the
 * way a hand-picked `{url, headers, probe}` candidate did.
 */
export function candidateFromStream(stream) {
  const upstream = stream?.upstream || {};
  return {
    ...upstream,
    url: upstream.url,
    headers: upstream.headers || {},
    probe: upstream.probe || null,
    sourceId: stream?.source_id || null,
  };
}

/** Create (and persist) a stream record from a resolved candidate. */
export async function createStream({
  id: existingId = null, token: existingToken = null,
  created_at: existingCreatedAt = null, expires_at: existingExpiresAt,
  playlist_name: existingPlaylistName = null, subtitle_id: existingSubtitleId = null,
  payload: existingPayload = null, source_id: existingSourceId = null,
  title, year = null, kind = 'movie', poster = null, posterReferer = '', description = null, sourceId = null,
  candidate, profile = {}, subtitleId = null, season = null, episode = null, ephemeral = false,
}) {
  const cfg = getConfig();
  const now = new Date();
  const expires = existingExpiresAt !== undefined
    ? existingExpiresAt
    : ephemeral
      ? new Date(now.getTime() + EPHEMERAL_TTL_MINUTES * 60000)
      : cfg.app.tokenTtlMinutes > 0 ? new Date(now.getTime() + cfg.app.tokenTtlMinutes * 60000) : null;

  let profileInput = { ...(profile || {}) };
  if (!existingId && !Object.hasOwn(profileInput, 'ffmpegTemplate') && !Object.hasOwn(profileInput, 'ffmpegTemplateId')) {
    // Apply the per-output default template map. The `vlcTs` slot is what the
    // Stream tab used to set automatically (the legacy single default). When
    // nothing is configured we leave the profile empty so the guided builder
    // applies on first render.
    const defaults = cfg.transcode.ffmpegDefaults && typeof cfg.transcode.ffmpegDefaults === 'object'
      ? cfg.transcode.ffmpegDefaults : {};
    const desiredTemplateId = defaults.vlcTs || cfg.transcode.defaultFfmpegTemplateId || '';
    // A disabled template is never picked automatically (it stays in the
    // library so the operator can switch it back on from the editor).
    const defaultTemplate = (cfg.transcode.ffmpegTemplates || []).find((item) =>
      item?.enabled !== false && item?.id === desiredTemplateId
      && typeof item.command === 'string' && item.command.trim());
    if (defaultTemplate) {
      profileInput = {
        ...profileInput,
        container: defaultTemplate.container || profileInput.container,
        ffmpegTemplate: defaultTemplate.command,
        ffmpegTemplateId: defaultTemplate.id,
        ffmpegTemplateName: defaultTemplate.name || '',
      };
    }
  }
  const normalised = normaliseProfile(profileInput, candidate?.probe || null);
  // An HLS master whose sound lives in separate renditions must stay the
  // upstream: the chosen variant's own media playlist carries picture only
  // and would play silently in VLC, the preview and on the box. The variant
  // is kept as the *chosen rendition* (the upstream proxy filters the master
  // to it at playback), never as the URL. A muxed variant (no renditions)
  // keeps its exact URL, as before.
  const candidateRenditions = candidate?.audioRenditions || candidate?.audios || null;
  const separateAudio = Array.isArray(candidateRenditions) && candidateRenditions.length > 0;
  const masterUrl = candidate?.masterUrl || null;
  const variantUrl = candidate?.variantUrl || (separateAudio && masterUrl ? candidate?.url || null : null);
  const upstreamUrl = masterUrl && separateAudio ? masterUrl : candidate?.url;
  const audioRenditions = separateAudio
    ? candidateRenditions
    : (Array.isArray(candidate?.variants) ? allHlsAudioRenditions(candidate.variants) : []);
  // The ephemeral flag lives in payload.meta so previews need no schema
  // migration; a re-save that carries an existing payload keeps the flag.
  let payload = existingPayload || {
    sourceId: candidate?.sourceId || null,
    meta: {
      ...(candidate?.meta || {}),
      ...(posterReferer ? { posterReferer } : {}),
    },
  };
  if (ephemeral) payload = { ...(payload || {}), meta: { ...(payload?.meta || {}), ephemeral: true } };
  const record = {
    id: existingId || shortId(),
    token: existingToken || token(),
    title: title || candidate?.meta?.title || 'Untitled',
    year,
    kind,
    poster,
    description,
    source_id: candidate?.sourceId || sourceId || existingSourceId || null,
    upstream: {
      url: upstreamUrl,
      // HLS master + chosen rendition: `url` is the master when the sound is
      // in separate renditions (see above); `variantUrl` is the rendition
      // the operator picked. Null for files, DASH and muxed HLS variants.
      masterUrl: masterUrl && separateAudio ? masterUrl : (candidate?.masterUrl || null),
      variantUrl: separateAudio ? variantUrl : (candidate?.variantUrl || null),
      audioRenditions: audioRenditions.length ? audioRenditions : null,
      kind: candidate?.kind || null,
      headers: candidate?.headers || {},
      quality: candidate?.quality || null,
      // Both dimensions beside the vertical "1080p" shorthand, so every
      // surface (UI, .m3u, bouquet, web player) can show "1920×1080"
      // without re-probing. Older records only have them inside `probe`;
      // resolutionFor() below digs there as a fallback.
      width: Number(candidate?.width) || Number(candidate?.probe?.video?.width) || null,
      height: Number(candidate?.height) || Number(candidate?.probe?.video?.height) || null,
      resolution: formatResolution(candidate),
      label: candidate?.label || null,
      probe: candidate?.probe || null,
      variants: candidate?.variants || null,
      season,
      episode,
      via: candidate?.via || null,
    },
    profile: normalised,
    subtitle_id: subtitleId ?? existingSubtitleId ?? null,
    playlist_name: existingPlaylistName || `${title || 'vu-movie'}${year ? ` (${year})` : ''}`,
    created_at: existingCreatedAt || now.toISOString(),
    expires_at: expires ? (expires instanceof Date ? expires.toISOString() : expires) : null,
    payload,
    updated_at: now.toISOString(),
  };

  const saved = await repo.saveStream(record);
  log.info('streams', `created stream ${record.id}`, {
    title: record.title, quality: record.upstream.quality, mode: normalised.transcode ? 'transcode' : 'copy',
    reasons: normalised.reasons?.join('; '),
  });
  return saved;
}

/**
 * The "1920×1080" display resolution of a saved stream (falling back to the
 * vertical "1080p" shorthand, then null), from whichever place recorded the
 * dimensions: the upstream fields written at creation, or the stored probe
 * for records that predate them.
 */
export function resolutionFor(stream) {
  const upstream = stream?.upstream || {};
  return formatResolution({
    width: upstream.width, height: upstream.height,
    resolution: upstream.resolution, quality: upstream.quality,
    probe: upstream.probe,
  });
}

/** ffprobe codec names → the short uppercase labels operators recognise. */
const AUDIO_CODEC_NAMES = {
  aac: 'AAC', ac3: 'AC-3', eac3: 'E-AC-3', mp3: 'MP3', mp2: 'MP2',
  opus: 'Opus', flac: 'FLAC', vorbis: 'Vorbis', alac: 'ALAC',
  dts: 'DTS', dca: 'DTS', truehd: 'TrueHD',
};

/** The ffprobe codec → its display name ('' when the codec is not mapped). */
function audioCodecName(codec) {
  const name = String(codec || '').trim().toLowerCase();
  if (!name) return '';
  if (name.startsWith('pcm_')) return 'PCM';
  return AUDIO_CODEC_NAMES[name] || '';
}

/** Channel count (or the ffprobe channel layout) → the label a player shows. */
function audioChannelName(track) {
  const count = Number(track?.channels);
  if (count === 6) return '5.1';
  if (count === 8) return '7.1';
  if (count === 2) return 'Stereo';
  if (count === 1) return 'Mono';
  const layout = String(track?.channelLayout || '').trim();
  if (layout) return layout.charAt(0).toUpperCase() + layout.slice(1);
  return count > 0 ? `${count}ch` : '';
}

/** The audio tag ("nl", "eng", "nl-nl") → a short uppercase tag. */
function audioLanguageName(language) {
  const tag = String(language || '').split('-')[0].trim().toUpperCase();
  if (!tag || tag === 'UND') return '';
  return tag.slice(0, 3);
}

/**
 * The audio tracks of a stream as probe-shaped rows, from the best source
 * the record has: the stored probe first, then the master's separate audio
 * renditions (their declared CODECS/CHANNELS/LANGUAGE when nobody probed
 * them). This is the fallback that keeps a separate-audio HLS title labelled
 * — and the web preview deciding on real sound — even when its probe was
 * taken from the video variant alone (streams saved before the prober
 * merged renditions, or a rendition probe that timed out).
 */
export function audioTracksFor(stream) {
  const audio = stream?.upstream?.probe?.audio;
  const probed = (Array.isArray(audio) ? audio : audio ? [audio] : [])
    .filter((track) => track && typeof track === 'object');
  if (probed.length) return probed;
  const renditions = stream?.upstream?.audioRenditions?.length
    ? stream.upstream.audioRenditions
    : allHlsAudioRenditions(stream?.upstream?.variants || []);
  if (!renditions.length) return [];
  const codecsHint = stream?.upstream?.variants?.[0]?.codecs || '';
  return renditions.map((rendition) => audioTrackFromRendition(rendition, codecsHint)).filter(Boolean);
}

/**
 * The audio of a stream as one human-readable label, e.g. "AC-3 5.1 (NL)",
 * "5.1" or "AAC Stereo (EN) + AC-3 5.1". Empty when neither the probe nor
 * the master's renditions know any audio (or only tracks whose fields are
 * all unmappable).
 *
 * The relay plays the first audio track, but the playlist and the bouquet list
 * every track the probe found, so the operator sees what a title actually
 * carries — a film with a second audio track says so on the box.
 */
export function audioLabelFor(stream) {
  const tracks = audioTracksFor(stream);
  const labels = [];
  for (const track of tracks) {
    if (!track || typeof track !== 'object') continue;
    const parts = [];
    const codec = audioCodecName(track.codec);
    if (codec) parts.push(codec);
    const channels = audioChannelName(track);
    if (channels) parts.push(channels);
    const language = audioLanguageName(track.language);
    if (language) parts.push(`(${language})`);
    if (parts.length) labels.push(parts.join(' '));
  }
  return [...new Set(labels)].join(' + ');
}

/**
 * The expiry that applies to a stream's token, or null when it never expires.
 * A token lifetime of 0 (the default, "never expires") ignores the date stored
 * at creation, so streams created under an older 3-day setting stop expiring
 * too. Ephemeral previews keep their own short TTL either way.
 */
export function tokenExpiresAt(rec) {
  if (!rec?.expires_at) return null;
  if (rec.payload?.meta?.ephemeral === true) return rec.expires_at;
  return getConfig().app.tokenTtlMinutes > 0 ? rec.expires_at : null;
}

export async function getStream(idOrToken) {
  const rec = await repo.getStream(idOrToken);
  if (!rec) return null;
  const expiry = tokenExpiresAt(rec);
  if (expiry && new Date(expiry).getTime() < Date.now()) {
    log.warn('streams', `stream ${rec.id} has expired (token TTL) — still serving, re-resolve for a fresh upstream URL`);
    rec.expired = true;
  }
  return rec;
}

/** Remember the movie's length on the stream (learned by the relay, see
 *  relay.learnMovieDuration). Stored beside the upstream, not inside its probe,
 *  because profile building treats a present probe as a full media analysis. */
export async function setUpstreamDuration(streamId, durationSec) {
  const rec = await repo.getStream(streamId);
  if (!rec || !(Number(durationSec) > 0)) return null;
  return repo.saveStream({
    ...rec,
    upstream: { ...(rec.upstream || {}), durationSec: Math.round(Number(durationSec) * 100) / 100 },
  });
}

/** One page of the raw stream rows, for callers that page through everything. */
const LIST_PAGE = 500;

/**
 * Every saved (non-preview) stream, newest first — the whole library, not a
 * slice of it.
 *
 * It used to be `repo.listStreams(200)` flattened to one list, and that cap
 * was the reason a long-running box lost playlist entries: `playlist.sync()`
 * treats a stream missing from this list as deleted. With more than 200 rows
 * in the stream table (preview streams included: every one of them used to
 * consume a slot) the 200 oldest — the movies, added first — vanished from
 * the playlist as "the stream no longer exists", were written into
 * `removedStreamIds` and the removal history, and were then hidden from
 * Search as already-removed. Series survived longer only because episodes are
 * created later and so sat inside the window.
 *
 * Preview streams are playable via getStream()/the relay but never listed:
 * the playlist, the .m3u outputs and the Enigma2 bouquet only ever see
 * deliberate additions.
 *
 * @param {{limit?: number}} [opts] stop after this many listed streams (the
 *   API panels ask for a slice; the playlist asks for all of them)
 */
export async function listStreams({ limit = 0 } = {}) {
  const rows = [];
  for (let offset = 0; ; offset += LIST_PAGE) {
    const page = await repo.listStreams(LIST_PAGE, offset);
    if (!Array.isArray(page) || !page.length) break;
    rows.push(...page);
    if (page.length < LIST_PAGE) break;
    if (limit > 0 && rows.filter((r) => r?.payload?.meta?.ephemeral !== true).length >= limit) break;
  }
  const listed = rows.filter((r) => r?.payload?.meta?.ephemeral !== true);
  return (limit > 0 ? listed.slice(0, limit) : listed).map((r) => ({
    id: r.id,
    token: r.token,
    title: r.title,
    year: r.year,
    kind: r.kind,
    poster: r.poster,
    posterReferer: r.payload?.meta?.posterReferer || '',
    description: r.description,
    sourceId: r.source_id,
    quality: r.upstream?.quality || null,
    width: Number(r.upstream?.width) || Number(r.upstream?.probe?.video?.width) || null,
    height: Number(r.upstream?.height) || Number(r.upstream?.probe?.video?.height) || null,
    resolution: resolutionFor(r),
    createdAt: r.created_at,
    expiresAt: tokenExpiresAt(r),
    subtitleId: r.subtitle_id,
    season: r.upstream?.season || null,
    episode: r.upstream?.episode || null,
    // The audio label (probe first, rendition metadata as fallback), so
    // every listing surface can show the sound a title carries.
    audio: audioLabelFor(r) || null,
    transcode: r.profile?.transcode ?? null,
    container: r.profile?.container || getConfig().transcode.container,
  }));
}

/**
 * Do these ids still exist? Answers a Map of `id → true|false`, where `false`
 * means the store positively has no record of it and `true` that it answered
 * with one. An id whose lookup FAILED is left out of the map entirely.
 *
 * `listStreams()` is a query; a database that is down, or an id that simply
 * fell outside a page, is not evidence that the stream was deleted. Callers
 * that remove data (playlist.sync) therefore drop only what this says is
 * positively absent — a transient failure removes nothing.
 */
export async function existingStreamIds(ids = []) {
  const answers = new Map();
  // A store that cannot see the library answers nothing at all — an empty
  // in-memory map is not evidence that the records are gone.
  if (storeDegraded()) {
    log.warn('streams', 'the stream store is degraded (database unreachable) — refusing to say any stream is gone', { ids: ids.length });
    return answers;
  }
  for (const id of ids) {
    const key = String(id || '');
    if (!key) continue;
    try {
      const rec = await repo.getStream(key);
      answers.set(key, Boolean(rec?.id));
    } catch (err) {
      log.warn('streams', `could not check whether stream ${key} still exists — leaving it alone`, { error: String(err?.message || err) });
    }
  }
  return answers;
}

export async function removeStream(id) {
  await repo.deleteStream(id);
  log.info('streams', `deleted stream ${id}`);
}

/**
 * Delete ephemeral preview streams whose TTL has passed. Previews are deleted
 * when the player modal closes; this sweep only catches the ones abandoned by
 * closing the browser (or a crashed tab) mid-preview.
 */
export async function sweepEphemeralStreams(now = new Date()) {
  const cutoff = now instanceof Date ? now.toISOString() : String(now);
  const removed = await repo.deleteEphemeralStreamsBefore(cutoff);
  if (removed > 0) log.info('streams', `swept ${removed} expired preview stream(s)`);
  return { removed };
}

/**
 * Build every client-facing URL for a stream.
 * `baseUrl` normally comes from the request (so it works behind any LAN name).
 *
 * `outputType` is one of the OUTPUT_TYPES values: `vlcTs`, `vlcMkv`, `m3u8`, `m3u`,
 * `enigma2`, `direct`, `download`. When the caller passes one, the chosen
 * container and extension are derived from the FFmpeg template assigned to that
 * output (stream → global default → guided builder).
 */
export function urlsFor(stream, baseUrl, { container = null, outputType = null } = {}) {
  const cfg = getConfig();
  const base = String(baseUrl || cfg.app.baseUrl || `http://localhost:${cfg.app.port}`).replace(/\/$/, '');
  const slug = slugify(`${stream.title || 'stream'}${stream.year ? `-${stream.year}` : ''}`);
  const c = container || stream.profile?.container || cfg.transcode.container;
  const ext = c === 'matroska' ? 'mkv' : c === 'hls' ? 'm3u8' : 'ts';
  /**
   * The `direct` endpoint 302s to the upstream URL when the CDN accepts an
   * anonymous fetch. A plain redirect cannot carry the `Cookie` / `Referer` a
   * signed source needs on *every* request (it would 403 in VLC), so for a
   * progressive file with such headers the same link is served by the relay,
   * which replays the headers through its proxy and answers Range requests.
   * DASH and HLS with headers have no direct link at all.
   *
   * The link carries the file's own extension (`/s/<token>/direct.mp4`): IPTV
   * players (SFVIP, OwnTV, …) classify a URL by its extension and refuse one
   * without, and the relay serves the original file anyway, so the extension
   * is truthful. The bare `/s/<token>/direct` keeps working for playlists that
   * were saved before the extension was added.
   */
  const directUsable = directPlaybackAvailable(stream);
  const directViaRelay = !directUsable && directProxyAvailable(stream);
  const token = stream.token;
  return {
    raw: `${base}/s/${token}/${slug}.${ext}`,
    ts: `${base}/s/${token}/${slug}.ts`,
    mkv: `${base}/s/${token}/${slug}.mkv`,
    hls: `${base}/s/${token}/${slug}.m3u8`,
    playlist: `${base}/s/${token}/${slug}.m3u`,
    direct: directUsable || directViaRelay ? `${base}/s/${token}/direct.${directExtension(stream)}` : null,
    directNote: directUsable
      ? null
      : directViaRelay
        ? 'is served through the relay, which replays the request headers: players can seek, and the file plays as it is (no transcoding, profile or subtitles)'
        : 'not offered: this source needs request headers (signed cookie / referer), which a 302 redirect cannot replay — use the .ts relay URL, which does',
    download: `${base}/dl/${token}/${slug}.${ext}`,
    watch: `${base}/watch/${token}`,
    // The URL that tells the relay "this is the browser preview": subtitle-free,
    // no item template, codecs picked from what the browser can play (see
    // streams/web-preview.js). Kept as a path suffix instead of a query because
    // the mpegts.js fallback (a plain <video src>) and the mini-player both
    // pass it around unchanged.
    web: `${base}/s/${token}/${slug}.ts.web`,
    // The bouquet service-ref encodes the URL with `encodeE2Url`, which
    // strips query strings — the receiver cannot reach a URL with
    // `?enigma2=1`. We use a `.ts.enigma2` path suffix that survives the
    // service-ref encoding and lets the relay bind the receiver request to
    // the `enigma2` template slot. The plain `.ts` URL stays for desktop
    // VLC and other clients.
    forBox: `${base}/s/${token}/${slug}.ts.enigma2`,
    outputType: outputType || '',
  };
}

/** File extensions a player can be expected to recognise as a media file. */
const MEDIA_FILE_EXTENSIONS = new Set([
  'mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'mpg', 'mpeg', 'm2ts', 'mts', 'ts',
  'flv', 'wmv', '3gp', '3g2', 'ogv', 'vob', 'divx', 'asf', 'm1v', 'm2v', 'qt',
]);

/**
 * The extension the `/s/<token>/direct…` link advertises: the file's own,
 * taken from the upstream URL, else `mp4`. Only the URL is consulted — not
 * the probe — so the link does not change when a dead upstream is refreshed
 * (every generated URL stays stable; the route serves any `direct.<ext>`
 * spelling anyway). The relay serves the original bytes with the real
 * Content-Type, so players that sniff are unaffected either way.
 */
export function directExtension(stream) {
  const path = String(stream?.upstream?.url || '').split('#')[0].split('?')[0];
  const fromUrl = /\.([a-z0-9]{2,5})$/i.exec(path);
  if (fromUrl && MEDIA_FILE_EXTENSIONS.has(fromUrl[1].toLowerCase())) return fromUrl[1].toLowerCase();
  return 'mp4';
}

/**
 * Resolve which output type an HTTP path corresponds to. Used by the stream
 * endpoints to pick the right FFmpeg template. The Enigma2/Duo2 endpoint is
 * separate from the generic VLC .ts slot, so the operator can assign a tighter
 * template (e.g. a 4:3-only, low-bitrate one) that does not also bind the
 * desktop player.
 */
export function outputTypeForPath(reqPath) {
  const name = String(reqPath || '').split('?')[0].toLowerCase();
  // The direct link: `/s/<token>/direct` (saved playlists) or the current
  // `/s/<token>/direct.<ext>` — the extension makes the link recognisable to
  // players that classify by it, so both spellings mean "direct".
  if (/\/direct(\.[a-z0-9]+)?$/.test(name)) return 'direct';
  // Enigma2 receivers cannot carry query strings through their service-ref
  // encoding (the bouquet builder strips them). The bouquet entry therefore
  // uses a `.ts.enigma2` path segment that the relay maps to the `enigma2`
  // output slot. The `?enigma2=1` query parameter is also accepted for callers
  // that do pass headers/queries through (e.g. direct test calls).
  if (name.endsWith('.ts.enigma2') || name.endsWith('/enigma2.ts')) return 'enigma2';
  // Browser preview (mpegts.js / MSE). Like the Enigma2 suffix, this is a path
  // segment so the URL survives clients that drop query strings; the browser
  // player therefore cannot accidentally be served the VLC template's output.
  if (name.endsWith('.ts.web') || name.endsWith('/web.ts')) return 'web';
  if (name.endsWith('.m3u8')) return 'm3u8';
  if (name.endsWith('.m3u')) return 'm3u';
  if (name.endsWith('.mkv')) return 'vlcMkv';
  if (name.endsWith('.ts')) return 'vlcTs';
  return '';
}

const ZAP_KINDS = new Set(['playlist', 'xtream']);

/**
 * Playback URL for a client that zaps between titles (the playlist M3U, an
 * Xtream app). The marker sits *before* the media extension so the link still
 * ends in `.ts` or `.mkv`: IPTV apps choose a demuxer from that extension
 * before they read a byte, and a `.ts.playlist` suffix is what they refuse.
 *
 * The relay treats this URL like the Enigma2 box (`zapKindForPath`): zapping
 * away stops the session and the next play starts at the beginning; a pause
 * that keeps the connection continues from the same point. The plain `.ts`
 * link stays a VLC link, with the pause window and the resume memory.
 *
 * @param {string} mediaUrl  a `/s/<token>/<slug>.ts` or `.mkv` URL
 * @param {'playlist'|'xtream'} [kind]
 */
export function zapPlaybackUrl(mediaUrl, kind = 'playlist') {
  const marker = ZAP_KINDS.has(kind) ? kind : 'playlist';
  return String(mediaUrl || '').replace(/\.([a-z0-9]+)([?#].*)?$/i, `.${marker}.$1$2`);
}

/**
 * `'playlist'` | `'xtream'` | `''`. Set on the playback path a zapping client
 * uses. The media extension stays last, so this is not an output-type slot —
 * the template is still the VLC one (`outputTypeForPath`).
 */
export function zapKindForPath(reqPath) {
  const name = String(reqPath || '').split('?')[0].toLowerCase();
  const match = name.match(/\.(playlist|xtream)\.(ts|mkv|mp4|mpegts|matroska)$/);
  return match ? match[1] : '';
}

/**
 * True when the request URL is one an Enigma2 receiver would fetch (the
 * user-bouquet `forBox` slot). The path uses the .ts extension today, so the
 * caller must look at the special `enigma2=1` query parameter that the bouquet
 * builder appends, or fall back to the `vlcTs` output type.
 */
export function outputTypeForEnigma2Request(req) {
  const flag = String(req?.query?.enigma2 || req?.headers?.['x-vu-enigma'] || '');
  if (flag === '1' || flag === 'true') return 'enigma2';
  return '';
}

/**
 * A progressive file can be offered as a direct link even when it needs request
 * headers: the relay serves it through its own proxy (see serveDirectFile). Only
 * file sources qualify, and only while the upstream proxy is switched on.
 */
export function directProxyAvailable(stream) {
  const url = String(stream?.upstream?.url || '');
  if (!/^https?:/i.test(url)) return false;
  if (getConfig().transcode?.upstreamProxy === false) return false;
  return (stream?.upstream?.kind || streamKind(url)) === 'file';
}

/**
 * True when the upstream URL can be played by a client that sends no headers
 * of its own (VLC following a 302): no Cookie/Authorization and not a
 * manifest that is itself signed.
 */
export function directPlaybackAvailable(stream) {
  const url = stream?.upstream?.url || '';
  const headers = stream?.upstream?.headers || {};
  const sensitive = Object.keys(headers).some((name) => /^(cookie|authorization|x-)/i.test(name));
  if (sensitive) return false;
  if (/\.mpd(\?|#|$)/i.test(String(url).split('#')[0])) return false;
  return true;
}

export function slugify(text) {
  return String(text || 'stream')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 70) || 'stream';
}

export default { createStream, candidateFromStream, getStream, listStreams, existingStreamIds, removeStream, sweepEphemeralStreams, urlsFor, slugify, tokenExpiresAt, setUpstreamDuration, resolutionFor, audioLabelFor, audioTracksFor, EPHEMERAL_TTL_MINUTES };
