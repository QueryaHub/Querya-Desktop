import 'package:flutter/material.dart' as material;
import 'package:querya_desktop/core/database/mysql_sql_execution_delegate.dart';
import 'package:querya_desktop/core/storage/local_db.dart';
import 'package:querya_desktop/core/database/table_mutation_engine.dart';
import 'package:querya_desktop/core/storage/app_settings.dart';
import 'package:querya_desktop/features/workspace/workspace.dart';

/// Ad-hoc SQL editor + results for MySQL / MariaDB.
class MysqlSqlWorkspace extends material.StatefulWidget {
  const MysqlSqlWorkspace({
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
  material.State<MysqlSqlWorkspace> createState() => _MysqlSqlWorkspaceState();
}

class _MysqlSqlWorkspaceState extends material.State<MysqlSqlWorkspace> {
  late MysqlSqlExecutionDelegate _delegate;
  final material.GlobalKey<GenericSqlWorkspaceState> _workspaceKey =
      material.GlobalKey<GenericSqlWorkspaceState>();

  @override
  void initState() {
    super.initState();
    _delegate = MysqlSqlExecutionDelegate(
      connectionRow: widget.connectionRow,
      isReadOnly: widget.isReadOnly,
    );
  }

  @override
  void didUpdateWidget(covariant MysqlSqlWorkspace oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.isReadOnly != widget.isReadOnly ||
        oldWidget.connectionRow.id != widget.connectionRow.id) {
      _delegate.dispose();
      _delegate = MysqlSqlExecutionDelegate(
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
      catalogDelegateFactory: () => MysqlSqlExecutionDelegate(
        connectionRow: widget.connectionRow,
        isReadOnly: true,
      ),
      dialect: SqlDialect.mysql,
      sessionPrefix: 'mysql',
      transactionOpenNotifier: widget.transactionOpenNotifier,
      isReadOnly: widget.isReadOnly,
      supportsAutocommit: false,
      supportsStmtTimeout: true,
      getStoredTimeoutSeconds: () =>
          AppSettings.instance.getMysqlSqlStmtTimeoutSeconds(),
      setStoredTimeoutSeconds: (v) =>
          AppSettings.instance.setMysqlSqlStmtTimeoutSeconds(v),
      effectiveDatabaseName: () => widget.connectionRow.databaseName ?? '',
    );
  }
}
