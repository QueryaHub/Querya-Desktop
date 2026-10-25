import 'dart:async';
import 'dart:io' show Platform;

import 'package:bitsdojo_window/bitsdojo_window.dart';
import 'package:flutter/material.dart' as material;
import 'package:querya_desktop/core/layout/ui_scale.dart';
import 'package:querya_desktop/core/storage/local_db.dart';
import 'package:querya_desktop/core/theme/querya_theme_scope.dart';
import 'package:querya_desktop/core/ui/querya_control_tokens.dart';
import 'package:querya_desktop/features/connections/driver_manager_dialog.dart';
import 'package:querya_desktop/core/actions/querya_command_host.dart';
import 'package:querya_desktop/features/command_palette/command_palette_dialog.dart';
import 'package:querya_desktop/features/command_palette/quick_switcher_dialog.dart';
import 'package:querya_desktop/features/settings/preferences_dialog.dart';
import 'package:querya_desktop/shared/widgets/connection_environment_badge.dart';
import 'package:querya_desktop/features/extensions/presentation/pages/extension_manager_dialog.dart';
import 'package:querya_desktop/features/help/about_dialog.dart';
import 'package:querya_desktop/features/help/log_actions.dart';
import 'package:querya_desktop/features/updater/update_available_badge.dart';
import 'package:querya_desktop/features/updater/update_controller.dart';
import 'package:querya_desktop/features/updater/update_dialog.dart';
import 'package:querya_desktop/core/actions/sql_editor_actions.dart';
import 'package:querya_desktop/shared/widgets/querya_icon_button.dart';
import 'package:querya_desktop/shared/widgets/querya_text.dart';
import 'package:gap/gap.dart';
import 'package:flutter/widgets.dart';
import 'package:querya_desktop/shared/widgets/querya_context_menu.dart';
import 'package:querya_desktop/shared/widgets/querya_menu_bar.dart';

/// Custom bitsdojo title bar styled from [QueryaThemeScope] workbench tokens.
class QueryaWindowTitleBar extends StatelessWidget {
  const QueryaWindowTitleBar({
    super.key,
    required this.onNewDatabaseConnection,
    required this.onNewDatabaseConnectionFromUrl,
    this.activeConnection,
    this.onConnect,
    this.onReconnect,
    this.onDisconnect,
    this.onDisconnectAll,
    this.onDisconnectOthers,
    this.isReadOnly = false,
    this.onReadOnlyChanged,
    this.isSidebarVisible = true,
    this.onToggleSidebar,
    this.onOpenWelcomeTour,
    this.onGoHome,
  });

  final Future<void> Function() onNewDatabaseConnection;
  final Future<void> Function() onNewDatabaseConnectionFromUrl;
  final ConnectionRow? activeConnection;
  final VoidCallback? onConnect;
  final VoidCallback? onReconnect;
  final VoidCallback? onDisconnect;
  final VoidCallback? onDisconnectAll;
  final VoidCallback? onDisconnectOthers;
  final bool isReadOnly;
  final VoidCallback? onReadOnlyChanged;
  final bool isSidebarVisible;
  final VoidCallback? onToggleSidebar;
  final VoidCallback? onOpenWelcomeTour;
  final VoidCallback? onGoHome;

  @visibleForTesting
  static Color titleBarBackground(BuildContext context) =>
      context.workbench.canvas;

  @visibleForTesting
  static WindowButtonColors windowButtonColors(BuildContext context) {
    final wb = context.workbench;
    final colors = context.colors;
    return WindowButtonColors(
      iconNormal: wb.mutedForeground,
      mouseOver: wb.surface.withValues(alpha: 0.85),
      mouseDown: wb.borderSubtle.withValues(alpha: 0.55),
      iconMouseOver: colors.foreground,
      iconMouseDown: colors.foreground,
    );
  }

  @visibleForTesting
  static double titleBarLeadingInset({
    required bool isMacOS,
    required double Function(double designPx) scale,
  }) {
    // macOS traffic lights sit in the transparent titlebar (bitsdojo custom
    // frame) and are native, so they ignore the in-app UI scale.
    return isMacOS ? 80 : scale(16);
  }

  /// Bitsdojo chrome buttons duplicate system traffic lights on macOS.
  @visibleForTesting
  static bool showBitsdojoWindowButtons({required bool isMacOS}) => !isMacOS;

  @visibleForTesting
  static WindowButtonColors closeButtonColors(BuildContext context) {
    final wb = context.workbench;
    return WindowButtonColors(
      iconNormal: wb.mutedForeground,
      mouseOver: wb.destructive,
      mouseDown: wb.destructive.withValues(alpha: 0.85),
      iconMouseOver: wb.onAccent,
      iconMouseDown: wb.onAccent,
    );
  }

  /// Allows headless widget tests to render without native bitsdojo symbols.
  @visibleForTesting
  static bool useNativeWindowChrome = true;

  @override
  material.Widget build(material.BuildContext context) {
    // The menu items' own contexts are deactivated once the menu closes, and
    // a dialog opens a frame later: dialogs open from this one (#1777).
    final titleBarContext = context;
    final wb = context.workbench;
    final environment = activeConnection?.environment;
    final buttonColors = windowButtonColors(context);
    final closeButtonColors = QueryaWindowTitleBar.closeButtonColors(context);

    final rowContent = Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        SizedBox(
          width: QueryaWindowTitleBar.titleBarLeadingInset(
            isMacOS: Platform.isMacOS,
            scale: context.scaled,
          ),
        ),
        material.Icon(
          material.Icons.storage_rounded,
          size: 18,
          color: wb.accent,
        ),
                    const Gap(8),
                    const Text('Querya').semiBold().small(),
                    const Gap(12),
                    if (onToggleSidebar != null) ...[
                      QueryaIconButton(
                        key: const Key('title_bar_toggle_sidebar_button'),
                        icon: material.Icon(
                          isSidebarVisible
                              ? material.Icons.view_sidebar_rounded
                              : material.Icons.view_sidebar_outlined,
                        ),
                        tooltip:
                            'Toggle Sidebar (${Platform.isMacOS ? "Cmd+B" : "Ctrl+B"})',
                        size: QueryaControlSize.sm,
                        onPressed: onToggleSidebar,
                      ),
                      const Gap(12),
                    ] else
                      const Gap(12),
                    QueryaMenuBar(
                      children: [
                        QueryaMenuItem(
                          subMenu: [
                            QueryaMenuItem(
                                trailing: Text(
                                  Platform.isMacOS
                                      ? 'Cmd+Shift+N'
                                      : 'Ctrl+Shift+N',
                                ).xSmall().muted(),
                                onPressed: (ctx) {
                                  Actions.maybeInvoke(
                                    FocusManager
                                            .instance.primaryFocus?.context ??
                                        ctx,
                                    const NewSqlIntent(),
                                  );
                                },
                                child: const Text('New Query')),
                            QueryaMenuItem(
                                trailing: Text(
                                  Platform.isMacOS ? 'Cmd+O' : 'Ctrl+O',
                                ).xSmall().muted(),
                                onPressed: (ctx) {
                                  Actions.maybeInvoke(
                                    FocusManager
                                            .instance.primaryFocus?.context ??
                                        ctx,
                                    const OpenSqlIntent(),
                                  );
                                },
                                child: const Text('Open...')),
                            QueryaMenuItem(
                                trailing: Text(
                                  Platform.isMacOS ? 'Cmd+S' : 'Ctrl+S',
                                ).xSmall().muted(),
                                onPressed: (ctx) {
                                  Actions.maybeInvoke(
                                    FocusManager
                                            .instance.primaryFocus?.context ??
                                        ctx,
                                    const SaveSqlIntent(),
                                  );
                                },
                                child: const Text('Save')),
                            if (activeConnection != null && onGoHome != null) ...[
                              const QueryaMenuDivider(),
                              QueryaMenuItem(
                                leading: const material.Icon(
                                  material.Icons.home_rounded,
                                  size: 18,
                                ),
                                trailing: Text(
                                  Platform.isMacOS ? 'Cmd+Shift+0' : 'Ctrl+Shift+0',
                                ).xSmall().muted(),
                                onPressed: (_) => onGoHome?.call(),
                                child: const Text('Close Workspace (Home)'),
                              ),
                            ],
                            const QueryaMenuDivider(),
                            QueryaMenuItem(
                                onPressed: (_) => appWindow.close(),
                                child: const Text('Exit')),
                          ],
                          child: const Text('File'),
                        ),
                        QueryaMenuItem(
                          subMenu: [
                            QueryaMenuItem(
                              leading: const material.Icon(
                                material.Icons.search_rounded,
                                size: 18,
                              ),
                              trailing: Text(
                                Platform.isMacOS ? 'Cmd+P' : 'Ctrl+P',
                              ).xSmall().muted(),
                              onPressed: (_) => showCommandPalette(titleBarContext),
                              child: const Text('Command Palette…'),
                            ),
                            QueryaMenuItem(
                              leading: const material.Icon(
                                material.Icons.swap_horiz_rounded,
                                size: 18,
                              ),
                              trailing: Text(
                                Platform.isMacOS ? 'Cmd+K' : 'Ctrl+K',
                              ).xSmall().muted(),
                              onPressed: (_) {
                                final host =
                                    QueryaCommandHost.maybeOf(titleBarContext);
                                if (host?.onShowQuickSwitcher != null) {
                                  host!.onShowQuickSwitcher!('');
                                } else {
                                  showQuickSwitcher(titleBarContext);
                                }
                              },
                              child: const Text('Go to Object…'),
                            ),
                            QueryaMenuItem(
                              leading: const material.Icon(
                                material.Icons.tune_rounded,
                                size: 18,
                              ),
                              onPressed: (_) => showPreferencesDialog(titleBarContext),
                              child: const Text('Preferences…'),
                            ),
                            const QueryaMenuDivider(),
                            QueryaMenuItem(
                              leading: const material.Icon(
                                material.Icons.extension_rounded,
                                size: 18,
                              ),
                              onPressed: (_) =>
                                  showExtensionManagerDialog(titleBarContext),
                              child: const Text('Extensions…'),
                            ),
                          ],
                          child: const Text('Edit'),
                        ),
                        QueryaMenuItem(
                          subMenu: [
                            QueryaMenuItem(
                              leading: const material.Icon(
                                material.Icons.view_sidebar_rounded,
                                size: 18,
                              ),
                              trailing: Text(
                                Platform.isMacOS ? 'Cmd+B' : 'Ctrl+B',
                              ).xSmall().muted(),
                              onPressed: (_) => onToggleSidebar?.call(),
                              child: const Text('Toggle Sidebar'),
                            ),
                            const QueryaMenuDivider(),
                            QueryaMenuItem(
                              leading: const material.Icon(
                                material.Icons.auto_awesome_rounded,
                                size: 18,
                              ),
                              trailing: Text(
                                Platform.isMacOS ? 'Cmd+Shift+H' : 'F1',
                              ).xSmall().muted(),
                              onPressed: (_) => onOpenWelcomeTour?.call(),
                              child: const Text('Welcome & Tutorial…'),
                            ),
                            if (activeConnection != null && onGoHome != null) ...[
                              const QueryaMenuDivider(),
                              QueryaMenuItem(
                                leading: const material.Icon(
                                  material.Icons.home_rounded,
                                  size: 18,
                                ),
                                trailing: Text(
                                  Platform.isMacOS
                                      ? 'Cmd+Shift+0'
                                      : 'Ctrl+Shift+0',
                                ).xSmall().muted(),
                                onPressed: (_) => onGoHome?.call(),
                                child: const Text('Home / Start Screen'),
                              ),
                            ],
                          ],
                          child: const Text('View'),
                        ),
                        QueryaMenuItem(
                          subMenu: [
                            QueryaMenuItem(
                              leading: const material.Icon(
                                  material.Icons.add_link_rounded,
                                  size: 18),
                              trailing: Text(
                                Platform.isMacOS ? 'Cmd+N' : 'Ctrl+N',
                              ).xSmall().muted(),
                              onPressed: (_) => onNewDatabaseConnection(),
                              child: const Text('New Database Connection'),
                            ),
                            QueryaMenuItem(
                              leading: const material.Icon(
                                  material.Icons.link_rounded,
                                  size: 18),
                              onPressed: (_) =>
                                  onNewDatabaseConnectionFromUrl(),
                              child: const Text('New Connection from URL'),
                            ),
                            QueryaMenuItem(
                              leading: const material.Icon(
                                  material.Icons.settings_rounded,
                                  size: 18),
                              onPressed: (_) =>
                                  showDriverManagerDialog(titleBarContext),
                              child: const Text('Driver Manager'),
                            ),
                            const QueryaMenuDivider(),
                            QueryaMenuItem(
                              enabled: activeConnection != null,
                              leading: const material.Icon(
                                  material.Icons.power_rounded,
                                  size: 18),
                              onPressed: (_) => onConnect?.call(),
                              child: const Text('Connect'),
                            ),
                            QueryaMenuItem(
                              enabled: activeConnection != null,
                              leading: const material.Icon(
                                  material.Icons.refresh_rounded,
                                  size: 18),
                              onPressed: (_) => onReconnect?.call(),
                              child: const Text('Invalidate/Reconnect'),
                            ),
                            QueryaMenuItem(
                              enabled: activeConnection != null,
                              leading: const material.Icon(
                                  material.Icons.power_off_rounded,
                                  size: 18),
                              onPressed: (_) => onDisconnect?.call(),
                              child: const Text('Disconnect'),
                            ),
                            QueryaMenuItem(
                                onPressed: (_) => onDisconnectAll?.call(),
                                child: const Text('Disconnect All')),
                            QueryaMenuItem(
                                enabled: activeConnection != null,
                                onPressed: (_) => onDisconnectOthers?.call(),
                                child: const Text('Disconnect Others')),
                            const QueryaMenuDivider(),
                            QueryaMenuItem(
                              enabled: activeConnection != null,
                              leading: const material.Icon(
                                  material.Icons.lock_outline_rounded,
                                  size: 18),
                              trailing: isReadOnly
                                  ? const material.Icon(
                                      material.Icons.check_rounded,
                                      size: 16)
                                  : null,
                              onPressed: (_) => onReadOnlyChanged?.call(),
                              child: const Text('Read-only'),
                            ),
                          ],
                          child: const Text('Connection'),
                        ),
                        QueryaMenuItem(
                          subMenu: [
                            QueryaMenuItem(
                              leading: const material.Icon(
                                material.Icons.auto_awesome_rounded,
                                size: 18,
                              ),
                              trailing: Text(
                                Platform.isMacOS ? 'Cmd+Shift+H' : 'F1',
                              ).xSmall().muted(),
                              onPressed: (_) => onOpenWelcomeTour?.call(),
                              child: const Text('Welcome & Quick Tour…'),
                            ),
                            const QueryaMenuDivider(),
                            QueryaMenuItem(
                                onPressed: (_) => showAboutDialog(titleBarContext),
                                child: const Text('About')),
                            QueryaMenuItem(
                              onPressed: (_) => showUpdateDialog(titleBarContext),
                              child: const Text('Check for Updates…'),
                            ),
                            QueryaMenuItem(
                                onPressed: (_) => openQueryaDocumentation(),
                                child: const Text('Documentation')),
                            const QueryaMenuDivider(),
                            QueryaMenuItem(
                              onPressed: (_) =>
                                  unawaited(openLogsFolder(titleBarContext)),
                              child: const Text('Open Logs Folder'),
                            ),
                            QueryaMenuItem(
                              onPressed: (_) =>
                                  unawaited(copyDiagnostics(titleBarContext)),
                              child: const Text('Copy Diagnostics'),
                            ),
                          ],
                          child: const Text('Help'),
                        ),
                      ],
                    ),
                  ],
                );

    final inner = Row(
      children: [
        rowContent,
        Expanded(
          child: useNativeWindowChrome
              ? MoveWindow()
              : const SizedBox(),
        ),
        if (environment != null) ...[
          ConnectionEnvironmentBadge(environment: environment),
          const Gap(8),
        ],
        Row(
          mainAxisSize: material.MainAxisSize.min,
          children: [
            UpdateAvailableBadge(controller: UpdateController.instance),
            if (useNativeWindowChrome &&
                QueryaWindowTitleBar.showBitsdojoWindowButtons(
                  isMacOS: Platform.isMacOS,
                )) ...[
              MinimizeWindowButton(colors: buttonColors),
              MaximizeWindowButton(colors: buttonColors),
              CloseWindowButton(colors: closeButtonColors),
            ],
          ],
        )
      ],
    );

    return material.Container(
      height: context.scaled(40),
      color: environmentChromeColor(wb, environment, titleBarBackground(context)),
      child: useNativeWindowChrome ? WindowTitleBarBox(child: inner) : inner,
    );
  }
}

/// Compact read-only badge (kept for goldens / isolated tests).
///
/// The live title bar no longer shows this — read-only lives on
/// [QueryaStatusBar] (#715 / UI-04).
class QueryaReadOnlyBadge extends StatelessWidget {
  const QueryaReadOnlyBadge({super.key});

  @override
  Widget build(BuildContext context) {
    final warning = context.workbench.warning;
    return material.Tooltip(
      message: 'Read-only mode',
      child: material.Semantics(
        label: 'Read-only mode',
        child: material.Container(
          key: const Key('title_bar_read_only_badge'),
          margin: const material.EdgeInsets.only(right: 8),
          padding: const material.EdgeInsets.symmetric(
            horizontal: 8,
            vertical: 4,
          ),
          decoration: material.BoxDecoration(
            color: warning.withValues(alpha: 0.14),
            borderRadius: material.BorderRadius.circular(6),
            border: material.Border.all(
              color: warning.withValues(alpha: 0.4),
            ),
          ),
          child: Row(
            mainAxisSize: material.MainAxisSize.min,
            children: [
              material.Icon(
                material.Icons.lock_outline_rounded,
                size: 13,
                color: warning,
              ),
              const Gap(5),
              Text(
                'Read-only',
                style: material.TextStyle(
                  color: warning,
                  fontSize: 11,
                  fontWeight: material.FontWeight.w600,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
