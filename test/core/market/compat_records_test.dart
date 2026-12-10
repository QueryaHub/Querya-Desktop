import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:querya_desktop/core/market/compat_records.dart';

final _compatJson = jsonEncode({
  'extensions': {
    'queryahub.clickhouse-driver': {'0.4.19': 'pass', '0.5.0': 'pass'},
    'querya.hello-panel': {'0.5.0': 'fail', '0.4.19': 'untested'},
  },
  'hosts': ['0.4.19', '0.5.0'],
  'schema': 1,
});

void main() {
  group('CompatRecords', () {
    test('parses verdicts and answers verdictOf', () {
      final records = CompatRecords.fromJson(
          jsonDecode(_compatJson) as Map<String, dynamic>);
      expect(records.hosts, ['0.4.19', '0.5.0']);
      expect(records.schema, 1);
      expect(records.verdictOf('queryahub.clickhouse-driver', '0.5.0'),
          CompatVerdict.pass);
      expect(
          records.verdictOf('querya.hello-panel', '0.5.0'), CompatVerdict.fail);
      expect(records.verdictOf('querya.hello-panel', '0.4.19'),
          CompatVerdict.untested);
      // Unknown extension / unknown host: no record — the badge hides.
      expect(records.verdictOf('querya.nope', '0.5.0'), isNull);
      expect(records.verdictOf('querya.hello-panel', '9.9.9'), isNull);
    });

    test('a malformed document degrades to empty, never throws', () {
      final records =
          CompatRecords.fromJson({'schema': 'one', 'extensions': 42});
      expect(records.schema, -1);
      expect(records.byExtension, isEmpty);
    });
  });

  group('CompatRepository', () {
    test('caches within the TTL — one fetch', () async {
      var calls = 0;
      final repo = CompatRepository(
        client: MockClient((request) async {
          calls++;
          return http.Response(_compatJson, 200);
        }),
      );
      final first = await repo.load();
      final second = await repo.load();
      expect(calls, 1, reason: 'the TTL cache served the second load');
      expect(first, same(second));
      expect(first?.verdictOf('queryahub.clickhouse-driver', '0.5.0'),
          CompatVerdict.pass);
    });

    test('a failed refresh keeps the last good copy', () async {
      var fail = false;
      // cacheTtl zero forces every load to re-fetch — the 500 then
      // exercises the last-good-copy fallback.
      final repo = CompatRepository(
        cacheTtl: Duration.zero,
        client: MockClient((request) async {
          if (fail) return http.Response('boom', 500);
          return http.Response(_compatJson, 200);
        }),
      );
      expect(await repo.load(), isNotNull);
      fail = true;
      final second = await repo.load();
      expect(second, isNotNull, reason: 'the last good copy survived the 500');
    });

    test('offline from the start yields null, not a throw', () async {
      final repo = CompatRepository(
        client:
            MockClient((request) async => throw http.ClientException('down')),
      );
      expect(await repo.load(), isNull);
    });
  });

  group('compatLabel', () {
    test('names the verdict and the host', () {
      expect(compatLabel(CompatVerdict.pass, '0.5.0'), 'Tested on 0.5.0');
      expect(
        compatLabel(CompatVerdict.fail, '0.5.0'),
        'Tested on 0.5.0 — failed',
      );
      expect(compatLabel(CompatVerdict.untested, '0.5.0'), 'Untested');
    });
  });
}
