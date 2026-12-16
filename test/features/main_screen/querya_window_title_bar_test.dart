import 'package:flutter/widgets.dart';
import 'package:bitsdojo_window/bitsdojo_window.dart';
import 'package:flutter/material.dart' as material;
import 'package:flutter_test/flutter_test.dart';
import 'package:querya_desktop/core/storage/local_db.dart';
import 'package:querya_desktop/core/theme/querya_theme.dart';
import 'package:querya_desktop/core/theme/querya_workbench_theme.dart';
import 'package:querya_desktop/features/main_screen/querya_window_title_bar.dart';

import '../../support/querya_theme_test_shell.dart';

const _customCanvas = Color(0xFF112233);
const _customSurface = Color(0xFF445566);
const _customMuted = Color(0xFF99AABB);

QueryaTheme _themeWithWorkbench(QueryaWorkbenchTheme workbench) {
  return QueryaTheme.darkDefault.copyWith(workbench: workbench);
}

void main() {
  setUp(() {
    QueryaWindowTitleBar.useNativeWindowChrome = false;
  });

  tearDown(() {
    QueryaWindowTitleBar.useNativeWindowChrome = true;
  });

  testWidgets('title bar background follows workbench canvas', (tester) async {
    late Color background;

    await tester.pumpWidget(
      queryaThemeTestShell(
        data: _themeWithWorkbench(
          QueryaWorkbenchTheme.darkDefault.copyWith(canvas: _customCanvas),
        ),
        child: material.Builder(
          builder: (context) {
            background = QueryaWindowTitleBar.titleBarBackground(context);
            return const material.SizedBox();
          },
        ),
      ),
    );

    expect(background, _customCanvas);
  });

  testWidgets('window button colors use workbench surface and mutedForeground',
      (tester) async {
    late WindowButtonColors colors;

    await tester.pumpWidget(
      queryaThemeTestShell(
        data: _themeWithWorkbench(
          QueryaWorkbenchTheme.darkDefault.copyWith(
            surface: _customSurface,
            mutedForeground: _customMuted,
          ),
        ),
        child: material.Builder(
          builder: (context) {
            colors = QueryaWindowTitleBar.windowButtonColors(context);
            return const material.SizedBox();
          },
        ),
      ),
    );

    expect(colors.iconNormal, _customMuted);
    expect(colors.mouseOver, _customSurface.withValues(alpha: 0.85));
  });

  testWidgets('chrome style updates when QueryaThemeScope workbench changes',
      (tester) async {
    late Color background;

    await tester.pumpWidget(
      queryaThemeTestShell(
        data: _themeWithWorkbench(
          QueryaWorkbenchTheme.darkDefault.copyWith(canvas: _customCanvas),
        ),
        child: material.Builder(
          builder: (context) {
            background = QueryaWindowTitleBar.titleBarBackground(context);
            return const material.SizedBox();
          },
        ),
      ),
    );
    expect(background, _customCanvas);

    await tester.pumpWidget(
      queryaThemeTestShell(
        data: _themeWithWorkbench(
          QueryaWorkbenchTheme.lightDefault.copyWith(canvas: _customSurface),
        ),
        child: material.Builder(
          builder: (context) {
            background = QueryaWindowTitleBar.titleBarBackground(context);
            return const material.SizedBox();
          },
        ),
      ),
    );
    expect(background, _customSurface);
  });

  testWidgets('title bar leading inset reserves macOS traffic-light space',
      (tester) async {
    expect(
      QueryaWindowTitleBar.titleBarLeadingInset(
        isMacOS: true,
        scale: (v) => v * 0.8,
      ),
      80,
    );
    expect(
      QueryaWindowTitleBar.titleBarLeadingInset(
        isMacOS: false,
        scale: (v) => v,
      ),
      16,
    );
  });

  test('bitsdojo window buttons hidden on macOS, shown elsewhere', () {
    expect(
      QueryaWindowTitleBar.showBitsdojoWindowButtons(isMacOS: true),
      isFalse,
    );
    expect(
      QueryaWindowTitleBar.showBitsdojoWindowButtons(isMacOS: false),
      isTrue,
    );
  });

  testWidgets('QueryaReadOnlyBadge widget still renders for goldens',
      (tester) async {
    await tester.pumpWidget(
      queryaThemeTestShell(
        child: const material.SizedBox(
          width: 1000,
          child: QueryaReadOnlyBadge(),
        ),
      ),
    );

    expect(
      find.byKey(const Key('title_bar_read_only_badge')),
      findsOneWidget,
    );
    expect(find.text('Read-only'), findsWidgets);
  });

  testWidgets('title bar does not show Read-only badge (status bar owns it)',
      (tester) async {
    await tester.pumpWidget(
      queryaThemeTestShell(
        child: material.SizedBox(
          width: 1000,
          child: QueryaWindowTitleBar(
            onNewDatabaseConnection: () async {},
            onNewDatabaseConnectionFromUrl: () async {},
            activeConnection: ConnectionRow(
              id: 1,
              name: 'DB',
              type: 'postgresql',
              createdAt: DateTime.now().toIso8601String(),
            ),
            isReadOnly: true,
          ),
        ),
      ),
    );
    await tester.pump();

    expect(find.byKey(const Key('title_bar_read_only_badge')), findsNothing);
  });

  testWidgets('toggle sidebar button calls onToggleSidebar when pressed',
      (tester) async {
    var toggled = false;

    await tester.pumpWidget(
      queryaThemeTestShell(
        child: material.SizedBox(
          width: 1000,
          child: QueryaWindowTitleBar(
            onNewDatabaseConnection: () async {},
            onNewDatabaseConnectionFromUrl: () async {},
            isSidebarVisible: true,
            onToggleSidebar: () {
              toggled = true;
            },
          ),
        ),
      ),
    );

    final button = find.byKey(const Key('title_bar_toggle_sidebar_button'));
    expect(button, findsOneWidget);

    await tester.tap(button);
    await tester.pump();

    expect(toggled, isTrue);
  });

  testWidgets(
      'Edit > Preferences… opens the dialog, although the menu has closed by '
      'the time it opens (#1777)', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1400, 900));
    addTearDown(() => tester.binding.setSurfaceSize(null));

    await tester.pumpWidget(
      queryaThemeTestShell(
        child: QueryaWindowTitleBar(
          onNewDatabaseConnection: () async {},
          onNewDatabaseConnectionFromUrl: () async {},
        ),
      ),
    );

    await tester.tap(find.text('Edit'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Preferences…'));
    await tester.pumpAndSettle();

    expect(tester.takeException(), isNull);
    expect(find.text('General'), findsWidgets);
  });
}
