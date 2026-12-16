import 'package:flutter/material.dart' as material;
import 'package:querya_desktop/core/database/postgres_sql_execution_delegate.dart';
import 'package:querya_desktop/core/storage/local_db.dart';
import 'package:querya_desktop/core/database/table_mutation_engine.dart';
import 'package:querya_desktop/core/storage/app_settings.dart';
import 'package:querya_desktop/features/postgresql/postgres_object_kind.dart';
import 'package:querya_desktop/features/postgresql/postgres_table_utils.dart';
import 'package:querya_desktop/features/workspace/workspace.dart';

/// Database used for this SQL workspace session (matches [PostgresService.acquire]).
String _pgSqlSessionDatabase(ConnectionRow row) {
  final d = row.databaseName?.trim();
  if (d == null || d.isEmpty) return 'postgres';
  return d;
}

/// Ad-hoc SQL editor + results for a PostgreSQL connection (pgAdmin-style).
class PostgresSqlWorkspace extends material.StatefulWidget {
  const PostgresSqlWorkspace({
    super.key,
    required this.connectionRow,
    this.transactionOpenNotifier,
    this.postgresSqlEditorContext,
    this.postgresSqlEditorContextToken = 0,
    this.isReadOnly = false,
  });

  final ConnectionRow connectionRow;
  final bool isReadOnly;

  /// Updated when transaction state changes (for tab-switch warnings).
  final material.ValueNotifier<bool?>? transactionOpenNotifier;

  /// Table/view/matview from the tree: sets session DB (if non-empty) and editor template.
  final ({
    String database,
    String schema,
    String name,
    PostgresObjectKind kind
  })? postgresSqlEditorContext;

  /// Increments when [postgresSqlEditorContext] should be re-applied to the editor.
  final int postgresSqlEditorContextToken;

  @override
  material.State<PostgresSqlWorkspace> createState() =>
      _PostgresSqlWorkspaceState();
}

class _PostgresSqlWorkspaceState extends material.State<PostgresSqlWorkspace> {
  late PostgresSqlExecutionDelegate _delegate;
  final material.GlobalKey<GenericSqlWorkspaceState> _workspaceKey =
      material.GlobalKey<GenericSqlWorkspaceState>();

  int _lastAppliedSqlContextToken = -1;
  bool _autocommit = true;

  String _effectiveSessionDatabase() {
    final ctx = widget.postgresSqlEditorContext;
    if (ctx != null) {
      final d = ctx.database.trim();
      if (d.isNotEmpty) return d;
    }
    return _pgSqlSessionDatabase(widget.connectionRow);
  }

  @override
  void initState() {
    super.initState();
    _delegate = PostgresSqlExecutionDelegate(
      connectionRow: widget.connectionRow,
      isReadOnly: widget.isReadOnly,
      effectiveDatabaseProvider: _effectiveSessionDatabase,
      autocommitProvider: () => _autocommit,
    );
    material.WidgetsBinding.instance.addPostFrameCallback((_) {
      _syncPostgresSqlTreeContext();
    });
  }

  @override
  void didUpdateWidget(covariant PostgresSqlWorkspace oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.connectionRow.id != widget.connectionRow.id) {
      _lastAppliedSqlContextToken = -1;
    }
    if (oldWidget.isReadOnly != widget.isReadOnly ||
        oldWidget.connectionRow.id != widget.connectionRow.id) {
      _delegate.dispose();
      _delegate = PostgresSqlExecutionDelegate(
        connectionRow: widget.connectionRow,
        isReadOnly: widget.isReadOnly,
        effectiveDatabaseProvider: _effectiveSessionDatabase,
        autocommitProvider: () => _autocommit,
      );
      _workspaceKey.currentState?.invalidateAllPanes();
    }
    _syncPostgresSqlTreeContext();
  }

  void _syncPostgresSqlTreeContext() {
    final ctx = widget.postgresSqlEditorContext;
    final tok = widget.postgresSqlEditorContextToken;
    if (ctx == null) {
      _lastAppliedSqlContextToken = tok;
      return;
    }
    if (tok == _lastAppliedSqlContextToken) return;
    _lastAppliedSqlContextToken = tok;
    _delegate.dropLease();

    final sql = postgresBrowseSelectSql(schema: ctx.schema, table: ctx.name);
    final ws = _workspaceKey.currentState;
    if (ws == null) return;

    if (ws.activeSession.controller.text.trim().isEmpty &&
        ws.activeSession.rows.isEmpty) {
      ws.activeSession.controller.value = material.TextEditingValue(
        text: sql,
        selection: material.TextSelection.collapsed(offset: sql.length),
      );
      ws.activeSession.title = ctx.name;
      ws.invalidatePane(ws.activeSession);
      ws.setState(() {});
    } else {
      ws.addNewTab(initialSql: sql, title: ctx.name);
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
      catalogDelegateFactory: () => PostgresSqlExecutionDelegate(
        connectionRow: widget.connectionRow,
        isReadOnly: true,
        effectiveDatabaseProvider: _effectiveSessionDatabase,
        // The catalog runs without the editor's implicit BEGIN, so opening the
        // diagram never opens a transaction in the editor.
        autocommitProvider: () => true,
      ),
      dialect: SqlDialect.postgres,
      sessionPrefix: 'pg',
      transactionOpenNotifier: widget.transactionOpenNotifier,
      isReadOnly: widget.isReadOnly,
      supportsAutocommit: true,
      initialAutocommit: _autocommit,
      onAutocommitChanged: (v) => _autocommit = v,
      supportsStmtTimeout: true,
      getStoredTimeoutSeconds: () =>
          AppSettings.instance.getPostgresSqlStmtTimeoutSeconds(),
      setStoredTimeoutSeconds: (v) =>
          AppSettings.instance.setPostgresSqlStmtTimeoutSeconds(v),
      effectiveDatabaseName: _effectiveSessionDatabase,
    );
  }
}
