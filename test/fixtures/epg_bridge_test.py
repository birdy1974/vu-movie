import importlib.util
import json
import os
import sys
import tempfile
import time
import types
import unittest
import xml.etree.ElementTree as ET

class Timer:
    def __init__(self): self.callback = []
    def start(self, *args): pass
    def stop(self): pass

class Descriptor:
    WHERE_AUTOSTART = 1
    def __init__(self, **kwargs): self.kwargs = kwargs

sys.modules['enigma'] = types.SimpleNamespace(eTimer=Timer)
sys.modules['Plugins'] = types.ModuleType('Plugins')
sys.modules['Plugins.Plugin'] = types.SimpleNamespace(PluginDescriptor=Descriptor)
spec = importlib.util.spec_from_file_location('bridge', 'src/enigma2/receiver/plugin.py')
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)

class Importer:
    def __init__(self): self.running = False; self.sources = []
    def isImportRunning(self): return self.running

class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        for attr, filename in [('REQUEST','request.json'), ('DATA','data.json'), ('STATUS','status.json'), ('XML','epg.xml'), ('SOURCES','sources.xml')]:
            setattr(bridge, attr, os.path.join(self.tmp.name, filename))
        bridge.BOUQUET_DIR = self.tmp.name
        self.importer = Importer()
        setting = types.SimpleNamespace(value=False)
        self.plugin = types.SimpleNamespace(epgimport=self.importer, lastImportResult=None,
            config=types.SimpleNamespace(plugins=types.SimpleNamespace(epgimport=types.SimpleNamespace(clear_oldepg=setting))),
            EPGConfig=types.SimpleNamespace(channelCache={}, enumSourcesFile=lambda _: [types.SimpleNamespace(description=bridge.SOURCE)]))
        def start(): self.importer.running = True
        self.plugin.startImport = start
        sys.modules['Plugins.Extensions.EPGImport.plugin'] = self.plugin
        self.worker = bridge.Bridge()

    def tearDown(self):
        del sys.modules['Plugins.Extensions.EPGImport.plugin']
        self.tmp.cleanup()

    def publish(self, ident):
        ref = '5002:0:1:0001:0000:0000:0:0:0:0:http%3a//nas/movie:Movie'
        with open(os.path.join(self.tmp.name, 'userbouquet.vu-movie.tv'), 'w') as f: f.write('#SERVICE ' + ref + '\n')
        with open(bridge.DATA, 'w') as f: json.dump({'version':1,'requestId':ident,'bouquetFile':'userbouquet.vu-movie.tv','items':[{'id':'v1','ref':ref,'title':'Amélie & Co','plot':'Plot <ok>'}]}, f)
        with open(bridge.REQUEST, 'w') as f: json.dump({'id':ident}, f)

    def status(self): return bridge.read_json(bridge.STATUS)

    def test_request_busy_completion_and_new_request(self):
        self.publish('first')
        self.importer.running = True
        self.worker.tick()
        self.assertEqual(self.status()['state'], 'waiting')
        self.importer.running = False
        self.worker.tick()
        self.assertEqual(self.status()['state'], 'importing')
        self.assertTrue(self.importer.running)
        root = ET.parse(bridge.XML).getroot()
        self.assertEqual(root.find('programme/desc').text, 'Plot <ok>')
        self.publish('second')
        self.worker.tick()
        self.assertEqual(self.status()['requestId'], 'first')
        self.plugin.lastImportResult = (time.time(), 72)
        self.importer.running = False
        self.worker.tick()
        self.assertEqual(self.status()['requestId'], 'second')
        self.assertEqual(self.status()['state'], 'importing')
        self.plugin.lastImportResult = (time.time(), 72)
        self.importer.running = False
        self.worker.tick()
        self.assertEqual(self.status()['state'], 'finished')
        self.assertEqual(self.status()['events'], 72)
        self.worker.tick()
        self.assertFalse(self.importer.running)
        self.worker.completed_day -= 1
        self.worker.tick()
        self.assertTrue(self.importer.running, 'synthetic events are refreshed and reimported daily')

    def test_refuses_global_epg_flush(self):
        self.publish('danger')
        self.plugin.config.plugins.epgimport.clear_oldepg.value = True
        self.worker.tick()
        self.assertEqual(self.status()['state'], 'error')
        self.assertFalse(self.importer.running)
        self.plugin.config.plugins.epgimport.clear_oldepg.value = False
        self.worker.tick()
        self.assertEqual(self.status()['state'], 'importing')

    def test_other_bouquet_collision_blocks_import(self):
        self.publish('collision')
        with open(os.path.join(self.tmp.name, 'userbouquet.other.tv'), 'w') as f:
            f.write('#SERVICE 4097:0:1:0001:0000:0000:ABC:0:0:0:http%3a//other:Other\n')
        self.worker.tick()
        self.assertEqual(self.status()['state'], 'error')
        self.assertIn('another service', self.status()['message'])
        self.assertFalse(self.importer.running)

    def test_changed_bouquet_blocks_import(self):
        self.publish('stale')
        with open(os.path.join(self.tmp.name, 'userbouquet.vu-movie.tv'), 'w') as f: f.write('#NAME changed\n')
        self.worker.tick()
        self.assertEqual(self.status()['state'], 'error')
        self.assertIn('changed since', self.status()['message'])
        self.assertFalse(self.importer.running)

    def test_season_bouquet_files_are_ours(self):
        # The seasons layout: episodes live in nested season files listed in
        # bouquetFiles; they are our files (not a collision) and their refs are
        # validated in file order after the main file.
        movie = '5002:0:1:0001:0000:0000:0:0:0:0:http%3a//nas/movie:Movie'
        ep1 = '5002:0:1:0002:0000:0000:0:0:0:0:http%3a//nas/t11:Trinity S01E01'
        ep2 = '5002:0:1:0003:0000:0000:0:0:0:0:http%3a//nas/t12:Trinity S01E02'
        with open(os.path.join(self.tmp.name, 'userbouquet.vu-movie.tv'), 'w') as f:
            f.write('#SERVICE ' + movie + '\n#SERVICE 1:7:1:0:0:0:0:0:0:0:FROM BOUQUET "userbouquet.vu-movie.trinity-s01.tv" ORDER BY bouquet\n')
        with open(os.path.join(self.tmp.name, 'userbouquet.vu-movie.trinity-s01.tv'), 'w') as f:
            f.write('#NAME Trinity S01\n#SERVICE ' + ep1 + '\n#SERVICE ' + ep2 + '\n')
        items = [{'id': 'm', 'ref': movie, 'title': 'Movie', 'plot': 'p'}, {'id': 'e1', 'ref': ep1, 'title': 'Trinity S01E01', 'plot': 'p'}, {'id': 'e2', 'ref': ep2, 'title': 'Trinity S01E02', 'plot': 'p'}]
        with open(bridge.DATA, 'w') as f:
            json.dump({'version': 1, 'requestId': 'seasons', 'bouquetFile': 'userbouquet.vu-movie.tv', 'bouquetFiles': ['userbouquet.vu-movie.tv', 'userbouquet.vu-movie.trinity-s01.tv'], 'items': items}, f)
        with open(bridge.REQUEST, 'w') as f: json.dump({'id': 'seasons'}, f)
        self.worker.tick()
        self.assertEqual(self.status()['state'], 'importing', self.status())
        self.assertTrue(self.importer.running)
        # A season file that changed since the push blocks the import.
        self.importer.running = False
        with open(os.path.join(self.tmp.name, 'userbouquet.vu-movie.trinity-s01.tv'), 'w') as f: f.write('#SERVICE ' + ep1 + '\n')
        with open(bridge.DATA, 'w') as f:
            json.dump({'version': 1, 'requestId': 'seasons2', 'bouquetFile': 'userbouquet.vu-movie.tv', 'bouquetFiles': ['userbouquet.vu-movie.tv', 'userbouquet.vu-movie.trinity-s01.tv'], 'items': items}, f)
        with open(bridge.REQUEST, 'w') as f: json.dump({'id': 'seasons2'}, f)
        self.worker.tick()
        self.assertEqual(self.status()['state'], 'error')
        self.assertIn('changed since', self.status()['message'])

    def test_incomplete_data_waits(self):
        self.publish('one')
        with open(bridge.REQUEST, 'w') as f: json.dump({'id':'two'}, f)
        self.worker.tick()
        self.assertEqual(self.status()['state'], 'waiting')
        self.assertFalse(self.importer.running)

    def test_markers_layout_does_not_count_as_changed(self):
        # The "markers" series layout writes 1:64 marker lines into the main
        # bouquet file. Markers are not services (no SID/TSID/ONID of their
        # own): they must not be counted as EPG identities, or every import
        # sees the bouquet as changed since the push and refuses to run.
        movie = '5002:0:1:0001:0000:0000:0:0:0:0:http%3a//nas/movie:Movie'
        with open(os.path.join(self.tmp.name, 'userbouquet.vu-movie.tv'), 'w') as f:
            f.write('#NAME vu-movie (TV)\n')
            f.write('#SERVICE 1:64:0:0:0:0:0:0:0:0::The Wire\n')
            f.write('#DESCRIPTION The Wire\n')
            f.write('#SERVICE 1:64:0:0:0:0:0:0:0:0::The Wire - Season 1\n')
            f.write('#DESCRIPTION The Wire - Season 1\n')
            f.write('#SERVICE ' + movie + '\n')
            f.write('#DESCRIPTION Movie\n')
        with open(bridge.DATA, 'w') as f:
            json.dump({'version': 1, 'requestId': 'markers', 'bouquetFile': 'userbouquet.vu-movie.tv',
                       'items': [{'id': 'm', 'ref': movie, 'title': 'Movie', 'plot': 'p'}]}, f)
        with open(bridge.REQUEST, 'w') as f: json.dump({'id': 'markers'}, f)
        self.worker.tick()
        self.assertEqual(self.status()['state'], 'importing', self.status())
        self.assertTrue(self.importer.running)
        # And the marker identities are not treated as services anywhere.
        self.assertIsNone(bridge.epg_identity('1:64:0:0:0:0:0:0:0:0::The Wire'))
        self.assertIsNone(bridge.epg_identity('1:7:1:0:0:0:0:0:0:0:FROM BOUQUET "x.tv" ORDER BY bouquet'))

    def test_service_without_epg_item_still_imports(self):
        # The push may leave a service out of the EPG (e.g. its identity
        # collides with another bouquet). That service simply shows no EPG;
        # it must not look like "the bouquet changed" and block every import.
        movie = '5002:0:1:0001:0000:0000:0:0:0:0:http%3a//nas/movie:Movie'
        extra = '5002:0:1:0002:0000:0000:0:0:0:0:http%3a//nas/other:Other'
        with open(os.path.join(self.tmp.name, 'userbouquet.vu-movie.tv'), 'w') as f:
            f.write('#SERVICE ' + movie + '\n#SERVICE ' + extra + '\n')
        with open(bridge.DATA, 'w') as f:
            json.dump({'version': 1, 'requestId': 'partial', 'bouquetFile': 'userbouquet.vu-movie.tv',
                       'items': [{'id': 'm', 'ref': movie, 'title': 'Movie', 'plot': 'p'}]}, f)
        with open(bridge.REQUEST, 'w') as f: json.dump({'id': 'partial'}, f)
        self.worker.tick()
        self.assertEqual(self.status()['state'], 'importing', self.status())
        self.assertTrue(self.importer.running)

    def test_reserialised_ref_still_validates(self):
        # Enigma2 re-serialises refs when it rewrites a bouquet file (hex
        # casing differs). The same identity + URL must still validate.
        item_ref = '5002:0:1:00AB:00CD:00EF:0:0:0:0:http%3a//nas/movie:Movie'
        file_ref = '5002:0:1:00ab:00cd:00ef:0:0:0:0:http%3a//nas/movie:Movie'
        with open(os.path.join(self.tmp.name, 'userbouquet.vu-movie.tv'), 'w') as f:
            f.write('#SERVICE ' + file_ref + '\n')
        with open(bridge.DATA, 'w') as f:
            json.dump({'version': 1, 'requestId': 'recased', 'bouquetFile': 'userbouquet.vu-movie.tv',
                       'items': [{'id': 'm', 'ref': item_ref, 'title': 'Movie', 'plot': 'p'}]}, f)
        with open(bridge.REQUEST, 'w') as f: json.dump({'id': 'recased'}, f)
        self.worker.tick()
        self.assertEqual(self.status()['state'], 'importing', self.status())
        self.assertTrue(self.importer.running)

    def test_decoded_url_ref_still_validates(self):
        # A reference Enigma2 re-serialised with the URL decoded (raw colons
        # instead of %3a) must still match the published item by identity+URL.
        item_ref = '5002:0:1:0001:0000:0000:0:0:0:0:http%3a//nas%3a8080/movie.ts:Movie'
        file_ref = '5002:0:1:0001:0000:0000:0:0:0:0:http://nas:8080/movie.ts:Movie'
        with open(os.path.join(self.tmp.name, 'userbouquet.vu-movie.tv'), 'w') as f:
            f.write('#SERVICE ' + file_ref + '\n')
        with open(bridge.DATA, 'w') as f:
            json.dump({'version': 1, 'requestId': 'decoded', 'bouquetFile': 'userbouquet.vu-movie.tv',
                       'items': [{'id': 'm', 'ref': item_ref, 'title': 'Movie', 'plot': 'p'}]}, f)
        with open(bridge.REQUEST, 'w') as f: json.dump({'id': 'decoded'}, f)
        self.worker.tick()
        self.assertEqual(self.status()['state'], 'importing', self.status())
        self.assertTrue(self.importer.running)

    def test_unreadable_foreign_bouquet_does_not_block(self):
        # A foreign bouquet file with undecodable bytes must not fail the
        # whole validation (and with it every import).
        self.publish('foreign-garbage')
        with open(os.path.join(self.tmp.name, 'userbouquet.broken.tv'), 'wb') as f:
            f.write(b'\xff\xfe garbage \x80\x81\n#SERVICE 4097:0:1:0009:0000:0000:0:0:0:0::Other\n')
        self.worker.tick()
        self.assertEqual(self.status()['state'], 'importing', self.status())
        self.assertTrue(self.importer.running)

if __name__ == '__main__': unittest.main()
