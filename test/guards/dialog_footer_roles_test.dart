import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

/// #1441 (epic #1331): every dialog footer is a `QueryaDialogActions` —
/// `[ Cancel/Close ghost ] [ secondary… ] [ ONE primary / destructive ]`,
/// `lg`, 8 apart. The widget itself asserts the single main action in debug;
/// these guards keep the migration done over the dialog list.
void main() {
  // Dialogs whose buttons are not a footer (header, toolbar, or no dialog).
  const noFooter = {
    'lib/features/extensions/presentation/pages/extension_manager_dialog.dart':
        'Close is a header button; the tabs carry inline actions',
    'lib/features/recovery/querya_startup_recovery_app.dart':
        'Startup recovery screen, not a dialog',
  };

  List<File> dialogFiles() => [
        for (final e in Directory('lib').listSync(recursive: true))
          if (e is File &&
              e.path.endsWith('.dart') &&
              (e.readAsStringSync().contains('QueryaDialogCard(') ||
                  e.readAsStringSync().contains('QueryaModalDialog(')))
            e,
      ]..sort((a, b) => a.path.compareTo(b.path));

  String norm(File f) => f.path.replaceAll(r'\', '/');

  test('every dialog builds its footer with QueryaDialogActions', () {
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
    // of main-button literals must not exceed the footer count. `extraMains`
    // below render an either/or main inside ONE footer or keep a main
    // outside any footer.
    const extraMains = {
      'lib/shared/widgets/querya_modal_dialog.dart':
          'QueryaConfirmDialog: primary or destructive, never both',
      'lib/features/workspace/grid_cell_popover_inspector.dart':
          'Save to DB / Apply either/or in one popover footer',
      'lib/features/updater/update_dialog.dart':
          'Download / Copy command / Open release page either/or per phase',
      'lib/features/mongodb/mongo_aggregation_workspace.dart':
          'Run Pipeline is an inline toolbar action, not a footer button',
      'lib/features/redis/editors/redis_list_editor.dart':
          'RPUSH is an inline editor action; the footer main is Save',
      'lib/features/workspace/table_view_staging.dart':
          'The edit toolbar Done is an inline action; footers carry '
          'Discard and OK',
    };
    final mains = RegExp(r'QueryaButton\.(primary|destructive)\(');
    final footers = RegExp(r'QueryaDialogActions\(');
    for (final f in dialogFiles()) {
      final path = norm(f);
      final src = f.readAsStringSync();
      if (extraMains.containsKey(path) || noFooter.containsKey(path)) continue;
      final mainCount = mains.allMatches(src).length;
      final footerCount = footers.allMatches(src).length;
      expect(
        mainCount,
        lessThanOrEqualTo(footerCount),
        reason: '$path: $mainCount primary/destructive buttons across '
            '$footerCount footers — at most one main action per dialog '
            'footer. Mains outside a footer or either/or: list the file in '
            'extraMains with a reason.',
      );
    }
  });
}
