import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:path/path.dart' as p;

import 'extension_command_sync.dart';
import 'extension_paths.dart';
import 'extension_support.dart';
import 'models/extension_manifest.dart';
import 'sandbox/sandbox_policy.dart';

/// Scans the local filesystem for extensions and loads their manifests.
class LocalExtensionRegistry {
  LocalExtensionRegistry._();
  static final LocalExtensionRegistry instance = LocalExtensionRegistry._();

  List<ExtensionManifest> _manifests = [];
  bool _loaded = false;
  Future<List<ExtensionManifest>>? _loadFuture;

  /// Returns an unmodifiable list of loaded manifests.
  List<ExtensionManifest> get manifests => List.unmodifiable(_manifests);

  /// Reloads manifests from the disk.
  Future<void> reload() async {
    _loaded = false;
    _loadFuture = null;
    await load();
  }

  /// Loads manifests from the extensions directory if not already loaded.
  Future<List<ExtensionManifest>> load() async {
    if (_loaded) return manifests;
    if (_loadFuture != null) return _loadFuture!;

    _loadFuture = _doLoad();
    try {
      return await _loadFuture!;
    } finally {
      _loadFuture = null;
    }
  }

  /// Why extensions went missing during the last load (#2305): one
  /// human-readable reason per hidden folder — the dialog surfaces these
  /// instead of a silent debugPrint.
  final List<String> skipped = [];

  Future<List<ExtensionManifest>> _doLoad() async {
    final dir = await ExtensionPaths.extensionsDirectory();
    final loadedManifests = <ExtensionManifest>[];

    if (await dir.exists()) {
      // Use list() rather than listSync() to prevent blocking the UI
      final entities = await dir.list().toList();
      for (final entity in entities) {
        if (entity is Directory && !p.basename(entity.path).startsWith('.')) {
          final manifestFile = File(p.join(entity.path, 'manifest.json'));
          if (await manifestFile.exists()) {
            try {
              final content = await manifestFile.readAsString();
              final json = jsonDecode(content) as Map<String, dynamic>;
              final manifest = ExtensionManifest.fromJson(
                json, 
                installPath: entity.path,
              );
              final formatProblem =
                  ExtensionSupport.manifestFormatProblem(manifest);
              if (formatProblem != null) {
                debugPrint('LocalExtensionRegistry: skipped — $formatProblem');
                skipped.add('${p.basename(entity.path)}: $formatProblem');
                continue;
              }
              final violations = SandboxPolicy.validate(manifest);
              if (violations.isNotEmpty) {
                debugPrint(
                  'LocalExtensionRegistry: skipped "${manifest.id}" — '
                  'sandbox policy violations: ${violations.join(' ')}',
                );
                skipped.add(
                  '"${manifest.id}" — sandbox policy: ${violations.join(' ')}',
                );
                continue;
              }
              loadedManifests.add(manifest);
            } catch (e) {
              debugPrint(
                'LocalExtensionRegistry: invalid manifest in ${entity.path} ($e)',
              );
              skipped.add('${p.basename(entity.path)}: invalid manifest ($e)');
            }
          }
        }
      }
    }
    
    _manifests = loadedManifests;
    _loaded = true;
    ExtensionCommandSync.instance.sync(_manifests);
    return manifests;
  }
}
