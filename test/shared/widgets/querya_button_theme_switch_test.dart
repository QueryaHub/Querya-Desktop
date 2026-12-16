import 'package:flutter/material.dart' as material;
import 'package:flutter_test/flutter_test.dart';
import 'package:querya_desktop/core/theme/querya_theme.dart';
import 'package:querya_desktop/core/theme/querya_theme_scope.dart';
import 'package:querya_desktop/core/theme/querya_ui_colors.dart';
import 'package:querya_desktop/core/theme/querya_workbench_theme.dart';
import 'package:querya_desktop/shared/widgets/querya_button.dart';

import '../../support/querya_theme_test_shell.dart';

/// #1043's approach for the button family (#1340): switching the theme at
/// runtime recolours every variant, with no frame left in the old colours.
void main() {
  late QueryaWorkbenchTheme workbench;
  late QueryaUiColors scheme;

  void _noop() {}

  material.Widget _buttonSample() => material.Column(
        children: [
          QueryaButton.primary(
            key: const material.ValueKey('primary'),
            label: 'Save',
            onPressed: _noop,
          ),
          QueryaButton.secondary(
            key: const material.ValueKey('secondary'),
            label: 'Explain',
            onPressed: _noop,
          ),
          QueryaButton.ghost(
            key: const material.ValueKey('ghost'),
            label: 'Cancel',
            onPressed: _noop,
          ),
          QueryaButton.destructive(
            key: const material.ValueKey('destructive'),
            label: 'Delete',
            onPressed: _noop,
          ),
          QueryaButton.icon(
            key: const material.ValueKey('icon'),
            icon: material.Icons.refresh,
            tooltip: 'Refresh',
            onPressed: _noop,
          ),
        ],
      );

  Future<void> pumpButtons(WidgetTester tester, QueryaTheme theme) async {
    await tester.pumpWidget(
      queryaThemeTestShell(
        data: theme,
        child: material.Center(
          child: material.Builder(
            builder: (context) {
              workbench = context.workbench;
              scheme = context.colors;
              return _buttonSample();
            },
          ),
        ),
      ),
    );
    // One frame. The test shell hands the theme to a plain QueryaThemeScope,
    // so the first frame after a switch already carries the new colours:
    // there is no cross-fade to wait through.
    await tester.pump();
  }

  material.AnimatedContainer container(WidgetTester tester, String key) =>
      tester.widget<material.AnimatedContainer>(
        find.descendant(
          of: find.byKey(material.ValueKey(key)),
          matching: find.byType(material.AnimatedContainer),
        ),
      );

  material.Color backgroundColor(WidgetTester tester, String key) =>
      (container(tester, key).decoration! as material.BoxDecoration).color!;

  material.Color? textColor(WidgetTester tester, String text) =>
      tester.widget<material.Text>(find.text(text)).style?.color;

  material.Color iconColor(WidgetTester tester) => tester
      .widget<material.Icon>(
        find.descendant(
          of: find.byKey(const material.ValueKey('icon')),
          matching: find.byType(material.Icon),
        ),
      )
      .color!;

  /// Asserts every variant uses the colours of the active theme.
  void expectThemed(WidgetTester tester) {
    expect(backgroundColor(tester, 'primary'), workbench.accent,
        reason: 'primary fill');
    expect(textColor(tester, 'Save'), workbench.onAccent,
        reason: 'primary label');
    expect(backgroundColor(tester, 'destructive'), workbench.destructive,
        reason: 'destructive fill');

    final border =
        (container(tester, 'secondary').decoration! as material.BoxDecoration)
            .border! as material.Border;
    expect(border.top.color, workbench.borderSubtle,
        reason: 'secondary border');

    expect(textColor(tester, 'Cancel'), scheme.foreground,
        reason: 'ghost label');
    expect(textColor(tester, 'Explain'), scheme.foreground,
        reason: 'secondary label');
    expect(iconColor(tester), scheme.foreground, reason: 'icon button');
  }

  group('the button family follows the active theme', () {
    testWidgets('dark theme', (tester) async {
      await pumpButtons(tester, QueryaTheme.darkDefault);
      expectThemed(tester);
    });

    testWidgets('light theme', (tester) async {
      await pumpButtons(tester, QueryaTheme.lightDefault);
      expectThemed(tester);
    });

    testWidgets(
        'switching dark -> light recolours every variant on the '
        'first frame', (tester) async {
      await pumpButtons(tester, QueryaTheme.darkDefault);
      expectThemed(tester);
      final darkAccent = workbench.accent;

      await pumpButtons(tester, QueryaTheme.lightDefault);

      expect(workbench.accent, isNot(darkAccent), reason: 'themes differ');
      expectThemed(tester);
      // No frame in the old colours: the first frame is already the light
      // accent, and no variant kept its dark fill.
      expect(
        backgroundColor(tester, 'primary'),
        QueryaTheme.lightDefault.workbench.accent,
      );
      expect(
        backgroundColor(tester, 'destructive'),
        QueryaTheme.lightDefault.workbench.destructive,
      );
      expect(tester.takeException(), isNull);
    });

    testWidgets('switching light -> dark and back is stable', (tester) async {
      await pumpButtons(tester, QueryaTheme.lightDefault);
      await pumpButtons(tester, QueryaTheme.darkDefault);
      expectThemed(tester);
      expect(
        backgroundColor(tester, 'primary'),
        QueryaTheme.darkDefault.workbench.accent,
      );

      await pumpButtons(tester, QueryaTheme.lightDefault);
      expectThemed(tester);
      expect(tester.takeException(), isNull);
    });
  });
}
