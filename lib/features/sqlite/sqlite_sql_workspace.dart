import 'package:flutter/material.dart' as material;
import 'package:querya_desktop/core/database/sqlite_sql_execution_delegate.dart';
import 'package:querya_desktop/core/storage/local_db.dart';
import 'package:querya_desktop/core/database/table_mutation_engine.dart';
import 'package:querya_desktop/core/storage/app_settings.dart';
import 'package:querya_desktop/features/workspace/workspace.dart';

/// Ad-hoc SQL editor + results for SQLite.
class SqliteSqlWorkspace extends material.StatefulWidget {
  const SqliteSqlWorkspace({
    super.key,
    required this.connectionRow,
    this.transactionOpenNotifier,
    this.isReadOnly = false,
  });

  final ConnectionRow connectionRow;
  final bool isReadOnly;

  /// Updated when transaction state changes (for tab-switch warnings).
  final material.ValueNotifier<bool?>? transactionOpenNotifier;

  @override
  material.State<SqliteSqlWorkspace> createState() =>
      _SqliteSqlWorkspaceState();
}

class _SqliteSqlWorkspaceState extends material.State<SqliteSqlWorkspace> {
  late SqliteSqlExecutionDelegate _delegate;
  final material.GlobalKey<GenericSqlWorkspaceState> _workspaceKey =
      material.GlobalKey<GenericSqlWorkspaceState>();

  @material.visibleForTesting
  int get paneBuildCount => _workspaceKey.currentState?.paneBuildCount ?? 0;

  @material.visibleForTesting
  set paneBuildCount(int value) {
    final ws = _workspaceKey.currentState;
    if (ws != null) {
      ws.paneBuildCount = value;
    }
  }

  @material.visibleForTesting
  SqlQueryTabSession get activeSession => _workspaceKey.currentState!.activeSession;

  @material.visibleForTesting
  void debugRebuildActivePane() {
    _workspaceKey.currentState?.debugRebuildActivePane();
  }

  @override
  void initState() {
    super.initState();
    _delegate = SqliteSqlExecutionDelegate(
      connectionRow: widget.connectionRow,
      isReadOnly: widget.isReadOnly,
    );
  }

  @override
  void didUpdateWidget(covariant SqliteSqlWorkspace oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.isReadOnly != widget.isReadOnly ||
        oldWidget.connectionRow.id != widget.connectionRow.id) {
      _delegate.dispose();
      _delegate = SqliteSqlExecutionDelegate(
        connectionRow: widget.connectionRow,
        isReadOnly: widget.isReadOnly,
      );
      _workspaceKey.currentState?.invalidateAllPanes();
    }
  }

  @override
  void dispose() {
    _delegate.dispose();
    super.dispose();
  }

  @override
  material.Widget build(material.BuildContext context) {
    return GenericSqlWorkspace(
      key: _workspaceKey,
      connectionRow: widget.connectionRow,
      delegate: _delegate,
      catalogDelegateFactory: () => SqliteSqlExecutionDelegate(
        connectionRow: widget.connectionRow,
        isReadOnly: true,
      ),
      dialect: SqlDialect.sqlite,
      sessionPrefix: 'sqlite',
      transactionOpenNotifier: widget.transactionOpenNotifier,
      isReadOnly: widget.isReadOnly,
      supportsAutocommit: false,
      supportsStmtTimeout: true,
      getStoredTimeoutSeconds: () =>
          AppSettings.instance.getSqliteSqlStmtTimeoutSeconds(),
      setStoredTimeoutSeconds: (v) =>
          AppSettings.instance.setSqliteSqlStmtTimeoutSeconds(v),
      effectiveDatabaseName: () => widget.connectionRow.databaseName ?? '',
    );
  }
}
