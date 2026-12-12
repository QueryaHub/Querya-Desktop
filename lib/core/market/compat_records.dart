/// Test-compatibility records — the registry's fourth versioning layer
/// (#2306): `compat.json`, published by the extensions-repo release hooks,
/// lists per extension × per Querya host version whether the test harness
/// passed it. The app never read it; the marketplace now shows the verdict.
library;

import 'dart:convert';
import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;

/// What the test harness concluded for one extension × host pair.
enum CompatVerdict {
  /// The suite ran and passed on this host version.
  pass,

  /// The suite ran and failed.
  fail,

  /// The suite ran but recorded nothing conclusive.
  untested,
}

/// `compat.json` — `{extensions: {id: {hostVersion: verdict}}, hosts, schema}`.
final class CompatRecords {
  const CompatRecords({
    required this.byExtension,
    required this.hosts,
    required this.schema,
  });

  factory CompatRecords.fromJson(Map<String, dynamic> json) {
    final schema = json['schema'];
    final extensions = json['extensions'];
    final hosts = json['hosts'];
    final byExtension = <String, Map<String, String>>{};
    if (extensions is Map) {
      extensions.forEach((Object? id, Object? perHost) {
        if (id is! String || perHost is! Map) return;
        final verdicts = <String, String>{};
        perHost.forEach((Object? host, Object? verdict) {
          if (host is String && verdict is String) {
            verdicts[host] = verdict;
          }
        });
        byExtension[id] = verdicts;
      });
    }
    return CompatRecords(
      byExtension: byExtension,
      hosts: [
        if (hosts is List)
          for (final h in hosts)
            if (h is String) h,
      ],
      schema: schema is int ? schema : -1,
    );
  }

  final Map<String, Map<String, String>> byExtension;
  final List<String> hosts;
  final int schema;

  /// The verdict for one extension on [hostVersion], or null when the
  /// records carry nothing about it.
  CompatVerdict? verdictOf(String extensionId, String hostVersion) {
    return switch (byExtension[extensionId]?[hostVersion]) {
      'pass' => CompatVerdict.pass,
      'fail' => CompatVerdict.fail,
      'untested' => CompatVerdict.untested,
      _ => null,
    };
  }
}

/// Reads `compat.json` with a TTL cache. Every failure degrades to the
/// last good copy, then to null — the badge hides, the marketplace lives
/// (a test record is metadata, not a dependency).
final class CompatRepository {
  CompatRepository({
    String? url,
    http.Client? client,
    this.cacheTtl = const Duration(hours: 6),
    DateTime Function()? now,
  })  : _url = url ?? defaultUrl,
        _client = client ?? http.Client(),
        _now = now ?? DateTime.now;

  static const defaultUrl =
      'https://queryahub.github.io/extensions/compat.json';

  static CompatRepository? _instance;

  /// The process-wide repository (the dialog reads through it).
  static CompatRepository get instance => _instance ??= CompatRepository();

  static set instance(CompatRepository repo) => _instance = repo;

  final String _url;
  final http.Client _client;
  final Duration cacheTtl;
  final DateTime Function() _now;

  CompatRecords? _cache;
  DateTime? _cachedAt;

  Future<CompatRecords?> load() async {
    final cached = _cache;
    final at = _cachedAt;
    if (cached != null && at != null && _now().difference(at) < cacheTtl) {
      return cached;
    }
    try {
      final response = await _client
          .get(Uri.parse(_url))
          .timeout(const Duration(seconds: 10));
      if (response.statusCode != 200) return cached;
      final decoded = jsonDecode(response.body);
      if (decoded is! Map<String, dynamic>) return cached;
      _cache = CompatRecords.fromJson(decoded);
      _cachedAt = _now();
      return _cache;
    } catch (e) {
      debugPrint('CompatRepository: keeping the last good copy: $e');
      return cached;
    }
  }
}

/// The card label for a verdict — «протестировано на X» / «не тестировалось».
String compatLabel(CompatVerdict verdict, String hostVersion) {
  return switch (verdict) {
    CompatVerdict.pass => 'Tested on $hostVersion',
    CompatVerdict.fail => 'Tested on $hostVersion — failed',
    CompatVerdict.untested => 'Untested',
  };
}
