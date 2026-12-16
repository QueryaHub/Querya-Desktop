import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

/// #1441 (epic #1331): every dialog footer is a `QueryaDialogActions` —
/// `[ Cancel/Close ghost ] [ secondary… ] [ ONE primary / destructive ]`,
/// `lg`, 8 apart. The widget itself asserts the single main action in debug;
/// these guards keep the migration done over the dialog list.
void main() {
  List<File> dialogFiles() => [
        for (final e in Directory('lib').listSync(recursive: true))
          if (e is File &&
              e.path.endsWith('.dart') &&
              (e.readAsStringSync().contains('QueryaDialogCard(') ||
                  e.readAsStringSync().contains('QueryaModalDialog(')))
            e,
      ]..sort();

  String norm(File f) => f.path.replaceAll(r'\', '/');

  test('every dialog builds its footer with QueryaDialogActions', () {
    // Dialogs whose buttons are not a footer (header or toolbar only).
    const noFooter = {
      'lib/features/extensions/presentation/pages/extension_manager_dialog.dart':
          'Close is a header button; the tabs carry inline actions',
    };
    final withButtons = RegExp(
      r'QueryaButton\.(ghost|primary|destructive|secondary)\(',
    );
    final offenders = <String>[];
    for (final f in dialogFiles()) {
      final path = norm(f);
      final src = f.readAsStringSync();
      if (!withButtons.hasMatch(src)) continue;
      if (src.contains('QueryaDialogActions(')) continue;
      if (noFooter.containsKey(path)) continue;
      offenders.add(path);
    }

    expect(
      offenders,
      isEmpty,
      reason: 'Hand-built dialog footers in $offenders: move them to a '
          'QueryaDialogActions (order, lg, spacing 8, single main action).',
    );
  });

  test('each dialog footer has at most one primary / destructive', () {
    // A file may hold several footers (phases, confirm dialogs); the count
    // of main-button literals must not exceed the footer count. Entries
    // below render an either/or main inside ONE footer.
    const eitherOrMain = {
      'lib/shared/widgets/querya_modal_dialog.dart':
          'QueryaConfirmDialog: primary or destructive, never both',
      'lib/features/workspace/grid_cell_popover_inspector.dart':
          'Save to DB / Apply either/or in one popover footer',
      'lib/features/updater/update_dialog.dart':
          'Download / Copy command / Open release page either/or per phase',
    };
    final mains = RegExp(r'QueryaButton\.(primary|destructive)\(');
    final footers = RegExp(r'QueryaDialogActions\(');
    for (final f in dialogFiles()) {
      final path = norm(f);
      final src = f.readAsStringSync();
      if (eitherOrMain.containsKey(path)) continue;
      final mainCount = mains.allMatches(src).length;
      final footerCount = footers.allMatches(src).length;
      expect(
        mainCount,
        lessThanOrEqualTo(footerCount),
        reason: '$path: $mainCount primary/destructive buttons across '
            '$footerCount footers — at most one main action per dialog '
            'footer. Either/or mains: list the file in eitherOrMain with a '
            'reason.',
      );
    }
  });
}
