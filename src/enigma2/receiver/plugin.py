# vu-movie OpenPLi EPGImport bridge. No network listener or shell commands.
# Installed once by vu-movie; Enigma2 GUI restart loads the autostart hook.
from __future__ import absolute_import, print_function, unicode_literals
import json
import io
import os
import sys
import time
from xml.sax.saxutils import escape, quoteattr
try:
    from urllib.parse import unquote
except ImportError:
    from urllib import unquote
from enigma import eTimer
from Plugins.Plugin import PluginDescriptor

# Bumped whenever this helper's contract with the app changes (see epg.js
# HELPER_VERSION). It is reported in the status JSON: a helper left running in
# memory after an Enigma2 update is the stale one, and it rejects data the
# newer sender considers valid — reporting the version lets the app say so
# instead of showing a bare "Invalid vu-movie bouquet name in EPG data.".
HELPER_VERSION = 2
DIR = '/etc/epgimport'
SOURCE = 'vu-movie plot information'
REQUEST = os.path.join(DIR, 'vumovie.request.json')
DATA = os.path.join(DIR, 'vumovie.json')
# Heartbeats live in RAM-backed /tmp, not the receiver's flash storage.
STATUS = '/tmp/vumovie-epg.status.json'
XML = os.path.join(DIR, 'vumovie.xml')
SOURCES = os.path.join(DIR, 'vumovie.sources.xml')
# A message vu-movie sends to the box (a watched series that ended): the
# sender writes vumovie-message.json, this plugin opens a MessageBox and
# acknowledges it so the same message is never shown twice.
MESSAGE = os.path.join(DIR, 'vumovie-message.json')
MESSAGE_ACK = os.path.join(DIR, 'vumovie-message.ack')
BOUQUET_DIR = '/etc/enigma2'


def read_json(path):
    with io.open(path, 'r', encoding='utf-8') as handle:
        return json.load(handle)


def atomic_write(path, content):
    temp = path + '.helper.tmp'
    with io.open(temp, 'w', encoding='utf-8') as handle:
        try:
            text = unicode(content)
        except NameError:
            text = str(content)
        handle.write(text)
    os.rename(temp, path)


def refresh_xml(data, now):
    # Keep EPGImport's scheduled source usable even weeks after the last push.
    # XML is atomically replaced, never edited while an import is reading it.
    day = int(now // 86400) * 86400
    lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<tv generator-info-name="vu-movie">']
    for item in data['items']:
        ident = quoteattr(item['id'])
        title = escape(item['title'])
        plot = escape(item['plot'])
        lines.append('<channel id=%s><display-name>%s</display-name></channel>' % (ident, title))
        for stamp in range(day - 86400, day + 8 * 86400, 6 * 3600):
            start = time.strftime('%Y%m%d%H%M%S +0000', time.gmtime(stamp))
            end = time.strftime('%Y%m%d%H%M%S +0000', time.gmtime(stamp + 6 * 3600))
            lines.append('<programme channel=%s start=%s stop=%s><title>%s</title><desc>%s</desc></programme>' % (ident, quoteattr(start), quoteattr(end), title, plot))
    lines.append('</tv>')
    atomic_write(XML, '\n'.join(lines) + '\n')


def epg_identity(ref):
    parts = ref.split(':')
    # Bouquet references (1:7:…) and the 1:64 markers the "markers" series
    # layout writes are not services: they carry no SID/TSID/ONID of their
    # own and must not be counted as EPG identities. A marker would otherwise
    # parse as (0, 0, 0) and make the bouquet look changed at every import.
    if len(parts) < 10 or parts[1] in ('7', '64'):
        return None
    try:
        return tuple(int(value, 16) for value in parts[3:6])
    except ValueError:
        return None


def validate_bouquets(data):
    # OpenPLi keys EPG by SID/TSID/ONID, ignoring type, namespace and URL.
    # Re-check before every import: another bouquet may have changed since push.
    # The main bouquet plus one file per show+season (the season layout); the
    # items are in the order main file, then season files.
    names = data.get('bouquetFiles') or [data.get('bouquetFile', '')]
    for name in names:
        # Season files are subbouquet.* (Enigma2's nesting convention: the
        # loader never promotes them into bouquets.tv); main bouquets are
        # userbouquet.*. Both are ours when the manifest lists them.
        if not name.startswith(('userbouquet.', 'subbouquet.')) or '/' in name or not name.endswith('.tv'):
            raise RuntimeError('Invalid vu-movie bouquet name in EPG data: %r (helper v%d). If the app is newer than this helper, restart the Enigma2 GUI so the uploaded helper is loaded.' % (name, HELPER_VERSION))
    own = dict((epg_identity(item['ref']), item['ref']) for item in data['items'])
    if None in own or len(own) != len(data['items']):
        raise RuntimeError('Duplicate or invalid vu-movie EPG identities.')
    def ref_url(ref):
        parts = ref.split(':')
        if len(parts) <= 10:
            return ''
        # Our refs carry the URL percent-encoded in parts[10]; a reference
        # re-serialised by Enigma2 may have it decoded (raw colons inside),
        # so rejoin everything between the fixed fields and the name, then
        # unquote for comparison.
        url = ':'.join(parts[10:-1]) if len(parts) > 11 else parts[10]
        return unquote(url)

    actual_by_file = {}
    for filename in os.listdir(BOUQUET_DIR):
        if not filename.startswith(('userbouquet.', 'subbouquet.')) or not filename.endswith(('.tv', '.radio')):
            continue
        try:
            with io.open(os.path.join(BOUQUET_DIR, filename), 'r', encoding='utf-8', errors='replace') as handle:
                refs = [line.strip()[9:] for line in handle if line.startswith('#SERVICE ')]
        except Exception:
            # An unreadable foreign bouquet must not block our import;
            # ours records no services (and fails the missing check below).
            if filename in names:
                actual_by_file[filename] = []
            continue
        if filename in names:
            actual_by_file[filename] = [ref for ref in refs if epg_identity(ref) is not None]
            continue
        for ref in refs:
            key = epg_identity(ref)
            if key not in own:
                continue
            if ref_url(ref) and ref_url(ref) == ref_url(own[key]):
                continue
            raise RuntimeError('EPG identity also used by %s; refusing to replace another service EPG.' % filename)
    if any(name not in actual_by_file for name in names):
        raise RuntimeError('The vu-movie bouquet is missing; push the playlist again.')
    actual = []
    for name in names:
        actual.extend(actual_by_file[name])
    # Every published item must still be in the bouquet, in the published
    # order — but a bouquet service WITHOUT an EPG item is fine: the push
    # may deliberately have left one out (e.g. its identity collides with
    # another bouquet's service), and it simply shows no EPG. Compare by
    # parsed identity + URL, not the raw reference string: Enigma2
    # re-serialises references when it rewrites a bouquet file (different
    # hex casing), which must not look like the bouquet changed.
    def service_key(ref):
        return (epg_identity(ref), ref_url(ref))
    actual_keys = [service_key(ref) for ref in actual]
    position = 0
    for item in data['items']:
        wanted = service_key(item['ref'])
        while position < len(actual_keys) and actual_keys[position] != wanted:
            position += 1
        if position >= len(actual_keys):
            raise RuntimeError('The vu-movie bouquet changed since the EPG push; push the playlist again.')
        position += 1


class Bridge(object):
    def __init__(self, session=None):
        self.session = session
        self.active = None
        self.completed = None
        self.day = None
        self.completed_day = None
        self.active_started = 0
        self.last_error = None
        self.last_message_id = None
        try:
            old = read_json(STATUS)
            if old.get('state') in ('finished', 'error') and old.get('importDay') is not None:
                self.completed = old.get('requestId')
                self.completed_day = old.get('importDay')
        except Exception:
            pass
        # A message already acknowledged before the last restart is not shown again.
        try:
            with io.open(MESSAGE_ACK, 'r', encoding='utf-8') as handle:
                self.last_message_id = json.load(handle).get('id')
        except Exception:
            pass
        self.timer = eTimer()
        try:
            self.timer.callback.append(self.tick)
        except AttributeError:
            self.timer.timeout.get().append(self.tick)
        self.timer.start(5000, False)
        self.tick()

    def show_message(self, text):
        # MessageBox needs the GUI session; without one (a headless restart)
        # the message is acknowledged anyway, so it is not re-queued forever.
        if self.session is None:
            return False
        from Screens.MessageBox import MessageBox
        self.session.open(MessageBox, text, MessageBox.TYPE_INFO, timeout=20)
        return True

    def check_message(self):
        if not os.path.exists(MESSAGE):
            return
        try:
            message = read_json(MESSAGE)
        except Exception:
            return
        message_id = message.get('id')
        if not message_id or message_id == self.last_message_id:
            return
        text = str(message.get('text') or '').strip()
        title = str(message.get('title') or '').strip()
        if not text:
            return
        shown = False
        try:
            shown = self.show_message(('%s\n\n%s' % (title, text)) if title else text)
        except Exception as error:
            print('[vu-movie EPG] could not show the message: %s' % error)
        # Acknowledge whether or not the box could show it, so a retry does
        # not re-queue the same message.
        self.last_message_id = message_id
        atomic_write(MESSAGE_ACK, json.dumps({'id': message_id, 'at': int(time.time()), 'shown': shown}))

    def report(self, request_id, state, message, count=None):
        result = {'requestId': request_id, 'state': state, 'message': message, 'heartbeat': int(time.time() * 1000), 'helperVersion': HELPER_VERSION}
        if self.completed_day is not None and request_id == self.completed:
            result['importDay'] = self.completed_day
        if count is not None:
            result['events'] = count
        atomic_write(STATUS, json.dumps(result))

    def tick(self):
        try:
            self.run()
            self.last_error = None
        except Exception as error:
            self.active = None
            if str(error) != self.last_error:
                print('[vu-movie EPG] helper error: %s' % error)
                self.last_error = str(error)
            try:
                request = read_json(REQUEST)
                self.report(request.get('id', ''), 'error', str(error))
            except Exception:
                pass
        # Messages are independent of the EPG import: a failure here must not
        # stop the import loop, so they are checked separately.
        try:
            self.check_message()
        except Exception as error:
            print('[vu-movie EPG] message check failed: %s' % error)

    def run(self):
        if not os.path.exists(REQUEST):
            return
        request = read_json(REQUEST)
        request_id = request.get('id')
        if not request_id:
            return
        plugin = sys.modules.get('Plugins.Extensions.EPGImport.plugin')
        if plugin is None:
            self.report(request_id, 'error', 'EPGImport is not loaded. Install EPGImport and restart the Enigma2 GUI.')
            return
        importer = plugin.epgimport
        if self.active:
            if importer.isImportRunning():
                self.report(self.active, 'importing', 'EPGImport is running.')
                return
            result = plugin.lastImportResult
            count = result[1] if result and result[0] >= self.active_started else 0
            self.completed = self.active
            self.completed_day = int(time.time() // 86400)
            self.report(self.active, 'finished' if count else 'error', 'EPGImport finished; check the receiver EPG. Event count does not verify each mapping.' if count else 'EPGImport processed no events; check EPGImport logs and service mappings.', count)
            self.active = None
        data = read_json(DATA)
        if data.get('version') != 1:
            raise RuntimeError('Unsupported vu-movie EPG data version; update the receiver helper and restart Enigma2.')
        if data.get('requestId') != request_id:
            self.report(request_id, 'waiting', 'Waiting for a complete EPG data set.')
            return
        day = int(time.time() // 86400)
        if self.day != day:
            refresh_xml(data, time.time())
            self.day = day
        if self.completed == request_id and self.completed_day == day:
            # Keep heartbeat alive so the sender can distinguish a live helper.
            current = read_json(STATUS)
            self.report(request_id, current.get('state', 'finished'), current.get('message', ''), current.get('events'))
            return
        if importer.isImportRunning():
            self.report(request_id, 'waiting', 'Another EPG import is running; waiting to import vu-movie.')
            return
        # The user's global setting can flush ALL broadcast EPG. Never trigger it.
        clear_setting = getattr(plugin.config.plugins.epgimport, 'clear_oldepg', None)
        if clear_setting is not None and clear_setting.value:
            self.report(request_id, 'error', 'Disable EPGImport "clear old EPG before import" before automatic import; this protects your other EPG data.')
            return
        validate_bouquets(data)
        plugin.EPGConfig.channelCache = {}
        sources = [source for source in plugin.EPGConfig.enumSourcesFile(SOURCES) if source.description == SOURCE]
        if len(sources) != 1:
            raise RuntimeError('The vu-movie EPGImport source could not be loaded.')
        importer.sources = sources
        self.active = request_id
        self.active_started = time.time()
        self.report(request_id, 'importing', 'Starting EPGImport for vu-movie.')
        plugin.startImport()
        # Some versions finish immediately on error or empty inputs.
        if not importer.isImportRunning():
            result = plugin.lastImportResult
            count = result[1] if result and result[0] >= self.active_started else 0
            self.completed = request_id
            self.completed_day = int(time.time() // 86400)
            self.active = None
            self.report(request_id, 'finished' if count else 'error', 'EPGImport finished; check the receiver EPG. Event count does not verify each mapping.' if count else 'EPGImport processed no events; check EPGImport logs and service mappings.', count)


bridge = None


def autostart(reason, **kwargs):
    global bridge
    if reason == 0 and bridge is None:
        # OpenWebif passes the GUI session with the autostart call; it is what
        # the MessageBox needs to appear on screen.
        bridge = Bridge(kwargs.get('session'))
    elif reason != 0 and bridge is not None:
        bridge.timer.stop()
        bridge = None


def Plugins(**kwargs):
    return [PluginDescriptor(where=PluginDescriptor.WHERE_AUTOSTART, fnc=autostart)]
