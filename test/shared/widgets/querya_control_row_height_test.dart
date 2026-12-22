import 'package:flutter/material.dart' as material;
import 'package:flutter_test/flutter_test.dart';
import 'package:querya_desktop/core/layout/ui_scale.dart';
import 'package:querya_desktop/core/ui/querya_control_tokens.dart';
import 'package:querya_desktop/shared/widgets/querya_button.dart';
import 'package:querya_desktop/shared/widgets/querya_dropdown.dart';
import 'package:querya_desktop/shared/widgets/querya_icon_button.dart';
import 'package:querya_desktop/shared/widgets/querya_menu_button.dart';
import 'package:querya_desktop/shared/widgets/querya_search_field.dart';
import 'package:querya_desktop/shared/widgets/querya_tab_strip.dart';

import '../../support/querya_theme_test_shell.dart';

material.Widget _row({
  QueryaControlSize? size,
  double uiScale = 1,
  double textScale = 1,
}) {
  final controls = material.Row(
    mainAxisSize: material.MainAxisSize.min,
    crossAxisAlignment: material.CrossAxisAlignment.start,
    children: [
      QueryaButton(
        key: const material.ValueKey('button'),
        variant: QueryaButtonVariant.secondary,
        // Short on purpose: at text scale 1.5 the test font is square, and
        // the row must fit the 800 px window without overflowing.
        label: 'Go',
        size: size,
        onPressed: () {},
      ),
      QueryaIconButton(
        key: const material.ValueKey('icon'),
        icon: const material.Icon(material.Icons.refresh),
        tooltip: 'Refresh',
        onPressed: () {},
        size: size,
      ),
      material.SizedBox(
        width: 160,
        child: QueryaDropdown<String>(
          key: const material.ValueKey('dropdown'),
          value: 'a',
          items: const [
            QueryaDropdownItem(value: 'a', label: 'A'),
            QueryaDropdownItem(value: 'b', label: 'B'),
          ],
          onSelected: (_) {},
          size: size,
        ),
      ),
      material.SizedBox(
        width: 160,
        child: QueryaSearchField(
          key: const material.ValueKey('search'),
          size: size,
        ),
      ),
      QueryaTabStrip(
        key: const material.ValueKey('tabs'),
        labels: const ['One', 'Two'],
        selectedIndex: 0,
        onSelected: (_) {},
        size: size,
      ),
    ],
  );
  return queryaThemeTestShell(
    child: QueryaUiScaleScope(
      scale: uiScale,
      child: material.MediaQuery(
        data: material.MediaQueryData(
          textScaler: material.TextScaler.linear(textScale),
        ),
        child: material.Center(child: controls),
      ),
    ),
  );
}

void main() {
  const keys = ['button', 'icon', 'dropdown', 'search', 'tabs'];

  Future<List<double>> heights(WidgetTester tester) async {
    await tester.pump();
    await tester.pumpAndSettle();
    return [
      for (final k in keys)
        tester.getSize(find.byKey(material.ValueKey(k))).height,
    ];
  }

  group('one control size gives one row height (#1333, #1340)', () {
    for (final size in QueryaControlSize.values) {
      for (final scale in [0.9, 1.0, 1.25]) {
        for (final textScale in [1.0, 1.5]) {
          testWidgets('${size.name} at ui scale $scale, text scale $textScale',
              (tester) async {
            await tester.pumpWidget(
              _row(size: size, uiScale: scale, textScale: textScale),
            );

            final expected = size.height * scale;
            expect(
              await heights(tester),
              everyElement(closeTo(expected, 0.01)),
            );
            // No control overflows its fixed height at this text scale.
            expect(tester.takeException(), isNull);
          });
        }
      }
    }

    testWidgets('a control scope sets the size for the whole row',
        (tester) async {
      // The scope is the only source here: the controls get no size.
      await tester.pumpWidget(
        queryaThemeTestShell(
          child: material.Center(
            child: QueryaControlScope(
              size: QueryaControlSize.sm,
              child: material.Row(
                mainAxisSize: material.MainAxisSize.min,
                crossAxisAlignment: material.CrossAxisAlignment.start,
                children: [
                  QueryaIconButton(
                    key: const material.ValueKey('icon'),
                    icon: const material.Icon(material.Icons.refresh),
                    onPressed: () {},
                  ),
                  const material.SizedBox(
                    width: 160,
                    child: QueryaSearchField(
                      key: material.ValueKey('search'),
                    ),
                  ),
                  QueryaTabStrip(
                    key: const material.ValueKey('tabs'),
                    labels: const ['One'],
                    selectedIndex: 0,
                    onSelected: (_) {},
                  ),
                ],
              ),
            ),
          ),
        ),
      );
      await tester.pump();
      await tester.pumpAndSettle();

      for (final k in ['icon', 'search', 'tabs']) {
        expect(
          tester.getSize(find.byKey(material.ValueKey(k))).height,
          28,
          reason: k,
        );
      }
    });

    testWidgets(
        'buttons, menus, dropdowns and tabs in one scope share a height',
        (tester) async {
      // A toolbar like the ERD one: nothing sets its own size.
      await tester.pumpWidget(
        queryaThemeTestShell(
          child: material.Center(
            child: QueryaControlScope(
              size: QueryaControlSize.md,
              child: material.Row(
                mainAxisSize: material.MainAxisSize.min,
                crossAxisAlignment: material.CrossAxisAlignment.start,
                children: [
                  QueryaButton.secondary(
                    key: const material.ValueKey('button'),
                    label: 'Refresh',
                    onPressed: () {},
                  ),
                  QueryaTabStrip(
                    key: const material.ValueKey('tabs'),
                    labels: const ['Names', 'Keys', 'All'],
                    selectedIndex: 0,
                    onSelected: (_) {},
                  ),
                  QueryaMenuButton<String>(
                    key: const material.ValueKey('menu'),
                    label: 'Views',
                    items: const [],
                    onSelected: (_) {},
                  ),
                  material.SizedBox(
                    width: 160,
                    child: QueryaDropdown<String>(
                      key: const material.ValueKey('dropdown'),
                      value: 'a',
                      items: const [
                        QueryaDropdownItem(value: 'a', label: 'Alpha'),
                      ],
                      onSelected: (_) {},
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      );
      await tester.pump();
      await tester.pumpAndSettle();

      for (final k in ['button', 'tabs', 'menu', 'dropdown']) {
        expect(
          tester.getSize(find.byKey(material.ValueKey(k))).height,
          QueryaControlSize.md.height,
          reason: k,
        );
      }
    });
  });
}
