import 'package:querya_desktop/core/database/table_schema_meta.dart';

/// Supported SQL dialects for DML mutation generation.
enum SqlDialect {
  postgres,
  mysql,
  sqlite,
}

extension SqlDialectLexing on SqlDialect {
  /// Whether `\'` inside `'...'` is an escaped quote. It is in MySQL; in
  /// PostgreSQL and SQLite a backslash is an ordinary character and `'C:\'`
  /// is a whole literal (PostgreSQL's `E'...'` strings are the exception).
  bool get backslashEscapesQuotes => this == SqlDialect.mysql;
}

/// Type of DML mutation.
enum MutationType {
  insert,
  update,
  delete,
}

/// A single generated DML statement.
class TableMutationStatement {
  const TableMutationStatement({
    required this.type,
    required this.sql,
    required this.description,
  });

  final MutationType type;
  final String sql;
  final String description;
}

/// A complete mutation plan containing atomic statements wrapped in a transaction.
class TableMutationPlan {
  const TableMutationPlan({
    required this.dialect,
    required this.tableName,
    this.schema,
    required this.statements,
    this.hasPrimaryKey = true,
  });

  final SqlDialect dialect;
  final String tableName;
  final String? schema;
  final List<TableMutationStatement> statements;
  final bool hasPrimaryKey;

  bool get isEmpty => statements.isEmpty;
  int get statementCount => statements.length;

  /// Returns the complete atomic transaction script.
  String toTransactionSql() {
    if (isEmpty) return '';

    final buffer = StringBuffer();
    switch (dialect) {
      case SqlDialect.postgres:
        buffer.writeln('BEGIN;');
      case SqlDialect.mysql:
        buffer.writeln('START TRANSACTION;');
      case SqlDialect.sqlite:
        buffer.writeln('BEGIN TRANSACTION;');
    }

    for (final stmt in statements) {
      buffer.writeln('${stmt.sql};');
    }

    buffer.writeln('COMMIT;');
    return buffer.toString();
  }
}

/// Atomic DML mutation generator for PostgreSQL, MySQL, and SQLite.
abstract final class TableMutationEngine {
  /// Quotes an SQL identifier according to the target [dialect].
  static String quoteIdentifier(String identifier, SqlDialect dialect) {
    switch (dialect) {
      case SqlDialect.mysql:
        return '`${identifier.replaceAll('`', '``')}`';
      case SqlDialect.postgres:
      case SqlDialect.sqlite:
        return '"${identifier.replaceAll('"', '""')}"';
    }
  }

  /// Quotes a qualified table name (e.g. `"public"."users"`).
  static String quoteQualifiedTable(
    String table, {
    String? schema,
    required SqlDialect dialect,
  }) {
    final quotedTable = quoteIdentifier(table, dialect);
    if (schema != null && schema.isNotEmpty && dialect != SqlDialect.sqlite) {
      final quotedSchema = quoteIdentifier(schema, dialect);
      return '$quotedSchema.$quotedTable';
    }
    return quotedTable;
  }

  static bool _isTextType(String dataTypeName) {
    final lower = dataTypeName.toLowerCase().trim();
    return lower.contains('char') ||
        lower.contains('text') ||
        lower.contains('varchar') ||
        lower.contains('string') ||
        lower.contains('uuid') ||
        lower.contains('json') ||
        lower.contains('xml') ||
        lower.contains('clob') ||
        lower.contains('enum') ||
        lower.contains('citext') ||
        lower.contains('name') ||
        lower.contains('bpchar');
  }

  static bool _isBoolType(String dataTypeName) {
    final lower = dataTypeName.toLowerCase().trim();
    return lower == 'bool' ||
        lower == 'boolean' ||
        lower.startsWith('tinyint(1)');
  }

  static bool _isNumericType(String dataTypeName) {
    // Whole-word family match, not loose `contains`: `point`/`interval`
    // contain "int" yet are not numeric — their values must not inline
    // bare (#2025, mirroring the Rust `is_numeric_type`).
    final lower = dataTypeName.toLowerCase().trim();
    // Base name without params / array suffixes: `numeric(10,2)` → `numeric`.
    final base = lower.split(RegExp(r'[\(\[]')).first.trim();
    const exactNumeric = {
      'integer',
      'double',
      'double precision',
      'decimal',
      'numeric',
      'real',
      'number',
      'tinyint',
      'smallint',
      'bigint',
      'mediumint',
      'money',
    };
    if (exactNumeric.contains(base)) return true;
    // Digit-suffixed families: int, int2/4/8, float4/8, serial2/4/8.
    for (final prefix in const ['int', 'float', 'serial']) {
      if (base.startsWith(prefix)) {
        final rest = base.substring(prefix.length);
        if (rest.isEmpty || RegExp(r'^\d*$').hasMatch(rest)) return true;
      }
    }
    // Prefixed serials: bigserial, smallserial.
    return base.endsWith('serial');
  }

  static bool _isBinaryType(String dataTypeName) {
    final lower = dataTypeName.toLowerCase().trim();
    return lower.contains('blob') ||
        lower.contains('bytea') ||
        lower.contains('binary') ||
        lower.contains('varbinary') ||
        lower == 'raw' ||
        lower == 'image' ||
        lower.startsWith('bit');
  }

  static bool _isArrayType(String dataTypeName) {
    final lower = dataTypeName.toLowerCase().trim();
    if (lower.contains('[]')) return true;
    if (lower == 'array') return true;
    return lower.startsWith('_') && !lower.contains(' ');
  }

  /// Public alias of [_isBoolType] for grid display / validators.
  static bool isBoolType(String dataTypeName) => _isBoolType(dataTypeName);

  /// Public alias of [_isBinaryType] for grid display / validators.
  static bool isBinaryType(String dataTypeName) => _isBinaryType(dataTypeName);

  static const String kNullSentinel = '\u0000__QUERYA_NULL__\u0000';

  /// Formats a cell string value safely as an SQL literal or `NULL`.
  /// If [dataTypeName] is provided, formats according to the column type semantics.
  static String formatLiteral(
    String value,
    SqlDialect dialect, {
    String? dataTypeName,
    bool isExplicitNull = false,
  }) {
    if (isExplicitNull || value == kNullSentinel) {
      return 'NULL';
    }

    final trimmed = value.trim();

    if (dataTypeName != null && dataTypeName.isNotEmpty) {
      if (_isArrayType(dataTypeName)) {
        if (trimmed == 'NULL' || trimmed == 'null') {
          return 'NULL';
        }
        return _formatStringLiteral(value, dialect);
      }

      if (_isBinaryType(dataTypeName)) {
        if (trimmed == 'NULL' || trimmed == 'null') {
          return 'NULL';
        }
        var hex = trimmed;
        if (hex.startsWith(r'\x') ||
            hex.startsWith(r'\X') ||
            hex.startsWith('0x') ||
            hex.startsWith('0X')) {
          hex = hex.substring(2);
        } else if ((hex.startsWith("x'") || hex.startsWith("X'")) &&
            hex.endsWith("'")) {
          hex = hex.substring(2, hex.length - 1);
        }
        final cleanHex = hex.replaceAll(RegExp(r'[^0-9a-fA-F]'), '');
        switch (dialect) {
          case SqlDialect.postgres:
            return "'\\x$cleanHex'::bytea";
          case SqlDialect.mysql:
          case SqlDialect.sqlite:
            return "X'$cleanHex'";
        }
      }

      if (_isTextType(dataTypeName)) {
        // String columns: preserve literal 'NULL' or 'null' as a text string
        return _formatStringLiteral(value, dialect);
      }

      if (_isBoolType(dataTypeName)) {
        if (trimmed == 'NULL' || trimmed == 'null') {
          return 'NULL';
        }
        if (trimmed.toLowerCase() == 'true' || trimmed == '1') {
          return dialect == SqlDialect.sqlite ? '1' : 'TRUE';
        }
        if (trimmed.toLowerCase() == 'false' || trimmed == '0') {
          return dialect == SqlDialect.sqlite ? '0' : 'FALSE';
        }
      }

      if (_isNumericType(dataTypeName)) {
        if (trimmed == 'NULL' || trimmed == 'null') {
          return 'NULL';
        }
        if (RegExp(r'^-?\d+(\.\d+)?$').hasMatch(trimmed)) {
          return trimmed;
        }
      }

      // Known non-numeric type (point, interval, a stray "1.5" in a bool
      // column): the column decides — plain numbers get quoted here instead
      // of falling through to the untyped bare inlining (#2025).
      if (RegExp(r'^-?\d+(\.\d+)?$').hasMatch(trimmed)) {
        return _formatStringLiteral(value, dialect);
      }
    }

    if (value == 'NULL' || value == 'null') {
      return 'NULL';
    }

    // Fallback heuristic:
    // Leading zeros with more digits (e.g. '01234', '007') are preserved as strings
    if (RegExp(r'^0\d+$').hasMatch(trimmed)) {
      return _formatStringLiteral(value, dialect);
    }

    // Number literals (integer or floating point, e.g. '123', '0', '0.45', '-5.2')
    if (RegExp(r'^-?\d+(\.\d+)?$').hasMatch(trimmed)) {
      return trimmed;
    }

    // Boolean literals
    if (trimmed.toLowerCase() == 'true') {
      return dialect == SqlDialect.sqlite ? '1' : 'TRUE';
    }
    if (trimmed.toLowerCase() == 'false') {
      return dialect == SqlDialect.sqlite ? '0' : 'FALSE';
    }

    // String literal with single quote escape and MySQL backslash escape
    return _formatStringLiteral(value, dialect);
  }

  static String _formatStringLiteral(String value, SqlDialect dialect) {
    var escaped = value;
    if (dialect == SqlDialect.mysql) {
      escaped = escaped.replaceAll(r'\', r'\\');
    }
    escaped = escaped.replaceAll("'", "''");
    return "'$escaped'";
  }

  /// Generates a [TableMutationPlan] from in-memory staged changes.
  static TableMutationPlan generatePlan({
    required SqlDialect dialect,
    required String tableName,
    String? schema,
    required List<String> columns,
    required List<String> primaryKeys,
    required List<List<String>> originalRows,
    required Map<int, Map<int, String>> modifiedCells,
    required List<List<String>> insertedRows,
    required Set<int> deletedRowIndices,
    Map<String, String>? columnDataTypes,
    Map<String, TableColumnMeta>? columnMeta,
  }) {
    // Types for WHERE matching: explicit columnDataTypes win, columnMeta fills
    // the gaps so text columns keep literal 'NULL' strings (#1368).
    final whereColumnTypes = <String, String>{
      if (columnMeta != null)
        for (final e in columnMeta.entries)
          if (e.value.dataType.isNotEmpty) e.key: e.value.dataType,
      ...?columnDataTypes,
    };
    final statements = <TableMutationStatement>[];
    final tableRef = quoteQualifiedTable(
      tableName,
      schema: schema,
      dialect: dialect,
    );

    // 1. Generate UPDATE statements for modified cells
    for (final entry in modifiedCells.entries) {
      final rowIndex = entry.key;
      final rowModifications = entry.value;

      // Skip if this original row was deleted
      if (deletedRowIndices.contains(rowIndex)) continue;
      if (rowIndex >= originalRows.length) continue;

      final origRow = originalRows[rowIndex];
      final setClauses = <String>[];

      for (final mod in rowModifications.entries) {
        final colIndex = mod.key;
        final stagedVal = mod.value;
        if (colIndex < columns.length) {
          final colName = columns[colIndex];
          final quotedCol =
              quoteIdentifier(unquoteIdentifier(colName), dialect);
          final colType = _lookupDataType(columnDataTypes, colName);
          final literal =
              formatLiteral(stagedVal, dialect, dataTypeName: colType);
          setClauses.add('$quotedCol = $literal');
        }
      }

      if (setClauses.isNotEmpty) {
        final whereClause = _buildWhereClause(
          columns: columns,
          primaryKeys: primaryKeys,
          row: origRow,
          dialect: dialect,
          columnDataTypes: whereColumnTypes,
        );

        final sql =
            'UPDATE $tableRef SET ${setClauses.join(', ')} WHERE $whereClause';
        statements.add(
          TableMutationStatement(
            type: MutationType.update,
            sql: sql,
            description: 'Update row ${rowIndex + 1}',
          ),
        );
      }
    }

    // 2. Generate INSERT statements for inserted rows
    for (var i = 0; i < insertedRows.length; i++) {
      final row = insertedRows[i];
      final colNames = <String>[];
      final values = <String>[];

      for (var c = 0; c < columns.length; c++) {
        final colName = columns[c];
        final meta = _lookupColumnMeta(columnMeta, colName);
        if (meta?.omitOnInsert == true) continue;

        final cellVal = c < row.length ? row[c] : (meta == null ? 'NULL' : '');
        if (meta != null &&
            _isBlankInsertCell(cellVal) &&
            (meta.hasServerDefault || meta.isNullable)) {
          continue;
        }

        final quotedCol = quoteIdentifier(unquoteIdentifier(colName), dialect);
        final colType =
            _lookupDataType(columnDataTypes, colName) ?? meta?.dataType;
        colNames.add(quotedCol);
        values.add(formatLiteral(cellVal, dialect, dataTypeName: colType));
      }

      final String sql;
      if (colNames.isEmpty) {
        sql = dialect == SqlDialect.mysql
            ? 'INSERT INTO $tableRef () VALUES ()'
            : 'INSERT INTO $tableRef DEFAULT VALUES';
      } else {
        sql =
            'INSERT INTO $tableRef (${colNames.join(', ')}) VALUES (${values.join(', ')})';
      }
      statements.add(
        TableMutationStatement(
          type: MutationType.insert,
          sql: sql,
          description: 'Insert new row ${i + 1}',
        ),
      );
    }

    // 3. Generate DELETE statements for deleted rows
    for (final rowIndex in deletedRowIndices) {
      if (rowIndex < originalRows.length) {
        final origRow = originalRows[rowIndex];
        final whereClause = _buildWhereClause(
          columns: columns,
          primaryKeys: primaryKeys,
          row: origRow,
          dialect: dialect,
          columnDataTypes: whereColumnTypes,
        );

        final sql = 'DELETE FROM $tableRef WHERE $whereClause';
        statements.add(
          TableMutationStatement(
            type: MutationType.delete,
            sql: sql,
            description: 'Delete row ${rowIndex + 1}',
          ),
        );
      }
    }

    return TableMutationPlan(
      dialect: dialect,
      tableName: tableName,
      schema: schema,
      statements: statements,
      hasPrimaryKey:
          _hasMatchingPrimaryKey(columns: columns, primaryKeys: primaryKeys),
    );
  }

  /// Strips enclosing quotes (`"`, ``` ` ```, or `[]`) from an identifier if present.
  static String unquoteIdentifier(String identifier) {
    var s = identifier.trim();
    if ((s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
        (s.startsWith('`') && s.endsWith('`') && s.length >= 2) ||
        (s.startsWith('[') && s.endsWith(']') && s.length >= 2)) {
      s = s.substring(1, s.length - 1);
    }
    return s;
  }

  /// Normalizes an identifier by stripping enclosing quotes and lowercasing.
  static String normalizeIdentifier(String identifier) {
    return unquoteIdentifier(identifier).toLowerCase();
  }

  static String? _lookupDataType(
      Map<String, String>? columnDataTypes, String colName) {
    if (columnDataTypes == null || columnDataTypes.isEmpty) return null;
    if (columnDataTypes.containsKey(colName)) return columnDataTypes[colName];
    final unquoted = unquoteIdentifier(colName);
    if (columnDataTypes.containsKey(unquoted)) return columnDataTypes[unquoted];
    final norm = normalizeIdentifier(colName);
    for (final entry in columnDataTypes.entries) {
      if (normalizeIdentifier(entry.key) == norm) {
        return entry.value;
      }
    }
    return null;
  }

  /// Column names the plan's literals depend on but whose declared type is
  /// missing or empty — the Dart mirror of Rust `untyped_plan_columns`
  /// (#2187 review): modified cells (UPDATE SET), every column when rows
  /// are inserted, and the WHERE columns (primary keys, or all of them
  /// when no PK matches, mirroring the where-clause fallback).
  static List<String> untypedPlanColumns({
    required List<String> columns,
    required List<String> primaryKeys,
    required Map<int, Map<int, String>> modifiedCells,
    required List<List<String>> insertedRows,
    Map<String, String>? columnDataTypes,
  }) {
    final needed = <int>{};
    for (final mods in modifiedCells.values) {
      needed.addAll(mods.keys);
    }
    if (insertedRows.isNotEmpty) {
      for (var i = 0; i < columns.length; i++) {
        needed.add(i);
      }
    }
    final pkPositions = <int>[];
    for (final pk in primaryKeys) {
      var idx = columns.indexOf(pk);
      if (idx < 0) {
        final norm = normalizeIdentifier(pk);
        idx = columns.indexWhere((c) => normalizeIdentifier(c) == norm);
      }
      if (idx >= 0) pkPositions.add(idx);
    }
    if (pkPositions.isEmpty) {
      for (var i = 0; i < columns.length; i++) {
        needed.add(i);
      }
    } else {
      needed.addAll(pkPositions);
    }
    final untyped = <String>[];
    for (var i = 0; i < columns.length; i++) {
      if (!needed.contains(i)) continue;
      final dt = _lookupDataType(columnDataTypes, columns[i]);
      if (dt == null || dt.trim().isEmpty) untyped.add(columns[i]);
    }
    return untyped;
  }

  static TableColumnMeta? _lookupColumnMeta(
    Map<String, TableColumnMeta>? columnMeta,
    String colName,
  ) {
    if (columnMeta == null || columnMeta.isEmpty) return null;
    if (columnMeta.containsKey(colName)) return columnMeta[colName];
    final unquoted = unquoteIdentifier(colName);
    if (columnMeta.containsKey(unquoted)) return columnMeta[unquoted];
    final norm = normalizeIdentifier(colName);
    for (final entry in columnMeta.entries) {
      if (normalizeIdentifier(entry.key) == norm) {
        return entry.value;
      }
    }
    return null;
  }

  static bool _hasMatchingPrimaryKey({
    required List<String> columns,
    required List<String> primaryKeys,
  }) {
    if (primaryKeys.isEmpty) return false;
    // Every key column: a composite key with one column missing cannot
    // address a single row.
    return primaryKeys.every((pk) {
      if (columns.contains(pk)) return true;
      final normPk = normalizeIdentifier(pk);
      return columns.any((c) => normalizeIdentifier(c) == normPk);
    });
  }

  static String _buildWhereClause({
    required List<String> columns,
    required List<String> primaryKeys,
    required List<String> row,
    required SqlDialect dialect,
    Map<String, String>? columnDataTypes,
  }) {
    final clauses = <String>[];

    if (primaryKeys.isNotEmpty) {
      for (final pk in primaryKeys) {
        var colIdx = columns.indexOf(pk);
        if (colIdx == -1) {
          final normPk = normalizeIdentifier(pk);
          colIdx = columns.indexWhere((c) => normalizeIdentifier(c) == normPk);
        }
        if (colIdx != -1 && colIdx < row.length) {
          final matchedCol = columns[colIdx];
          final colName =
              quoteIdentifier(unquoteIdentifier(matchedCol), dialect);
          final val = row[colIdx];
          final colType = _lookupDataType(columnDataTypes, matchedCol) ??
              _lookupDataType(columnDataTypes, pk);

          final isText = colType != null && _isTextType(colType);
          if (val == kNullSentinel ||
              (!isText && (val == 'NULL' || val == 'null'))) {
            clauses.add('$colName IS NULL');
          } else {
            clauses.add(
                '$colName = ${formatLiteral(val, dialect, dataTypeName: colType)}');
          }
        }
      }
    }

    // Fallback: if no primary keys found or matched, match all columns
    if (clauses.isEmpty) {
      for (var c = 0; c < columns.length; c++) {
        final colName = columns[c];
        final quotedCol = quoteIdentifier(unquoteIdentifier(colName), dialect);
        final val = c < row.length ? row[c] : kNullSentinel;
        final colType = _lookupDataType(columnDataTypes, colName);

        final isText = colType != null && _isTextType(colType);
        if (val == kNullSentinel ||
            (!isText && (val == 'NULL' || val == 'null'))) {
          clauses.add('$quotedCol IS NULL');
        } else {
          clauses.add(
              '$quotedCol = ${formatLiteral(val, dialect, dataTypeName: colType)}');
        }
      }
    }

    return clauses.join(' AND ');
  }

  static bool _isBlankInsertCell(String value) {
    if (value == kNullSentinel) return true;
    return value.trim().isEmpty;
  }
}

/// Throws unless a staged single-row DML statement matched exactly one row.
///
/// 0 rows means a stale key or concurrent delete; 2+ rows means an unkeyed
/// table has duplicates and the statement would silently rewrite all of them.
/// Callers run statements in a transaction, so throwing rolls the batch back.
void expectDmlMatchedRows(int affectedRows) {
  if (affectedRows == 1) return;
  if (affectedRows > 1) {
    throw StateError(
      'Save failed: a statement matched $affectedRows rows instead of 1. '
      'The table has duplicate rows or no unique key. '
      'No changes were applied.',
    );
  }
  throw StateError(
    'Save failed: a statement matched 0 rows. '
    'The row may have been changed or deleted. Refresh and try again.',
  );
}
