/**
 * vu-movie — a message on the Enigma2 box.
 *
 * The one thing the app has to *tell* the operator on the TV: "the last
 * season of <show> was watched and the series is over". A bouquet entry
 * cannot carry that (it is a playable service), and OpenWebif has no
 * portable "show this text" endpoint across images — so the message rides
 * the mechanism already installed on the box: the EPG bridge plugin
 * (src/enigma2/receiver/plugin.py) watches /etc/epgimport every few seconds
 * for a `vumovie-message.json` file and opens a MessageBox when it sees a
 * new one, then writes an acknowledgement so the same message is not shown
 * twice.
 *
 * The file is written with the same atomic FTP transport the EPG files use
 * (staging + rename), so the plugin never reads a half-written message.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { getConfig } from '../core/config.js';
import { log, errorText } from '../core/log.js';
import { createFtpFileTransport } from './index.js';
import { EPG_DIR } from './epg.js';

/** Message file the receiver helper looks for, and its acknowledgement. */
export const MESSAGE_FILE = 'vumovie-message.json';
export const MESSAGE_ACK = 'vumovie-message.ack';

const state = {
  last: null, // { id, text, at, ok, error }
  counters: { sent: 0, failures: 0 },
};

/** Test hook: replace the transport factory (a real FTP write needs a box). */
let transportFactory = (cfg) => createFtpFileTransport(cfg, { createDirs: true });

export function _configure({ transportFactory: factory = null } = {}) {
  if (factory) transportFactory = factory;
  else transportFactory = (cfg) => createFtpFileTransport(cfg, { createDirs: true });
}

/** Test hook / test visibility. */
export function _status() {
  return { last: state.last, counters: { ...state.counters } };
}

/**
 * Send a text to the box. Idempotent per text: sending the same text again
 * while the helper has not shown it yet does not queue a second MessageBox.
 *
 * @param {object} o
 * @param {string} o.text  what the MessageBox shows
 * @param {string} [o.title]  heading of the message (shown above the text)
 * @returns {Promise<{ok: boolean, id?: string, error?: string}>}
 */
export async function sendReceiverMessage({ text, title = '' } = {}) {
  const body = String(text || '').trim();
  if (!body) return { ok: false, error: 'a message needs text' };
  const cfg = getConfig().enigma2;
  if (!cfg.host) return { ok: false, error: 'no receiver configured (Settings → Enigma2)' };
  if (!cfg.ftpEnabled && !(cfg.rootDir && fs.existsSync(cfg.rootDir))) {
    return { ok: false, error: 'messages need FTP access (or a mounted /etc/epgimport); OpenWebif cannot receive them' };
  }
  const id = crypto.randomUUID();
  const payload = JSON.stringify({ id, text: body, title, at: Date.now() }, null, 2);
  try {
    // /etc/epgimport is where the helper already runs; it also keeps the
    // EPG transport's directory assumptions (createDirs) satisfied.
    const transport = transportFactory({ ...cfg, rootDir: EPG_DIR });
    transport.writeAtomic(MESSAGE_FILE, payload);
    state.last = { id, text: body, title, at: new Date().toISOString(), ok: true, error: null };
    state.counters.sent += 1;
    log.info('enigma2', `message queued for the receiver: ${body.slice(0, 120)}`, { id, title });
    return { ok: true, id };
  } catch (err) {
    const message = `could not send the message to the receiver: ${errorText(err)}`;
    state.last = { id, text: body, title, at: new Date().toISOString(), ok: false, error: message };
    state.counters.failures += 1;
    log.warn('enigma2', message, { id });
    return { ok: false, error: message, id };
  }
}

/** For the UI: what was sent last and how many messages went out. */
export function status() {
  return { last: state.last, counters: { ...state.counters }, messageFile: MESSAGE_FILE };
}

export default { sendReceiverMessage, status, _status, _configure, MESSAGE_FILE, MESSAGE_ACK };
