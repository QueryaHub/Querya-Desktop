import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;
import 'package:querya_desktop/core/actions/querya_command_registry.dart';
import 'package:querya_desktop/core/extensions/extension_command_sync.dart';
import 'package:querya_desktop/core/extensions/extension_paths.dart';
import 'package:querya_desktop/core/extensions/local_extension_registry.dart';
import 'package:querya_desktop/core/extensions/models/extension_type.dart';
import 'package:querya_desktop/core/market/marketplace_selection.dart';

void main() {
  group('LocalExtensionRegistry', () {
    late Directory tempDir;

    setUp(() async {
      ExtensionCommandSync.instance.resetForTest();
      QueryaCommandRegistry.instance.resetForTest();
      // #2310 D7: a deterministic host baseline — tests that need
      // another version set it themselves.
      MarketplaceHostVersion.value = '0.0.0';
      tempDir = await Directory.systemTemp.createTemp('querya_extensions_test');
      ExtensionPaths.mockExtensionsDirectory = tempDir;
    });

    tearDown(() async {
      ExtensionCommandSync.instance.resetForTest();
      QueryaCommandRegistry.instance.resetForTest();
      ExtensionPaths.mockExtensionsDirectory = null;
      if (await tempDir.exists()) {
        await tempDir.delete(recursive: true);
      }
    });

    test('hides an extension whose engines range excludes this host (#2310 D7)',
        () async {
      Future<void> write(String dir, String range) async {
        final d = Directory(p.join(tempDir.path, dir))..createSync();
        File(p.join(d.path, 'manifest.json')).writeAsStringSync(jsonEncode({
          'id': 'test.$dir',
          'name': dir,
          'version': '1.0.0',
          'publisher': 'Test',
          'type': 'theme',
          'engines': {'querya_desktop': range},
        }));
      }

      await write('any', '*');
      await write('future-host', '^9.0.0');

      await LocalExtensionRegistry.instance.reload();
      final ids = LocalExtensionRegistry.instance.manifests.map((m) => m.id);
      expect(ids, containsAll(['test.any']));
      expect(ids, isNot(contains('test.future-host')));
      expect(
        LocalExtensionRegistry.instance.skipped.join('\n'),
        contains('needs Querya Desktop ^9.0.0'),
      );
    });

    test('an unreadable engines range SHOWS the extension (#2310 D7)',
        () async {
      final d = Directory(p.join(tempDir.path, 'weird'))..createSync();
      File(p.join(d.path, 'manifest.json')).writeAsStringSync(jsonEncode({
        'id': 'test.weird',
        'name': 'weird',
        'version': '1.0.0',
        'publisher': 'Test',
        'type': 'theme',
        'engines': {'querya_desktop': '>>bogus'},
      }));

      await LocalExtensionRegistry.instance.reload();
      final ids = LocalExtensionRegistry.instance.manifests.map((m) => m.id);
      expect(ids, contains('test.weird'));
    });

    test('skips an extension whose manifest format is newer than this build reads',
        () async {
      Future<void> write(String dir, int? format) async {
        final d = Directory(p.join(tempDir.path, dir))..createSync();
        File(p.join(d.path, 'manifest.json')).writeAsStringSync(jsonEncode({
          'id': 'test.$dir',
          'name': dir,
          'version': '1.0.0',
          'publisher': 'Test',
          'type': 'theme',
          'engines': {'querya_desktop': '*'},
          if (format != null) 'manifestVersion': format,
        }));
      }

      await write('plain', null);
      await write('current', 1);
      await write('future', 99);

      await LocalExtensionRegistry.instance.reload();
      final ids = LocalExtensionRegistry.instance.manifests.map((m) => m.id);
      expect(ids, containsAll(['test.plain', 'test.current']));
      expect(ids, isNot(contains('test.future')));
    });

    test('loads extensions from manifest files', () async {
      // #2310 D7: this fixture declares ^1.0.0 — give the host that
      // range (the default baseline is 0.0.0, which would hide it).
      MarketplaceHostVersion.value = '1.2.3';
      // Create a valid extension folder
      final ext1Dir = Directory(p.join(tempDir.path, 'ext1'));
      await ext1Dir.create();
      
      final manifest1 = {
        'id': 'test.ext1',
        'name': 'Test Extension 1',
        'version': '1.0.0',
        'publisher': 'Test',
        'type': 'theme',
        'engines': {'querya_desktop': '^1.0.0'},
      };
      
      final file1 = File(p.join(ext1Dir.path, 'manifest.json'));
      await file1.writeAsString(jsonEncode(manifest1));

      // Create an invalid extension folder (no manifest)
      final ext2Dir = Directory(p.join(tempDir.path, 'ext2'));
      await ext2Dir.create();

      // Create a file that is not a directory
      final notADir = File(p.join(tempDir.path, 'not_a_dir.txt'));
      await notADir.writeAsString('I am a file');

      // Reload registry to scan the test directory
      await LocalExtensionRegistry.instance.reload();
      final manifests = LocalExtensionRegistry.instance.manifests;

      expect(manifests.length, 1);
      final loaded = manifests.first;
      expect(loaded.id, 'test.ext1');
      expect(loaded.type, ExtensionType.theme);
      expect(loaded.installPath, ext1Dir.path);
    });

    test('ignores directories with invalid manifest.json', () async {
      final extDir = Directory(p.join(tempDir.path, 'bad_ext'));
      await extDir.create();
      
      final file = File(p.join(extDir.path, 'manifest.json'));
      await file.writeAsString('{"invalid_json": '); // Syntax error

      await LocalExtensionRegistry.instance.reload();
      
      expect(LocalExtensionRegistry.instance.manifests, isEmpty);
    });
    
    test('skips extensions violating sandbox policy', () async {
      final badDir = Directory(p.join(tempDir.path, 'bad_sandbox'));
      await badDir.create();
      await File(p.join(badDir.path, 'manifest.json')).writeAsString(jsonEncode({
        'id': 'test.bad-sandbox',
        'name': 'Bad Sandbox Theme',
        'version': '1.0.0',
        'publisher': 'Test',
        'type': 'theme',
        'engines': {'querya_desktop': '*'},
        'sandbox': {
          'engine': 'process',
          'permissions': {
            'network': {'mode': 'connection_host_only'},
          },
        },
      }));

      final goodDir = Directory(p.join(tempDir.path, 'good_sandbox'));
      await goodDir.create();
      await File(p.join(goodDir.path, 'manifest.json')).writeAsString(jsonEncode({
        'id': 'test.good-sandbox',
        'name': 'Good Sandbox Driver',
        'version': '1.0.0',
        'publisher': 'Test',
        'type': 'database_driver',
        'engines': {'querya_desktop': '*'},
        'sandbox': {
          'engine': 'process',
          'permissions': {
            'network': {'mode': 'connection_host_only', 'allow_ssl': true},
            'filesystem': {'scratch_mb': 100, 'access': 'scratch_only'},
            'resources': {'memory_mb': 256, 'max_open_files': 64},
          },
        },
      }));

      await LocalExtensionRegistry.instance.reload();
      final manifests = LocalExtensionRegistry.instance.manifests;

      expect(manifests.length, 1);
      expect(manifests.first.id, 'test.good-sandbox');
    });

    test('returns cached manifests on subsequent load calls', () async {
      final extDir = Directory(p.join(tempDir.path, 'ext3'));
      await extDir.create();
      final file = File(p.join(extDir.path, 'manifest.json'));
      await file.writeAsString(jsonEncode({
        'id': 'test.ext3',
        'name': 'Test Ext 3',
        'version': '1.0.0',
        'publisher': 'Test',
        'type': 'theme',
        'engines': {}
      }));

      await LocalExtensionRegistry.instance.reload();
      expect(LocalExtensionRegistry.instance.manifests.length, 1);
      
      // Delete the file. load() shouldn't read from disk again unless reload() is called
      await file.delete();
      final manifests = await LocalExtensionRegistry.instance.load();
      expect(manifests.length, 1, reason: 'Should return cached result');
    });

    test('registers contributes.commands on load and drops them on uninstall',
        () async {
      // The fixture declares engines ^0.5.0 — give the host that range
      // (the D7 baseline is 0.0.0, which would hide it, #2307 ride-along).
      MarketplaceHostVersion.value = '0.5.0';
      final extDir = Directory(p.join(tempDir.path, 'clickhouse'));
      await extDir.create();
      await File(p.join(extDir.path, 'manifest.json')).writeAsString(jsonEncode({
        'id': 'queryahub.clickhouse-driver',
        'name': 'ClickHouse Driver',
        'version': '1.0.0',
        'publisher': 'QueryaHub',
        'type': 'theme',
        'engines': {'querya_desktop': '^0.5.0'},
        'contributes': {
          'commands': [
            {
              'id': 'ext.clickhouse.cluster_status',
              'title': 'ClickHouse: Show Cluster Status',
              'category': 'ClickHouse',
            }
          ],
        },
      }));

      await LocalExtensionRegistry.instance.reload();
      expect(
        QueryaCommandRegistry.instance['ext.clickhouse.cluster_status']?.title,
        'ClickHouse: Show Cluster Status',
      );

      await extDir.delete(recursive: true);
      await LocalExtensionRegistry.instance.reload();
      expect(
        QueryaCommandRegistry.instance['ext.clickhouse.cluster_status'],
        isNull,
      );
    });
  });
}
