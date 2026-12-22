import 'package:flutter/material.dart' as material;
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:querya_desktop/core/theme/querya_theme_scope.dart';
import 'package:querya_desktop/core/theme/querya_workbench_theme.dart';
import 'package:querya_desktop/core/ui/querya_control_tokens.dart';
import 'package:querya_desktop/shared/widgets/querya_action_menu.dart'
    show QueryaActionMenuItem;
import 'package:querya_desktop/shared/widgets/querya_button.dart';
import 'package:querya_desktop/shared/widgets/querya_menu_button.dart';
import 'package:querya_desktop/shared/widgets/querya_split_button.dart';

import '../../support/querya_theme_test_shell.dart';

const _items = [
  QueryaActionMenuItem<String>(value: 'svg', label: 'SVG'),
  QueryaActionMenuItem<String>(value: 'png', label: 'PNG'),
];

material.Widget _shell(material.Widget child) => queryaThemeTestShell(
      child: material.Center(
          child: material.Row(
        mainAxisSize: material.MainAxisSize.min,
        children: [child],
      )),
    );

QueryaWorkbenchTheme? workbench;

/// [_shell] with the active workbench tokens captured for the tests.
material.Widget _captureShell(material.Widget child) => queryaThemeTestShell(
      child: material.Center(
        child: material.Builder(
          builder: (context) {
            workbench = context.workbench;
            return child;
          },
        ),
      ),
    );

void main() {
  group('QueryaMenuButton', () {
    testWidgets('opens its menu and reports the picked value', (tester) async {
      String? picked;
      await tester.pumpWidget(
        _shell(
          QueryaMenuButton<String>(
            label: 'Export',
            items: _items,
            onSelected: (v) => picked = v,
          ),
        ),
      );

      expect(find.text('SVG'), findsNothing);

      await tester.tap(find.text('Export'));
      await tester.pumpAndSettle();
      expect(find.text('SVG'), findsOneWidget);
      expect(find.text('PNG'), findsOneWidget);

      await tester.tap(find.text('PNG'));
      await tester.pumpAndSettle();

      expect(picked, 'png');
      expect(find.text('SVG'), findsNothing);
    });

    testWidgets('is as tall as a QueryaButton of the same size',
        (tester) async {
      await tester.pumpWidget(
        _shell(
          QueryaMenuButton<String>(
            label: 'Export',
            items: _items,
            onSelected: (_) {},
            size: QueryaControlSize.md,
          ),
        ),
      );

      expect(
        tester.getSize(find.byType(QueryaButton)).height,
        QueryaControlSize.md.height,
      );
    });

    testWidgets('a disabled menu button does not open', (tester) async {
      await tester.pumpWidget(
        _shell(
          QueryaMenuButton<String>(
            label: 'Export',
            items: _items,
            onSelected: (_) {},
            enabled: false,
          ),
        ),
      );

      await tester.tap(find.text('Export'));
      await tester.pumpAndSettle();

      expect(find.text('SVG'), findsNothing);
    });

    testWidgets('Enter on the focused button opens the menu', (tester) async {
      await tester.pumpWidget(
        _shell(
          QueryaMenuButton<String>(
            label: 'Export',
            items: _items,
            onSelected: (_) {},
          ),
        ),
      );
      // Tab moves focus to the trigger.
      await tester.sendKeyEvent(LogicalKeyboardKey.tab);
      await tester.pump();
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pumpAndSettle();

      expect(find.text('SVG'), findsOneWidget);
    });
  });

  group('QueryaSplitButton', () {
    testWidgets('the main half runs the action', (tester) async {
      var runs = 0;
      await tester.pumpWidget(
        _shell(
          QueryaSplitButton<String>(
            label: 'Execute',
            onPressed: () => runs++,
            items: _items,
            onSelected: (_) {},
          ),
        ),
      );

      await tester.tap(find.text('Execute'));
      await tester.pump();

      expect(runs, 1);
    });

    testWidgets('the chevron half opens the menu and picks', (tester) async {
      var runs = 0;
      String? picked;
      await tester.pumpWidget(
        _shell(
          QueryaSplitButton<String>(
            label: 'Execute',
            onPressed: () => runs++,
            items: _items,
            onSelected: (v) => picked = v,
          ),
        ),
      );

      await tester.tap(find.byTooltip('More actions'));
      await tester.pumpAndSettle();
      expect(find.text('SVG'), findsOneWidget);

      await tester.tap(find.text('SVG'));
      await tester.pumpAndSettle();

      expect(picked, 'svg');
      expect(runs, 0);
    });

    testWidgets('both halves have the height of the control size',
        (tester) async {
      await tester.pumpWidget(
        _shell(
          QueryaSplitButton<String>(
            label: 'Execute',
            onPressed: () {},
            items: _items,
            onSelected: (_) {},
            size: QueryaControlSize.md,
          ),
        ),
      );

      final halves = find.byType(QueryaButton);
      expect(halves, findsNWidgets(2));
      for (final half in halves.evaluate()) {
        expect(
          tester.getSize(find.byWidget(half.widget)).height,
          QueryaControlSize.md.height,
        );
      }
      expect(
        tester.getSize(find.byType(QueryaSplitButton<String>)).height,
        QueryaControlSize.md.height,
      );
    });

    testWidgets('loading disables the main half and the menu', (tester) async {
      var runs = 0;
      await tester.pumpWidget(
        _shell(
          QueryaSplitButton<String>(
            label: 'Execute',
            loading: true,
            onPressed: () => runs++,
            items: _items,
            onSelected: (_) {},
          ),
        ),
      );

      await tester.tap(find.byType(QueryaButton).first);
      await tester.pump();
      await tester.tap(find.byTooltip('More actions'));
      // The loading spinner animates forever: pump a frame, do not settle.
      await tester.pump(const Duration(milliseconds: 100));

      expect(runs, 0);
      expect(find.text('SVG'), findsNothing);
    });

    testWidgets('no gap between the halves except the 1 px divider',
        (tester) async {
      await tester.pumpWidget(
        _shell(
          QueryaSplitButton<String>(
            label: 'Execute',
            onPressed: () {},
            items: _items,
            onSelected: (_) {},
          ),
        ),
      );

      final halves = find.byType(QueryaButton);
      final left = tester.getRect(halves.at(0));
      final right = tester.getRect(halves.at(1));

      expect(right.left - left.right, 1);
    });
  });

  group('one height and one border (#1340)', () {
    testWidgets('a secondary split button draws one border around both halves',
        (tester) async {
      await tester.pumpWidget(
        _captureShell(
          QueryaSplitButton<String>(
            label: 'Execute',
            variant: QueryaButtonVariant.secondary,
            size: QueryaControlSize.md,
            onPressed: () {},
            items: _items,
            onSelected: (_) {},
          ),
        ),
      );

      // The control's one outline, in the workbench border colour.
      final outline = tester.widget<material.DecoratedBox>(
        find
            .descendant(
              of: find.byType(QueryaSplitButton<String>),
              matching: find.byType(material.DecoratedBox),
            )
            .first,
      );
      final decoration = outline.decoration as material.BoxDecoration;
      expect((decoration.border! as material.Border).top.color,
          workbench!.borderSubtle);

      // Neither half has its own radius or outline; the shared radius is the
      // clip around the control.
      final halves = find.descendant(
        of: find.byType(QueryaSplitButton<String>),
        matching: find.byType(material.AnimatedContainer),
      );
      expect(halves, findsNWidgets(2));
      for (final element in halves.evaluate()) {
        final half = element.widget as material.AnimatedContainer;
        final halfDecoration = half.decoration! as material.BoxDecoration;
        expect(halfDecoration.borderRadius, material.BorderRadius.zero);
        expect(
          (halfDecoration.border! as material.Border).top.color,
          material.Colors.transparent,
        );
      }
      final clip = tester.widget<material.ClipRRect>(
        find.descendant(
          of: find.byType(QueryaSplitButton<String>),
          matching: find.byType(material.ClipRRect),
        ),
      );
      expect(
        clip.borderRadius,
        material.BorderRadius.circular(QueryaControlSize.md.radius),
      );
    });

    testWidgets('a menu button trigger has the same border as a secondary',
        (tester) async {
      await tester.pumpWidget(
        _captureShell(
          QueryaMenuButton<String>(
            label: 'Export',
            items: _items,
            onSelected: (_) {},
            size: QueryaControlSize.md,
          ),
        ),
      );

      final container = tester.widget<material.AnimatedContainer>(
        find.descendant(
          of: find.byType(QueryaButton),
          matching: find.byType(material.AnimatedContainer),
        ),
      );
      final decoration = container.decoration! as material.BoxDecoration;
      expect((decoration.border! as material.Border).top.color,
          workbench!.borderSubtle);
      expect(
        tester.getSize(find.byType(QueryaButton)).height,
        QueryaControlSize.md.height,
      );
    });

    testWidgets('the trigger reads as active while its menu is open',
        (tester) async {
      await tester.pumpWidget(
        _shell(
          QueryaMenuButton<String>(
            label: 'Export',
            items: _items,
            onSelected: (_) {},
          ),
        ),
      );

      bool selected() => find
          .byWidgetPredicate(
            (w) =>
                w is material.Semantics &&
                w.properties.selected == true &&
                w.properties.label == 'Export',
          )
          .evaluate()
          .isNotEmpty;

      expect(selected(), isFalse);

      await tester.tap(find.text('Export'));
      await tester.pumpAndSettle();
      expect(selected(), isTrue);

      await tester.tap(find.text('Export'));
      await tester.pumpAndSettle();
      expect(selected(), isFalse);
    });

    testWidgets('Tab reaches the chevron half and Enter opens its menu',
        (tester) async {
      await tester.pumpWidget(
        _shell(
          QueryaSplitButton<String>(
            label: 'Execute',
            onPressed: () {},
            items: _items,
            onSelected: (_) {},
          ),
        ),
      );

      // First Tab: the main half. Second Tab: the chevron.
      await tester.sendKeyEvent(LogicalKeyboardKey.tab);
      await tester.pump();
      await tester.sendKeyEvent(LogicalKeyboardKey.tab);
      await tester.pump();
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pumpAndSettle();

      expect(find.text('SVG'), findsOneWidget);
    });
  });
}
