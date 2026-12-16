import 'package:querya_desktop/core/database/postgres_result_cells.dart';
import 'package:querya_desktop/core/database/postgres_service.dart';
import 'package:querya_desktop/core/database/postgres_sql.dart';
import 'package:querya_desktop/core/database/query_plan.dart';
import 'package:querya_desktop/core/database/result_columns_builder.dart';
import 'package:querya_desktop/core/database/sql_execution_delegate.dart';
import 'package:querya_desktop/core/database/sql_result_grid_schema.dart';
import 'package:querya_desktop/core/database/sql_table_target_extractor.dart';
import 'package:querya_desktop/core/database/table_mutation_engine.dart';
import 'package:querya_desktop/core/database/table_schema_meta.dart';
import 'package:querya_desktop/core/storage/app_settings.dart';
import 'package:querya_desktop/core/storage/local_db.dart';

/// Execution delegate for PostgreSQL connections.
class PostgresSqlExecutionDelegate extends BaseSqlExecutionDelegate {
  PostgresSqlExecutionDelegate({
    required this.connectionRow,
    required this.isReadOnly,
    required this.effectiveDatabaseProvider,
    required this.autocommitProvider,
    this.isMcp = false,
  });

  final ConnectionRow connectionRow;
  final bool isReadOnly;

  /// MCP delegates run on the MCP session of their own, not the user's.
  final bool isMcp;

  PgSessionMode get _sessionMode => isMcp
      ? PgSessionMode.mcp
      : (isReadOnly ? PgSessionMode.readOnly : PgSessionMode.readWrite);
  final String Function() effectiveDatabaseProvider;
  final bool Function() autocommitProvider;

  PgLease? _lease;
  String? _interruptDatabase;

  PgLease? get lease => _lease;

  Future<void> ensureLease() async {
    if (_lease != null && _lease!.connection.isConnected) return;
    dropLease();
    final db = effectiveDatabaseProvider();
    final lease = await PostgresService.instance.acquire(
      connectionRow,
      database: db,
      mode: _sessionMode,
    );
    _lease = lease;
    _interruptDatabase = db;
  }

  void dropLease() {
    _lease?.release();
    _lease = null;
    _interruptDatabase = null;
  }

  @override
  bool get supportsTransactions => true;

  @override
  Future<bool?> checkTransactionOpen() async {
    final conn = _lease?.connection;
    if (conn == null || !conn.isConnected) {
      return null;
    }
    return conn.inOpenTransaction();
  }

  @override
  Future<void> runTransactionCommand(String command, {Duration? timeout}) async {
    await ensureLease();
    final conn = _lease?.connection;
    if (conn == null || !conn.isConnected) {
      throw StateError('Could not connect to PostgreSQL.');
    }
    await conn.execute(command, timeout: timeout);
  }

  @override
  Future<SqlExecutionResult> executeQuery(
    String sql, {
    int? limit,
    Duration? timeout,
  }) async {
    await ensureLease();
    final conn = _lease?.connection;
    if (conn == null || !conn.isConnected) {
      throw StateError('Could not connect to PostgreSQL.');
    }

    final cap = limit ?? kDefaultSqlResultMaxRows;
    final effectiveSql = injectSqlLimit(sql, cap);

    if (!autocommitProvider()) {
      final inTx = await conn.inOpenTransaction() ?? false;
      if (!inTx && !shouldSkipImplicitBegin(effectiveSql)) {
        await conn.execute('BEGIN', timeout: timeout);
      }
    }

    final result = await conn.execute(effectiveSql, timeout: timeout);

    final schema = result.schema;
    final cols = <String>[];
    for (var i = 0; i < schema.columns.length; i++) {
      final c = schema.columns[i];
      cols.add(
        c.columnName?.isNotEmpty == true ? c.columnName! : '[$i]',
      );
    }

    final builder = ResultColumnsBuilder(
      cols,
      cellFormatter: (val, colIndex) {
        final typeOid = colIndex < schema.columns.length
            ? schema.columns[colIndex].typeOid
            : null;
        return postgresResultCellToDisplayString(val, typeOid: typeOid);
      },
    );
    var n = 0;
    for (final row in result) {
      if (n >= cap) break;
      builder.addRow(row);
      n++;
    }
    final dataset = builder.build();

    final isTruncated = result.length >= cap;
    final statusMsg = formatStatusMessage(
      columnCount: cols.length,
      rowCount: dataset.rowCount,
      affectedRows: result.affectedRows,
      isTruncated: isTruncated,
      cap: cap,
      successPrefix: 'Command completed.',
    );

    return SqlExecutionResult.fromDataset(
      dataset: dataset,
      affectedRows: result.affectedRows,
      statusMessage: statusMsg,
      isTruncated: isTruncated,
    );
  }

  @override
  Future<PlanNode?> explainTree(String sql) async {
    await ensureLease();
    final conn = _lease?.connection;
    if (conn == null || !conn.isConnected) return null;
    final res = await conn.execute('EXPLAIN (FORMAT JSON) $sql');
    if (res.isEmpty) return null;
    return QueryPlanParser.fromPostgresJson(res.first.first);
  }

  @override
  Future<String> explainQuery(String sql) async {
    await ensureLease();
    final conn = _lease?.connection;
    if (conn == null || !conn.isConnected) {
      throw StateError('Could not connect to PostgreSQL.');
    }
    final res = await conn.execute('EXPLAIN $sql');
    return res.map((r) => r.first.toString()).join('\n');
  }

  @override
  Future<void> cancelQuery() async {
    PostgresService.instance.interrupt(
      connectionRow,
      database: _interruptDatabase ?? effectiveDatabaseProvider(),
      mode: _sessionMode,
    );
    await _lease?.connection.forceClose();
    dropLease();
  }

  @override
  Future<SqlResultGridSchema> resolveTableSchema(
    String userSql,
    List<String> columns,
  ) async {
    final conn = _lease?.connection;
    if (conn == null || !conn.isConnected) {
      return SqlResultGridSchema.none;
    }
    final target = SqlTableTargetExtractor.extract(userSql);
    if (target != null && columns.isNotEmpty) {
      return SqlResultGridSchema.fromLoad(
        await loadTableViewSchema(
          () => conn.getTableSchema(
            schema: target.schema ?? 'public',
            table: target.tableName,
          ),
        ),
      );
    }
    return SqlResultGridSchema.none;
  }

  @override
  Future<void> applyStagedMutations({
    required TableMutationPlan plan,
    Duration? timeout,
  }) async {
    await ensureLease();
    final conn = _lease?.connection;
    if (conn == null || !conn.isConnected) {
      throw StateError('Could not connect to PostgreSQL.');
    }

    await runPostgresStatementsInTransaction(
      (sql) async {
        final result = await conn.execute(sql, timeout: timeout);
        if (sql != 'BEGIN' && sql != 'COMMIT' && sql != 'ROLLBACK') {
          expectDmlMatchedRows(result.affectedRows);
        }
      },
      plan.statements.map((s) => s.sql),
    );
  }

  @override
  void dispose() {
    dropLease();
  }
}
