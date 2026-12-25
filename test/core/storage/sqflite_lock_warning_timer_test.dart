import 'dart:async';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:querya_desktop/core/storage/local_db.dart';

import '../../support/local_db_test_support.dart';

/// Concurrent sqflite calls queue behind the database lock, and every queued
/// call arms a 10 s lock-warning timer (sqflite_common's `txnSynchronized`).
/// A test that ends while calls are still queued fails the teardown with
/// "A Timer is still pending" — on a loaded CI runner that is the normal
/// case, so `flutter_test_config.dart` silences the warning. This pins the
/// fixture: it ends with three reads unawaited and no drain.
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Directory tempDir;

  setUpAll(() async {
    tempDir = await initTestLocalDb('sqflite_lock_timer_');
  });
  tearDownAll(() => disposeTestLocalDb(tempDir));

  testWidgets(
    'unawaited concurrent reads leave no pending lock-warning timer',
    (tester) async {
      unawaited(LocalDb.instance.getAppSetting('lock_timer_a'));
      unawaited(LocalDb.instance.getAppSetting('lock_timer_b'));
      unawaited(LocalDb.instance.getAppSetting('lock_timer_c'));
    },
    timeout: const Timeout(Duration(seconds: 60)),
  );
}
