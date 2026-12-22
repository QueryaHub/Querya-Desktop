import 'package:flutter_test/flutter_test.dart';
import 'package:querya_desktop/features/sqlite/sqlite_overview_tab.dart';

void main() {
  group('formatPagesValue (#2769)', () {
    test('zero values read as two separate quantities', () {
      expect(
        formatPagesValue(0, 0),
        '0 pages · 0 B page size',
      );
    });

    test('nonzero values keep their own units', () {
      expect(
        formatPagesValue(42, 4096),
        '42 pages · 4.00 KB page size',
      );
    });

    test('singular page for count of one', () {
      expect(
        formatPagesValue(1, 512),
        '1 page · 512 B page size',
      );
    });
  });
}
