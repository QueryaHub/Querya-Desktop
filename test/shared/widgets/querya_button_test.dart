import 'dart:io';

import 'package:flutter/gestures.dart' show PointerDeviceKind;
import 'package:flutter/material.dart' as material;
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:querya_desktop/core/theme/querya_theme_scope.dart';
import 'package:querya_desktop/core/theme/querya_ui_colors.dart';
import 'package:querya_desktop/core/theme/querya_workbench_theme.dart';
import 'package:querya_desktop/core/ui/querya_control_tokens.dart';
import 'package:querya_desktop/core/ui/querya_tooltip.dart';
import 'package:querya_desktop/shared/widgets/querya_button.dart';

import '../../support/querya_theme_test_shell.dart';

material.Widget _shell(material.Widget child) =>
    queryaThemeTestShell(child: material.Center(child: child));

void _noop() {}

late QueryaWorkbenchTheme workbench;
late QueryaUiColors scheme;

/// The [material.Center] of [_shell] with the active theme tokens captured,
/// so a test can assert on the workbench colours the widget should use.
material.Widget _themedShell(material.Widget child) => queryaThemeTestShell(
      child: material.Center(
        child: material.Builder(
          builder: (context) {
            workbench = context.workbench;
            scheme = context.colors;
            return child;
          },
        ),
      ),
    );

/// The button's [material.AnimatedContainer]: it carries the colours, the
/// outline and the focus ring of a [QueryaButton].
material.AnimatedContainer buttonContainer(
  WidgetTester tester, {
  material.Key? key,
}) =>
    tester.widget<material.AnimatedContainer>(
      find.descendant(
        of: key == null ? find.byType(QueryaButton) : find.byKey(key),
        matching: find.byType(material.AnimatedContainer),
      ),
    );

material.Color backgroundColor(WidgetTester tester, material.Key key) =>
    (buttonContainer(tester, key: key).decoration! as material.BoxDecoration)
        .color!;

/// The hover highlight follows [material.FocusManager.highlightMode]: tests
/// default to `touch` (no hover highlight), a desktop mouse is `traditional`.
void useMouseHighlight(WidgetTester tester) {
  final focus = material.FocusManager.instance;
  focus.highlightStrategy = material.FocusHighlightStrategy.alwaysTraditional;
  addTearDown(
    () => focus.highlightStrategy = material.FocusHighlightStrategy.automatic,
  );
}

Future<void> hover(WidgetTester tester, material.Key key) async {
  final gesture = await tester.createGesture(kind: PointerDeviceKind.mouse);
  addTearDown(gesture.removePointer);
  // Enter the button from off-target: an added pointer alone fires no hover.
  await gesture.addPointer(location: const material.Offset(4, 4));
  await gesture.moveTo(tester.getCenter(find.byKey(key)));
  await tester.pump();
  // Let the AnimatedContainer finish its colour transition.
  await tester.pumpAndSettle();
}

void main() {
  group('QueryaButton activation', () {
    testWidgets('a tap fires onPressed', (tester) async {
      var taps = 0;
      await tester.pumpWidget(
        _shell(QueryaButton.primary(label: 'Save', onPressed: () => taps++)),
      );

      await tester.tap(find.text('Save'));
      await tester.pump();

      expect(taps, 1);
    });

    testWidgets('a disabled button does not fire', (tester) async {
      var taps = 0;
      await tester.pumpWidget(
        _shell(const QueryaButton.secondary(label: 'Save')),
      );

      await tester.tap(find.text('Save'));
      await tester.pump();

      expect(taps, 0);
    });

    testWidgets('a disabled primary is a grey chip, not a faded accent', (
      tester,
    ) async {
      await tester.pumpWidget(
        _shell(const QueryaButton.primary(label: 'Save')),
      );
      expect(
        find.descendant(
          of: find.byType(QueryaButton),
          matching: find.byType(material.Opacity),
        ),
        findsNothing,
      );

      // Other disabled variants still fade.
      await tester.pumpWidget(
        _shell(const QueryaButton.secondary(label: 'Save')),
      );
      expect(
        find.descendant(
          of: find.byType(QueryaButton),
          matching: find.byType(material.Opacity),
        ),
        findsOneWidget,
      );
    });

    testWidgets('a loading button does not fire', (tester) async {
      var taps = 0;
      await tester.pumpWidget(
        _shell(
          QueryaButton.primary(
            label: 'Save',
            loading: true,
            onPressed: () => taps++,
          ),
        ),
      );

      await tester.tap(find.byType(QueryaButton));
      await tester.pump();

      expect(taps, 0);
    });

    testWidgets('Enter and Space activate a focused button', (tester) async {
      var taps = 0;
      await tester.pumpWidget(
        _shell(
          QueryaButton.secondary(
            label: 'Go',
            autofocus: true,
            onPressed: () => taps++,
          ),
        ),
      );
      await tester.pump();

      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pump();
      expect(taps, 1);

      await tester.sendKeyEvent(LogicalKeyboardKey.space);
      await tester.pump();
      expect(taps, 2);
    });
  });

  group('QueryaButton layout', () {
    for (final size in QueryaControlSize.values) {
      testWidgets('${size.name} is ${size.height} px tall', (tester) async {
        await tester.pumpWidget(
          _shell(
            QueryaButton.secondary(
              label: 'Explain',
              icon: material.Icons.account_tree_outlined,
              size: size,
              onPressed: () {},
            ),
          ),
        );

        expect(tester.getSize(find.byType(QueryaButton)).height, size.height);
      });
    }

    testWidgets('an icon-only button is square', (tester) async {
      await tester.pumpWidget(
        _shell(
          QueryaButton.icon(
            icon: material.Icons.refresh,
            tooltip: 'Refresh',
            size: QueryaControlSize.md,
            onPressed: () {},
          ),
        ),
      );

      final size = tester.getSize(find.byType(QueryaButton));
      expect(size.width, size.height);
      expect(size.height, QueryaControlSize.md.height);
    });

    testWidgets('compact hides the label and keeps it as the tooltip', (
      tester,
    ) async {
      await tester.pumpWidget(
        _shell(
          QueryaButton.secondary(
            label: 'Refresh',
            icon: material.Icons.refresh,
            compact: true,
            onPressed: () {},
          ),
        ),
      );

      expect(find.text('Refresh'), findsNothing);
      final tooltip = tester.widget<material.Tooltip>(
        find.byType(material.Tooltip),
      );
      expect(tooltip.message, 'Refresh');
    });

    testWidgets('loading keeps the width of the button', (tester) async {
      Future<double> width({required bool loading}) async {
        await tester.pumpWidget(
          _shell(
            QueryaButton.primary(
              label: 'Create connection',
              loading: loading,
              onPressed: () {},
            ),
          ),
        );
        await tester.pump();
        return tester.getSize(find.byType(QueryaButton)).width;
      }

      final idle = await width(loading: false);
      final busy = await width(loading: true);

      expect(busy, idle);
    });

    testWidgets('a long label ellipsizes on one line without overflow', (
      tester,
    ) async {
      await tester.pumpWidget(
        _shell(
          material.SizedBox(
            width: 90,
            child: QueryaButton.secondary(
              label: 'A label that is much too long for this button',
              icon: material.Icons.add,
              onPressed: () {},
            ),
          ),
        ),
      );

      expect(tester.takeException(), isNull);
      final text = tester.widget<material.Text>(
        find.text('A label that is much too long for this button'),
      );
      expect(text.maxLines, 1);
      expect(text.overflow, material.TextOverflow.ellipsis);
    });
  });

  group('QueryaButton tooltip and semantics', () {
    testWidgets('the tooltip waits kQueryaTooltipWait', (tester) async {
      await tester.pumpWidget(
        _shell(
          QueryaButton.ghost(
            label: 'Cancel',
            tooltip: 'Close without saving',
            onPressed: () {},
          ),
        ),
      );

      final tooltip = tester.widget<material.Tooltip>(
        find.byType(material.Tooltip),
      );
      expect(tooltip.waitDuration, kQueryaTooltipWait);
      expect(tooltip.message, 'Close without saving');
    });

    testWidgets('exposes button, enabled and selected state', (tester) async {
      await tester.pumpWidget(
        _shell(
          QueryaButton.ghost(label: 'Wrap', isActive: true, onPressed: () {}),
        ),
      );

      expect(
        find.byWidgetPredicate(
          (w) =>
              w is material.Semantics &&
              w.properties.button == true &&
              w.properties.enabled == true &&
              w.properties.selected == true &&
              w.properties.label == 'Wrap',
        ),
        findsOneWidget,
      );
    });

    testWidgets('a disabled button is exposed as disabled', (tester) async {
      await tester.pumpWidget(
        _shell(const QueryaButton.primary(label: 'Save')),
      );

      expect(
        find.byWidgetPredicate(
          (w) =>
              w is material.Semantics &&
              w.properties.button == true &&
              w.properties.enabled == false,
        ),
        findsOneWidget,
      );
    });
  });

  test('the button file imports no shadcn_flutter', () {
    final source =
        File('lib/shared/widgets/querya_button.dart').readAsStringSync();

    // Only an import counts: the doc comment names the package.
    expect(
      RegExp(
        r'''^(import|export)\s+['"]package:shadcn_flutter/''',
        multiLine: true,
      ).hasMatch(source),
      isFalse,
    );
  });

  group('QueryaButton truncated label (#1689)', () {
    testWidgets('a button inside an intrinsic-width layout still lays out', (
      tester,
    ) async {
      await tester.pumpWidget(
        _shell(
          material.IntrinsicWidth(
            child: QueryaButton.secondary(label: 'Fits', onPressed: () {}),
          ),
        ),
      );
      await tester.pump();

      expect(tester.takeException(), isNull);
      expect(find.text('Fits'), findsOneWidget);
    });

    testWidgets('widening the space removes the tooltip again', (tester) async {
      Future<void> at(double width) async {
        await tester.pumpWidget(
          _shell(
            material.SizedBox(
              width: width,
              child: QueryaButton.secondary(
                label: 'Export the current result set as CSV',
                onPressed: () {},
              ),
            ),
          ),
        );
        await tester.pump();
      }

      await at(90);
      expect(find.byType(material.Tooltip), findsOneWidget);
      await at(600);
      expect(find.byType(material.Tooltip), findsNothing);
    });

    const long = 'Export the current result set as CSV';
    Finder tooltipWith(String message) => find.byWidgetPredicate(
          (w) => w is material.Tooltip && w.message == message,
        );

    testWidgets('a label cut short shows its full text as a tooltip', (
      tester,
    ) async {
      await tester.pumpWidget(
        _shell(
          material.SizedBox(
            width: 90,
            child: QueryaButton.secondary(label: long, onPressed: () {}),
          ),
        ),
      );
      await tester.pump(); // the cut is reported after the first frame

      expect(tooltipWith(long), findsOneWidget);
    });

    testWidgets('a label that fits gets no tooltip', (tester) async {
      await tester.pumpWidget(
        _shell(
          material.SizedBox(
            width: 240,
            child: QueryaButton.secondary(label: 'Save', onPressed: () {}),
          ),
        ),
      );
      await tester.pump();

      expect(find.byType(material.Tooltip), findsNothing);
    });

    testWidgets('an explicit tooltip wins over the cut label', (tester) async {
      await tester.pumpWidget(
        _shell(
          material.SizedBox(
            width: 90,
            child: QueryaButton.secondary(
              label: long,
              tooltip: 'Export as CSV',
              onPressed: () {},
            ),
          ),
        ),
      );
      await tester.pump();

      expect(tooltipWith(long), findsNothing);
      expect(tooltipWith('Export as CSV'), findsOneWidget);
    });
  });

  // ---- #1340: variants x sizes, workbench colours, focus ring, motion ----

  group('QueryaButton variants and sizes (#1340)', () {
    material.Key keyOf(QueryaButtonVariant v, QueryaControlSize s) =>
        material.ValueKey('${v.name}-${s.name}');

    material.Widget buttonFor(
        QueryaButtonVariant variant, QueryaControlSize size) {
      final key = keyOf(variant, size);
      return switch (variant) {
        QueryaButtonVariant.primary => QueryaButton.primary(
            key: key,
            label: variant.name,
            size: size,
            onPressed: _noop,
          ),
        QueryaButtonVariant.secondary => QueryaButton.secondary(
            key: key,
            label: variant.name,
            size: size,
            onPressed: _noop,
          ),
        QueryaButtonVariant.ghost => QueryaButton.ghost(
            key: key,
            label: variant.name,
            size: size,
            onPressed: _noop,
          ),
        QueryaButtonVariant.destructive => QueryaButton.destructive(
            key: key,
            label: variant.name,
            size: size,
            onPressed: _noop,
          ),
      };
    }

    testWidgets('every variant at every size has the size height and label',
        (tester) async {
      final buttons = <material.Widget>[
        for (final variant in QueryaButtonVariant.values)
          for (final size in QueryaControlSize.values) buttonFor(variant, size),
      ];
      await tester.pumpWidget(_shell(material.Column(children: buttons)));

      expect(tester.takeException(), isNull);
      for (final variant in QueryaButtonVariant.values) {
        for (final size in QueryaControlSize.values) {
          final finder = find.byKey(keyOf(variant, size));
          expect(
            tester.getSize(finder).height,
            size.height,
            reason: '${variant.name} at ${size.name}',
          );
          expect(
            find.descendant(of: finder, matching: find.text(variant.name)),
            findsOneWidget,
          );
        }
      }
    });
  });

  group('QueryaButton hover and pressed colours (#1340)', () {
    const buttonKey = material.ValueKey('b');

    testWidgets('a hovered primary tints the accent with onAccent',
        (tester) async {
      useMouseHighlight(tester);
      await tester.pumpWidget(
        _themedShell(
          const QueryaButton.primary(
            key: buttonKey,
            label: 'Save',
            onPressed: _noop,
          ),
        ),
      );

      // Idle: the workbench accent itself.
      expect(backgroundColor(tester, buttonKey), workbench.accent);

      await hover(tester, buttonKey);

      expect(
        backgroundColor(tester, buttonKey),
        material.Color.alphaBlend(
          workbench.onAccent.withValues(alpha: 0.12),
          workbench.accent,
        ),
      );
    });

    testWidgets('a pressed primary uses the stronger tint and snaps back',
        (tester) async {
      await tester.pumpWidget(
        _themedShell(
          const QueryaButton.primary(
            key: buttonKey,
            label: 'Save',
            onPressed: _noop,
          ),
        ),
      );

      final gesture =
          await tester.startGesture(tester.getCenter(find.byKey(buttonKey)));
      await tester.pump();

      expect(
        backgroundColor(tester, buttonKey),
        material.Color.alphaBlend(
          workbench.onAccent.withValues(alpha: 0.22),
          workbench.accent,
        ),
      );

      await gesture.up();
      await tester.pump();
      expect(backgroundColor(tester, buttonKey), workbench.accent);
    });

    testWidgets('a secondary keeps the workbench border and tints on hover',
        (tester) async {
      useMouseHighlight(tester);
      await tester.pumpWidget(
        _themedShell(
          const QueryaButton.secondary(
            key: buttonKey,
            label: 'Save',
            onPressed: _noop,
          ),
        ),
      );

      final decoration = buttonContainer(tester, key: buttonKey).decoration!
          as material.BoxDecoration;
      final border = decoration.border! as material.Border;
      expect(border.top.color, workbench.borderSubtle);

      await hover(tester, buttonKey);
      expect(
        backgroundColor(tester, buttonKey),
        scheme.foreground.withValues(alpha: 0.08),
      );
    });
  });

  group('QueryaButton focus ring (#1340)', () {
    material.BoxDecoration? ringOf(WidgetTester tester, material.Key key) =>
        buttonContainer(tester, key: key).foregroundDecoration
            as material.BoxDecoration?;

    testWidgets('the ring shows for keyboard focus, never for hover',
        (tester) async {
      const a = material.ValueKey('a');
      const b = material.ValueKey('b');
      await tester.pumpWidget(
        _themedShell(
          const material.Row(
            children: [
              QueryaButton.secondary(
                key: a,
                label: 'A',
                onPressed: _noop,
              ),
              QueryaButton.secondary(
                key: b,
                label: 'B',
                onPressed: _noop,
              ),
            ],
          ),
        ),
      );

      expect(ringOf(tester, a), isNull);

      // Keyboard focus: Tab lands on the first button.
      await tester.sendKeyEvent(LogicalKeyboardKey.tab);
      await tester.pump();

      final ring = ringOf(tester, a)!;
      final border = ring.border! as material.Border;
      expect(border.top.color, scheme.ring);
      expect(border.top.width, 2);
      expect(ringOf(tester, b), isNull);

      // Hover alone never draws the ring, it only tints.
      await hover(tester, b);
      expect(ringOf(tester, b), isNull);
      expect(
        backgroundColor(tester, b),
        scheme.foreground.withValues(alpha: 0.08),
      );
    });
  });

  group('QueryaButton reduced motion (#1340)', () {
    const buttonKey = material.ValueKey('b');

    testWidgets('reduced motion snaps a hover change, no animation',
        (tester) async {
      useMouseHighlight(tester);
      await tester.pumpWidget(
        _themedShell(
          material.MediaQuery(
            data: const material.MediaQueryData(disableAnimations: true),
            child: const QueryaButton.primary(
              key: buttonKey,
              label: 'Save',
              onPressed: _noop,
            ),
          ),
        ),
      );

      expect(buttonContainer(tester, key: buttonKey).duration, Duration.zero);

      await hover(tester, buttonKey);

      // One frame after the hover: the new colour is already there.
      expect(
        backgroundColor(tester, buttonKey),
        material.Color.alphaBlend(
          workbench.onAccent.withValues(alpha: 0.12),
          workbench.accent,
        ),
      );
    });
  });
}
