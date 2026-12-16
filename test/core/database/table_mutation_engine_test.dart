import 'package:flutter_test/flutter_test.dart';
import 'package:querya_desktop/core/database/table_mutation_engine.dart';
import 'package:querya_desktop/core/database/table_schema_meta.dart';

void main() {
  group('TableSchemaMeta', () {
    test('serializes and deserializes correctly', () {
      const meta = TableSchemaMeta(
        tableName: 'users',
        schema: 'public',
        columns: [
          TableColumnMeta(
            name: 'id',
            dataType: 'integer',
            isNullable: false,
            isPrimaryKey: true,
            primaryKeyPosition: 1,
          ),
          TableColumnMeta(
            name: 'email',
            dataType: 'varchar',
            isNullable: true,
          ),
        ],
        primaryKeys: ['id'],
      );

      final json = meta.toJson();
      final restored = TableSchemaMeta.fromJson(json);

      expect(restored.tableName, 'users');
      expect(restored.schema, 'public');
      expect(restored.hasPrimaryKey, isTrue);
      expect(restored.primaryKeys, ['id']);
      expect(restored.columns.length, 2);
      expect(restored.getColumn('id')?.isPrimaryKey, isTrue);
      expect(restored.getColumn('email')?.isNullable, isTrue);
      expect(restored.getColumn('id')?.omitOnInsert, isFalse);
    });

    test('round-trips omitOnInsert and hasServerDefault', () {
      const meta = TableSchemaMeta(
        tableName: 'users',
        columns: [
          TableColumnMeta(
            name: 'id',
            dataType: 'integer',
            omitOnInsert: true,
            hasServerDefault: true,
          ),
        ],
      );
      final restored = TableSchemaMeta.fromJson(meta.toJson());
      expect(restored.getColumn('id')?.omitOnInsert, isTrue);
      expect(restored.getColumn('id')?.hasServerDefault, isTrue);
    });
  });

  group('TableMutationEngine', () {
    const columns = ['id', 'username', 'age', 'active'];
    const originalRows = [
      ['1', 'alice', '30', 'true'],
      ['2', 'bob', '25', 'false'],
    ];

    test(
        'generates UPDATE statement for modified cells with single PK in Postgres dialect',
        () {
      final plan = TableMutationEngine.generatePlan(
        dialect: SqlDialect.postgres,
        tableName: 'users',
        schema: 'public',
        columns: columns,
        primaryKeys: ['id'],
        originalRows: originalRows,
        modifiedCells: {
          0: {1: 'alice_updated', 2: '31'},
        },
        insertedRows: [],
        deletedRowIndices: {},
      );

      expect(plan.statementCount, 1);
      final stmt = plan.statements.first;
      expect(stmt.type, MutationType.update);
      expect(
        stmt.sql,
        'UPDATE "public"."users" SET "username" = \'alice_updated\', "age" = 31 WHERE "id" = 1',
      );

      final tx = plan.toTransactionSql();
      expect(tx.startsWith('BEGIN;'), isTrue);
      expect(tx.endsWith('COMMIT;\n'), isTrue);
    });

    test('addresses unkeyed SQLite rows by implicit rowid in UPDATE and DELETE',
        () {
      final plan = TableMutationEngine.generatePlan(
        dialect: SqlDialect.sqlite,
        tableName: 'notes',
        columns: const ['rowid', 'body'],
        primaryKeys: ['rowid'],
        originalRows: const [
          ['7', 'dup'],
          ['8', 'dup'],
        ],
        modifiedCells: {
          0: {1: 'edited'},
        },
        insertedRows: [],
        deletedRowIndices: {1},
      );

      expect(plan.statementCount, 2);
      expect(
        plan.statements[0].sql,
        'UPDATE "notes" SET "body" = \'edited\' WHERE "rowid" = 7',
      );
      expect(plan.statements[1].sql, 'DELETE FROM "notes" WHERE "rowid" = 8');
    });

    test('generates UPDATE statement for MySQL dialect with backticks', () {
      final plan = TableMutationEngine.generatePlan(
        dialect: SqlDialect.mysql,
        tableName: 'users',
        schema: 'mydb',
        columns: columns,
        primaryKeys: ['id'],
        originalRows: originalRows,
        modifiedCells: {
          1: {3: 'true'},
        },
        insertedRows: [],
        deletedRowIndices: {},
      );

      expect(plan.statementCount, 1);
      final stmt = plan.statements.first;
      expect(stmt.type, MutationType.update);
      expect(
        stmt.sql,
        'UPDATE `mydb`.`users` SET `active` = TRUE WHERE `id` = 2',
      );

      final tx = plan.toTransactionSql();
      expect(tx.startsWith('START TRANSACTION;'), isTrue);
      expect(tx.contains('COMMIT;'), isTrue);
    });

    test('generates INSERT statement with NULL values in SQLite dialect', () {
      final plan = TableMutationEngine.generatePlan(
        dialect: SqlDialect.sqlite,
        tableName: 'users',
        columns: columns,
        primaryKeys: ['id'],
        originalRows: originalRows,
        modifiedCells: {},
        insertedRows: [
          ['3', 'charlie', 'NULL', 'false'],
        ],
        deletedRowIndices: {},
      );

      expect(plan.statementCount, 1);
      final stmt = plan.statements.first;
      expect(stmt.type, MutationType.insert);
      expect(
        stmt.sql,
        'INSERT INTO "users" ("id", "username", "age", "active") VALUES (3, \'charlie\', NULL, 0)',
      );

      final tx = plan.toTransactionSql();
      expect(tx.startsWith('BEGIN TRANSACTION;'), isTrue);
    });

    test('generates DELETE statement for deleted row index', () {
      final plan = TableMutationEngine.generatePlan(
        dialect: SqlDialect.postgres,
        tableName: 'users',
        schema: 'public',
        columns: columns,
        primaryKeys: ['id'],
        originalRows: originalRows,
        modifiedCells: {},
        insertedRows: [],
        deletedRowIndices: {0},
      );

      expect(plan.statementCount, 1);
      final stmt = plan.statements.first;
      expect(stmt.type, MutationType.delete);
      expect(stmt.sql, 'DELETE FROM "public"."users" WHERE "id" = 1');
    });

    test('handles composite primary keys in WHERE clause', () {
      const compositeCols = ['tenant_id', 'user_id', 'role'];
      const compositeRows = [
        ['100', '1', 'admin'],
      ];

      final plan = TableMutationEngine.generatePlan(
        dialect: SqlDialect.postgres,
        tableName: 'user_roles',
        columns: compositeCols,
        primaryKeys: ['tenant_id', 'user_id'],
        originalRows: compositeRows,
        modifiedCells: {
          0: {2: 'superadmin'},
        },
        insertedRows: [],
        deletedRowIndices: {},
      );

      expect(plan.statementCount, 1);
      expect(
        plan.statements.first.sql,
        'UPDATE "user_roles" SET "role" = \'superadmin\' WHERE "tenant_id" = 100 AND "user_id" = 1',
      );
    });

    test('falls back to all columns when no primary key is specified', () {
      const noPkCols = ['category', 'description'];
      const noPkRows = [
        ['sales', 'retail store'],
      ];

      final plan = TableMutationEngine.generatePlan(
        dialect: SqlDialect.postgres,
        tableName: 'tags',
        columns: noPkCols,
        primaryKeys: [],
        originalRows: noPkRows,
        modifiedCells: {
          0: {1: 'online store'},
        },
        insertedRows: [],
        deletedRowIndices: {},
      );

      expect(plan.statementCount, 1);
      expect(
        plan.statements.first.sql,
        'UPDATE "tags" SET "description" = \'online store\' WHERE "category" = \'sales\' AND "description" = \'retail store\'',
      );
    });

    test(
        'preserves leading zeros and boolean strings in string columns with columnDataTypes',
        () {
      const stringCols = ['id', 'zip_code', 'is_flag_str'];
      const stringRows = [
        ['1', '01234', 'true'],
      ];

      final plan = TableMutationEngine.generatePlan(
        dialect: SqlDialect.postgres,
        tableName: 'addresses',
        columns: stringCols,
        primaryKeys: ['id'],
        originalRows: stringRows,
        modifiedCells: {
          0: {1: '00789', 2: 'false'},
        },
        insertedRows: [
          ['2', '04560', 'true'],
        ],
        deletedRowIndices: {},
        columnDataTypes: {
          'id': 'int',
          'zip_code': 'varchar(10)',
          'is_flag_str': 'text',
        },
      );

      expect(plan.statementCount, 2);
      expect(
        plan.statements[0].sql,
        'UPDATE "addresses" SET "zip_code" = \'00789\', "is_flag_str" = \'false\' WHERE "id" = 1',
      );
      expect(
        plan.statements[1].sql,
        'INSERT INTO "addresses" ("id", "zip_code", "is_flag_str") VALUES (2, \'04560\', \'true\')',
      );
    });

    test(
        'preserves leading zeros in fallback heuristic without columnDataTypes',
        () {
      expect(
        TableMutationEngine.formatLiteral('01234', SqlDialect.postgres),
        '\'01234\'',
      );
      expect(
        TableMutationEngine.formatLiteral('007', SqlDialect.mysql),
        '\'007\'',
      );
      expect(
        TableMutationEngine.formatLiteral('0', SqlDialect.sqlite),
        '0',
      );
      expect(
        TableMutationEngine.formatLiteral('123', SqlDialect.postgres),
        '123',
      );
    });

    test('differentiates literal NULL string from SQL NULL', () {
      // For string column: 'NULL' is preserved as string literal ''NULL''
      expect(
        TableMutationEngine.formatLiteral(
          'NULL',
          SqlDialect.postgres,
          dataTypeName: 'varchar',
        ),
        '\'NULL\'',
      );

      // Explicit SQL NULL via sentinel is emitted as bare NULL
      expect(
        TableMutationEngine.formatLiteral(
          TableMutationEngine.kNullSentinel,
          SqlDialect.postgres,
          dataTypeName: 'varchar',
        ),
        'NULL',
      );

      // Fallback without dataTypeName still handles 'NULL' as bare NULL
      expect(
        TableMutationEngine.formatLiteral('NULL', SqlDialect.postgres),
        'NULL',
      );
    });

    test('formats binary and BLOB literals correctly across dialects', () {
      // PostgreSQL bytea
      expect(
        TableMutationEngine.formatLiteral(
          r'\xDEADBEEF',
          SqlDialect.postgres,
          dataTypeName: 'bytea',
        ),
        r"'\xDEADBEEF'::bytea",
      );

      // MySQL blob / varbinary
      expect(
        TableMutationEngine.formatLiteral(
          '0x12AB',
          SqlDialect.mysql,
          dataTypeName: 'blob',
        ),
        "X'12AB'",
      );

      // SQLite blob
      expect(
        TableMutationEngine.formatLiteral(
          "X'CAFE'",
          SqlDialect.sqlite,
          dataTypeName: 'blob',
        ),
        "X'CAFE'",
      );

      // MySQL BOOLEAN stored as tinyint(1)
      expect(
        TableMutationEngine.formatLiteral(
          '1',
          SqlDialect.mysql,
          dataTypeName: 'tinyint(1)',
        ),
        'TRUE',
      );

      // NULL for binary
      expect(
        TableMutationEngine.formatLiteral(
          'NULL',
          SqlDialect.postgres,
          dataTypeName: 'bytea',
        ),
        'NULL',
      );
    });

    test('escapes backslashes in MySQL dialect string literals', () {
      // Path with backslashes in MySQL
      expect(
        TableMutationEngine.formatLiteral(
          r'C:\Program Files\App\',
          SqlDialect.mysql,
        ),
        r"'C:\\Program Files\\App\\'",
      );

      // Trailing backslash with single quote
      expect(
        TableMutationEngine.formatLiteral(
          r"test\'end",
          SqlDialect.mysql,
        ),
        r"'test\\''end'",
      );

      // Postgres does not escape backslashes with double backslash
      expect(
        TableMutationEngine.formatLiteral(
          r'C:\Program Files\',
          SqlDialect.postgres,
        ),
        r"'C:\Program Files\'",
      );
    });

    test('omits GENERATED ALWAYS identity column on Postgres INSERT', () {
      final plan = TableMutationEngine.generatePlan(
        dialect: SqlDialect.postgres,
        tableName: 'users',
        schema: 'public',
        columns: ['id', 'email'],
        primaryKeys: ['id'],
        originalRows: const [],
        modifiedCells: const {},
        insertedRows: [
          ['', 'ada@example.com'],
        ],
        deletedRowIndices: const {},
        columnMeta: {
          'id': const TableColumnMeta(
            name: 'id',
            dataType: 'integer',
            isNullable: false,
            isPrimaryKey: true,
            omitOnInsert: true,
            hasServerDefault: true,
          ),
          'email': const TableColumnMeta(
            name: 'email',
            dataType: 'varchar',
            isNullable: false,
          ),
        },
      );

      expect(plan.statementCount, 1);
      expect(
        plan.statements.first.sql,
        'INSERT INTO "public"."users" ("email") VALUES (\'ada@example.com\')',
      );
    });

    test('omits AUTO_INCREMENT id on MySQL INSERT', () {
      final plan = TableMutationEngine.generatePlan(
        dialect: SqlDialect.mysql,
        tableName: 'users',
        schema: 'app',
        columns: ['id', 'name'],
        primaryKeys: ['id'],
        originalRows: const [],
        modifiedCells: const {},
        insertedRows: [
          ['', 'bob'],
        ],
        deletedRowIndices: const {},
        columnMeta: {
          'id': const TableColumnMeta(
            name: 'id',
            dataType: 'int',
            isNullable: false,
            isPrimaryKey: true,
            omitOnInsert: true,
            hasServerDefault: true,
          ),
          'name': const TableColumnMeta(
            name: 'name',
            dataType: 'varchar',
            isNullable: false,
          ),
        },
      );

      expect(
        plan.statements.first.sql,
        'INSERT INTO `app`.`users` (`name`) VALUES (\'bob\')',
      );
    });

    test('omits empty serial cell when hasServerDefault', () {
      final plan = TableMutationEngine.generatePlan(
        dialect: SqlDialect.postgres,
        tableName: 'items',
        columns: ['id', 'label'],
        primaryKeys: ['id'],
        originalRows: const [],
        modifiedCells: const {},
        insertedRows: [
          ['', 'x'],
        ],
        deletedRowIndices: const {},
        columnMeta: {
          'id': const TableColumnMeta(
            name: 'id',
            dataType: 'integer',
            isNullable: false,
            isPrimaryKey: true,
            hasServerDefault: true,
          ),
          'label': const TableColumnMeta(
            name: 'label',
            dataType: 'text',
            isNullable: false,
          ),
        },
      );

      expect(
        plan.statements.first.sql,
        'INSERT INTO "items" ("label") VALUES (\'x\')',
      );
    });

    test('DEFAULT VALUES when every INSERT column is omitted', () {
      final pg = TableMutationEngine.generatePlan(
        dialect: SqlDialect.postgres,
        tableName: 't',
        columns: ['id'],
        primaryKeys: ['id'],
        originalRows: const [],
        modifiedCells: const {},
        insertedRows: [
          [''],
        ],
        deletedRowIndices: const {},
        columnMeta: {
          'id': const TableColumnMeta(
            name: 'id',
            dataType: 'integer',
            omitOnInsert: true,
          ),
        },
      );
      expect(pg.statements.first.sql, 'INSERT INTO "t" DEFAULT VALUES');

      final mysql = TableMutationEngine.generatePlan(
        dialect: SqlDialect.mysql,
        tableName: 't',
        columns: ['id'],
        primaryKeys: ['id'],
        originalRows: const [],
        modifiedCells: const {},
        insertedRows: [
          [''],
        ],
        deletedRowIndices: const {},
        columnMeta: {
          'id': const TableColumnMeta(
            name: 'id',
            dataType: 'int',
            omitOnInsert: true,
          ),
        },
      );
      expect(mysql.statements.first.sql, 'INSERT INTO `t` () VALUES ()');
    });

    test('resolves primary key with case-insensitive casing (e.g. ID vs id)',
        () {
      final plan = TableMutationEngine.generatePlan(
        dialect: SqlDialect.postgres,
        tableName: 'users',
        columns: ['id', 'username', 'email'],
        primaryKeys: ['ID'],
        originalRows: [
          ['42', 'alice', 'alice@example.com'],
        ],
        modifiedCells: {
          0: {1: 'alice_new'},
        },
        insertedRows: const [],
        deletedRowIndices: const {},
      );

      expect(plan.hasPrimaryKey, isTrue);
      expect(plan.statementCount, 1);
      final stmt = plan.statements.first;
      expect(stmt.type, MutationType.update);
      // Must generate WHERE "id" = 42, NOT match all columns
      expect(
        stmt.sql,
        'UPDATE "users" SET "username" = \'alice_new\' WHERE "id" = 42',
      );
    });

    test(
        'resolves primary key and column names when enclosed in quotes or with different casing',
        () {
      final plan = TableMutationEngine.generatePlan(
        dialect: SqlDialect.postgres,
        tableName: 'accounts',
        columns: ['"ACCOUNT_ID"', 'status'],
        primaryKeys: ['account_id'],
        originalRows: [
          ['100', 'active'],
        ],
        modifiedCells: const {},
        insertedRows: const [],
        deletedRowIndices: {0},
      );

      expect(plan.hasPrimaryKey, isTrue);
      expect(plan.statementCount, 1);
      final stmt = plan.statements.first;
      expect(stmt.type, MutationType.delete);
      expect(
        stmt.sql,
        'DELETE FROM "accounts" WHERE "ACCOUNT_ID" = 100',
      );
    });

    test('unquotes and normalizes identifiers helper methods', () {
      expect(TableMutationEngine.unquoteIdentifier('"my_col"'), 'my_col');
      expect(TableMutationEngine.unquoteIdentifier('`my_col`'), 'my_col');
      expect(TableMutationEngine.unquoteIdentifier('[my_col]'), 'my_col');
      expect(TableMutationEngine.unquoteIdentifier('my_col'), 'my_col');

      expect(TableMutationEngine.normalizeIdentifier('"USER_ID"'), 'user_id');
      expect(TableMutationEngine.normalizeIdentifier('`USER_ID`'), 'user_id');
      expect(TableMutationEngine.normalizeIdentifier('user_id'), 'user_id');
    });

    test('preserves literal string NULL in WHERE clause for text primary key',
        () {
      final plan = TableMutationEngine.generatePlan(
        dialect: SqlDialect.postgres,
        tableName: 'codes',
        columns: ['code', 'description'],
        primaryKeys: ['code'],
        originalRows: [
          ['NULL', 'Special null code'],
        ],
        modifiedCells: {
          0: {1: 'Updated description'},
        },
        insertedRows: const [],
        deletedRowIndices: const {},
        columnMeta: {
          'code': const TableColumnMeta(name: 'code', dataType: 'varchar'),
          'description':
              const TableColumnMeta(name: 'description', dataType: 'text'),
        },
      );

      expect(plan.statementCount, 1);
      final stmt = plan.statements.first;
      expect(stmt.type, MutationType.update);
      expect(
        stmt.sql,
        "UPDATE \"codes\" SET \"description\" = 'Updated description' WHERE \"code\" = 'NULL'",
      );
    });

    test(
        'uses IS NULL in WHERE clause when value is kNullSentinel in text column',
        () {
      final plan = TableMutationEngine.generatePlan(
        dialect: SqlDialect.postgres,
        tableName: 'codes',
        columns: ['code', 'description'],
        primaryKeys: ['code'],
        originalRows: [
          [TableMutationEngine.kNullSentinel, 'Special null code'],
        ],
        modifiedCells: {
          0: {1: 'Updated description'},
        },
        insertedRows: const [],
        deletedRowIndices: const {},
        columnMeta: {
          'code': const TableColumnMeta(name: 'code', dataType: 'varchar'),
          'description':
              const TableColumnMeta(name: 'description', dataType: 'text'),
        },
      );

      expect(plan.statementCount, 1);
      final stmt = plan.statements.first;
      expect(stmt.type, MutationType.update);
      expect(
        stmt.sql,
        "UPDATE \"codes\" SET \"description\" = 'Updated description' WHERE \"code\" IS NULL",
      );
    });

    test(
        'preserves literal string NULL in unkeyed row match-all WHERE clause for text columns',
        () {
      final plan = TableMutationEngine.generatePlan(
        dialect: SqlDialect.mysql,
        tableName: 'logs',
        columns: ['tag', 'status'],
        primaryKeys: const [],
        originalRows: [
          ['NULL', 'null'],
        ],
        modifiedCells: const {},
        insertedRows: const [],
        deletedRowIndices: {0},
        columnMeta: {
          'tag': const TableColumnMeta(name: 'tag', dataType: 'varchar(50)'),
          'status': const TableColumnMeta(name: 'status', dataType: 'text'),
        },
      );

      expect(plan.statementCount, 1);
      final stmt = plan.statements.first;
      expect(stmt.type, MutationType.delete);
      expect(
        stmt.sql,
        "DELETE FROM `logs` WHERE `tag` = 'NULL' AND `status` = 'null'",
      );
    });

    test('point/interval columns are quoted while numeric keeps bare (#2025)',
        () {
      final plan = TableMutationEngine.generatePlan(
        dialect: SqlDialect.postgres,
        tableName: 't',
        columns: const ['p', 'dur', 'n'],
        primaryKeys: const [],
        originalRows: const [
          ['(1,2)', '1 day', '3.5'],
        ],
        modifiedCells: const {
          0: {0: '1.5', 1: '1.5', 2: '1.5'},
        },
        insertedRows: const [],
        deletedRowIndices: const {},
        columnDataTypes: const {
          'p': 'point',
          'dur': 'interval',
          'n': 'numeric(10,2)',
        },
      );
      expect(plan.statementCount, 1);
      expect(
        plan.statements.first.sql,
        'UPDATE "t" SET "p" = \'1.5\', "dur" = \'1.5\', "n" = 1.5 '
        'WHERE "p" = \'(1,2)\' AND "dur" = \'1 day\' AND "n" = 3.5',
      );
    });

    test('untypedPlanColumns scopes to plan-referenced columns (#2187)', () {
      // The typeless `raw` column is untouched by the plan — it must not
      // block the apply.
      final allowed = TableMutationEngine.untypedPlanColumns(
        columns: const ['id', 'note', 'raw'],
        primaryKeys: const ['id'],
        modifiedCells: const {
          0: {1: 'b'},
        },
        insertedRows: const [],
        columnDataTypes: const {
          'id': 'integer',
          'note': 'text',
        },
      );
      expect(allowed, isEmpty);

      // The typeless column IS referenced — it is named.
      final blocked = TableMutationEngine.untypedPlanColumns(
        columns: const ['x', 'y'],
        primaryKeys: const [],
        modifiedCells: const {
          0: {0: 'b'},
        },
        insertedRows: const [],
        columnDataTypes: const {'y': 'integer'},
      );
      expect(blocked, ['x']);
    });
  });
}
