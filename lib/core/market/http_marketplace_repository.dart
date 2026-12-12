import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:isolate';
import 'package:archive/archive.dart';
import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:path/path.dart' as p;
import 'package:querya_desktop/core/extensions/extension_driver_session.dart';
import 'package:querya_desktop/core/extensions/extension_support.dart';
import 'package:querya_desktop/core/extensions/extension_paths.dart';
import 'package:querya_desktop/core/extensions/sandbox/sandbox_policy.dart';
import 'package:querya_desktop/core/extensions/local_extension_installer.dart';
import 'package:querya_desktop/core/extensions/local_extension_registry.dart';
import 'package:querya_desktop/core/extensions/models/extension_manifest.dart';
import 'package:querya_desktop/core/extensions/models/extension_type.dart';
import 'package:querya_desktop/core/security/safe_zip_extractor.dart';
import 'package:querya_desktop/core/updater/sha256_checksums.dart';
import 'marketplace_download_policy.dart';
import 'marketplace_repository.dart';

/// HTTP implementation of [MarketplaceRepository] connecting to MarketApi backend.
///
/// Implements secure downloading with SHA256 checksum verification and safe
/// archive extraction preventing Path Traversal and Zip Bomb vulnerabilities (Issue #242).
class HttpMarketplaceRepository implements MarketplaceRepository {
  // The HTTP catalog parses no index — the fan-out stats stay null
  // (#2305's default, made explicit: `implements` does not inherit bodies).
  @override
  IndexParseStats? get lastParseStats => null;

  HttpMarketplaceRepository({
    this.baseUrl = 'http://localhost:8000/api/v1',
    http.Client? client,
    Iterable<String> extraTrustedDownloadHosts = const [],
    bool allowLocalhostInDebug = kDebugMode,
  })  : _client = client ?? http.Client(),
        _allowLocalhostInDebug = allowLocalhostInDebug,
        _trustedDownloadHosts = MarketplaceDownloadPolicy.trustedHostsFor(
          apiBaseUrl: baseUrl,
          extraTrustedHosts: extraTrustedDownloadHosts,
        ) {
    _validateApiBaseUrl();
  }

  final String baseUrl;
  final http.Client _client;
  final bool _allowLocalhostInDebug;
  final Set<String> _trustedDownloadHosts;

  void _validateApiBaseUrl() {
    if (!MarketplaceDownloadPolicy.isAllowedApiBaseUrl(
      baseUrl,
      allowLocalhostInDebug: _allowLocalhostInDebug,
    )) {
      throw MarketplaceException(
        'Marketplace API base URL is not allowed: $baseUrl',
      );
    }
  }

  void _validateDownloadUrl(Uri uri) {
    if (!MarketplaceDownloadPolicy.isAllowedDownloadUrl(
      uri,
      trustedHosts: _trustedDownloadHosts,
      allowLocalhostInDebug: _allowLocalhostInDebug,
    )) {
      throw MarketplaceException('Download URL is not allowed: $uri');
    }
  }

  @override
  Future<List<ExtensionManifest>> getTrending({ExtensionType? type}) async {
    _validateApiBaseUrl();
    final uri = Uri.parse('$baseUrl/extensions/trending').replace(
      queryParameters: type != null ? {'type': type.value} : null,
    );
    final response =
        await _client.get(uri).timeout(const Duration(seconds: 15));
    if (response.statusCode != 200) {
      throw MarketplaceException(
          'Failed to load trending extensions (HTTP ${response.statusCode})');
    }
    final body = response.body;
    final List<dynamic> data =
        await Isolate.run(() => jsonDecode(body)) as List<dynamic>;
    return data
        .map((json) => ExtensionManifest.fromJson(json as Map<String, dynamic>))
        .toList();
  }

  @override
  Future<List<ExtensionManifest>> search(String query,
      {ExtensionType? type}) async {
    _validateApiBaseUrl();
    final uri = Uri.parse('$baseUrl/extensions/search').replace(
      queryParameters: {
        'q': query.trim(),
        if (type != null) 'type': type.value,
      },
    );
    final response =
        await _client.get(uri).timeout(const Duration(seconds: 15));
    if (response.statusCode != 200) {
      throw MarketplaceException('Search failed (HTTP ${response.statusCode})');
    }
    final body = response.body;
    final List<dynamic> data =
        await Isolate.run(() => jsonDecode(body)) as List<dynamic>;
    return data
        .map((json) => ExtensionManifest.fromJson(json as Map<String, dynamic>))
        .toList();
  }

  @override
  Future<File> download(String url, {void Function(double)? onProgress}) async {
    final uri = Uri.tryParse(url);
    if (uri == null) {
      throw MarketplaceException('Invalid download URL: $url');
    }
    _validateDownloadUrl(uri);

    // #2306: one transient network blip must not fail an install — two
    // attempts with a short backoff, then the last error (clearly worded).
    Object? lastError;
    for (var attempt = 0; attempt < _downloadAttempts; attempt++) {
      if (attempt > 0) {
        await Future<void>.delayed(const Duration(seconds: 1));
      }
      try {
        return await _downloadOnce(uri, onProgress: onProgress);
      } catch (e) {
        lastError = e;
      }
    }
    throw MarketplaceException(
      'Could not download the extension archive — offline? (Reinstalling a '
      'version already cached needs no network.) The last error: $lastError',
    );
  }

  /// Two attempts for the transient class (#2306); the constant exists so
  /// a test can pin the behaviour.
  static const int _downloadAttempts = 2;

  Future<File> _downloadOnce(
    Uri uri, {
    void Function(double)? onProgress,
  }) async {
    final request = http.Request('GET', uri);
    final response =
        await _client.send(request).timeout(const Duration(seconds: 30));
    if (response.statusCode != 200) {
      throw MarketplaceException(
          'Download failed with HTTP status ${response.statusCode}');
    }

    final contentLength = response.contentLength ?? 0;
    int received = 0;

    final tmpDir = Directory.systemTemp;
    final file = File(p.join(tmpDir.path,
        'querya_ext_${DateTime.now().millisecondsSinceEpoch}.zip'));
    final sink = file.openWrite();

    try {
      await response.stream.forEach((chunk) {
        sink.add(chunk);
        received += chunk.length;
        if (contentLength > 0 && onProgress != null) {
          onProgress(received / contentLength);
        }
      });
    } finally {
      await sink.close();
    }

    if (onProgress != null && contentLength == 0) {
      onProgress(1.0);
    }

    return file;
  }

  @override
  Future<void> install(
    ExtensionManifest manifest, {
    void Function(double)? onProgress,
  }) async {
    if (ExtensionSupport.isPreviewOnlyManifest(manifest)) {
      throw MarketplaceException(ExtensionSupport.databaseDriverPreviewNotice);
    }

    final formatProblem = ExtensionSupport.manifestFormatProblem(manifest);
    if (formatProblem != null) throw MarketplaceException(formatProblem);

    final sandboxViolations = SandboxPolicy.validate(manifest);
    if (sandboxViolations.isNotEmpty) {
      throw MarketplaceException(
        'Extension "${manifest.id}" requests sandbox permissions beyond the '
        'security policy: ${sandboxViolations.join(' ')}',
      );
    }

    final downloadUrl = manifest.downloadUrl;
    if (downloadUrl == null || downloadUrl.trim().isEmpty) {
      throw MarketplaceException('Extension manifest is missing downloadUrl');
    }

    // Step 1: Archive — CACHE FIRST (#2306): reinstalling the same
    // version works offline; the download itself retries on a blip.
    final cacheFile = await _archiveCacheFile(downloadUrl);
    final hasCached = cacheFile != null &&
        await cacheFile.exists() &&
        await cacheFile.length() > 0;
    File archiveFile;
    File? tempDownload;
    Future<File> fetch() async {
      final file = await download(
        downloadUrl,
        onProgress: (p) => onProgress?.call(p * 0.8),
      );
      tempDownload = file;
      return file;
    }

    if (hasCached) {
      archiveFile = cacheFile;
      // No download phase — jump to verification.
      onProgress?.call(0.8);
    } else {
      archiveFile = await fetch();
    }

    try {
      // Step 2: SHA-256 Integrity Verification (stream — no full-buffer hash)
      final expectedSha256 = manifest.sha256Checksum?.trim().toLowerCase();
      if (expectedSha256 == null || expectedSha256.isEmpty) {
        throw MarketplaceException(
          'Extension manifest is missing SHA256 checksum for "${manifest.id}". '
          'Installation aborted.',
        );
      }

      try {
        await SafeZipExtractor.ensureCompressedSizeAllowed(archiveFile);
      } on SafeZipException catch (error) {
        throw MarketplaceException(error.message);
      }

      var actualSha256 = (await sha256HexOfFile(archiveFile)).toLowerCase();
      if (actualSha256 != expectedSha256 && identical(archiveFile, cacheFile)) {
        // A stale cache entry lied about this URL — drop it and
        // re-download ONCE; the mismatch was the cache's, not the URL's.
        // A fresh download that mismatches is a real failure (#2306).
        final stale = cacheFile!;
        if (await stale.exists()) await stale.delete();
        archiveFile = await fetch();
        actualSha256 = (await sha256HexOfFile(archiveFile)).toLowerCase();
      }
      if (actualSha256 != expectedSha256) {
        throw MarketplaceException(
          'SHA256 checksum mismatch for "${manifest.id}". '
          'Expected: $expectedSha256, Actual: $actualSha256. Installation aborted.',
        );
      }

      // Promote the VERIFIED archive into the cache (#2306): the next
      // install of this version needs no network.
      final promoted = tempDownload;
      if (promoted != null && cacheFile != null) {
        await promoted.copy(cacheFile.path);
      }

      onProgress?.call(0.85);

      // Step 3: Safe Archive Extraction (file-stream decode + path/zip-bomb limits)
      final Archive archive;
      try {
        archive = await SafeZipExtractor.readAndDecodeFile(archiveFile);
      } on SafeZipException catch (error) {
        throw MarketplaceException(error.message);
      }

      // Steps 4-5: extract aside, validate, swap in, write manifest.json and
      // reload the registry. Same path as local installs, so a failed upgrade
      // keeps the working version and removed files do not linger (#1562).
      await LocalExtensionInstaller().installArchive(
        archive: archive,
        manifest: manifest,
        onProgress: (value) => onProgress?.call(0.85 + value * 0.15),
      );
    } finally {
      // The cache copy SURVIVES (#2306) — only the temp download goes.
      final leftover = tempDownload;
      if (leftover != null && await leftover.exists()) {
        await leftover.delete();
      }
    }
  }

  /// The per-URL archive cache (#2306): `<extensions>/../archive_cache/`
  /// holding the `<basename>` of the URL. Best-effort — a filesystem
  /// hiccup degrades to download-every-time, never a failed install.
  Future<File?> _archiveCacheFile(String url) async {
    try {
      final extensionsDir = await ExtensionPaths.extensionsDirectory();
      final dir = Directory(
        p.join(extensionsDir.parent.path, 'archive_cache'),
      );
      if (!await dir.exists()) {
        await dir.create(recursive: true);
      }
      final segments = Uri.tryParse(url)?.pathSegments ?? const <String>[];
      final base = segments.isEmpty ? 'archive.zip' : segments.last;
      return File(p.join(dir.path, base));
    } catch (_) {
      return null;
    }
  }

  @override
  Future<void> uninstall(String extensionId) async {
    // A running driver process for this extension holds its executable/DLL
    // open; on Windows that mandatory lock makes the delete below fail with
    // Access is denied (#891). Stop every live session first.
    await ExtensionDriverSession.instance.stopAllForExtension(extensionId);

    final manifest = LocalExtensionRegistry.instance.manifests
        .where((e) => e.id == extensionId)
        .firstOrNull;

    if (manifest != null && manifest.installPath != null) {
      final extDir = Directory(manifest.installPath!);
      if (await extDir.exists()) {
        await extDir.delete(recursive: true);
      }
    } else {
      final dir = await ExtensionPaths.extensionsDirectory();
      final extDir = ExtensionPaths.extensionDirectory(dir, extensionId);
      if (await extDir.exists()) {
        await extDir.delete(recursive: true);
      }
    }

    await LocalExtensionRegistry.instance.reload();
  }
}
