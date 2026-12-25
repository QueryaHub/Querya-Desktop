//! sqlparser-rs query guards (Flutter MCP / table-browser parity).
//!
//! Product rules for `db_execute_query`:
//! 1. Exactly one statement per call (trailing `;` / comments OK) — the
//!    editor's script path uses the relaxed [`assert_statements_allowed`]
//!    instead (#2077).
//! 2. Dangerous DML/DDL (DROP / TRUNCATE / unconditional DELETE|UPDATE)
//!    requires an explicit `confirmed` flag from the UI (#1885).

use super::error::{ConnectionError, ConnectionResult};
use super::id::DriverKind;
use regex::Regex;
use sqlparser::ast::{
    Expr, ObjectName, ObjectType, Query, Select, SetExpr, Statement, TableFactor, Visit, Visitor,
};
use sqlparser::dialect::{
    ClickHouseDialect, GenericDialect, MySqlDialect, PostgreSqlDialect, SQLiteDialect,
};
use sqlparser::parser::Parser;
use std::collections::HashMap;
use std::ops::ControlFlow;
use std::sync::Arc;
use std::sync::OnceLock;

/// Stable rule ids for typed IPC / future audit logs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SqlGuardRule {
    Empty,
    MultiStatement,
    Parse,
    ReadOnly,
}

impl serde::Serialize for SqlGuardRule {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(self.as_str())
    }
}

impl SqlGuardRule {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Empty => "empty_query",
            Self::MultiStatement => "single_statement",
            Self::Parse => "parse_error",
            Self::ReadOnly => "read_only",
        }
    }
}

/// Why a statement needs an explicit UI confirmation before running.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DangerousSqlKind {
    Drop,
    Truncate,
    UnconditionalDelete,
    UnconditionalUpdate,
}

impl serde::Serialize for DangerousSqlKind {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(self.as_str())
    }
}

impl DangerousSqlKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Drop => "drop",
            Self::Truncate => "truncate",
            Self::UnconditionalDelete => "unconditional_delete",
            Self::UnconditionalUpdate => "unconditional_update",
        }
    }
}

const EMPTY_QUERY_MSG: &str = "The query is empty.";

fn empty_err() -> ConnectionError {
    ConnectionError::sql_guard(SqlGuardRule::Empty, EMPTY_QUERY_MSG)
}

fn parse_err(e: impl std::fmt::Display) -> ConnectionError {
    ConnectionError::sql_guard(SqlGuardRule::Parse, format!("SQL parse error: {e}"))
}

/// Full gate for `db_execute_query`: single-statement + destructive confirm.
/// #2292 R13: the guard parsed the full AST on EVERY execute, and a
/// foreign-dialect statement paid a second parse through the GenericDialect
/// fallback. The AST is immutable and the verdicts only VISIT it, so the
/// parsed statements are cached per (sql, driver); the cap keeps a long
/// session from growing the map (clear-on-overflow, like the sort-key
/// cache — a pathological session re-parses once per 256 statements).
/// #2706: the cache stores `Arc<Vec<Statement>>` — the relaxed editor gate
/// (#2077) previously ran its OWN uncached full parse on every execute and
/// the single-statement hot path then re-entered the cache, so a cold
/// statement parsed twice and every script re-parsed from scratch. One
/// cached parse now serves the count check AND the verdict.
const PARSE_CACHE_MAX: usize = 256;

type ParseCache = std::sync::Mutex<HashMap<(String, String), Arc<Vec<Statement>>>>;

static PARSE_CACHE: std::sync::LazyLock<ParseCache> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

/// #2807: the parse axis — the manifest family normalized (trim +
/// lowercase; a blank family reads as absent — the frontend
/// `dialectFamily` boundary's parity), else the driver's own text
/// normalized the same way (the #2634 lane's shape).
fn parse_axis(driver: &DriverKind, family: Option<&str>) -> String {
    family
        .map(str::trim)
        .filter(|f| !f.is_empty())
        .map(str::to_lowercase)
        .unwrap_or_else(|| driver.as_str().trim().to_lowercase())
}

/// The cached parse — ONE parse per (sql, axis) per session, shared by
/// every gate below.
fn parse_statements_cached(
    sql: &str,
    driver: DriverKind,
    family: Option<&str>,
) -> ConnectionResult<Arc<Vec<Statement>>> {
    // The axis text is OWNED in the key: `driver.as_str()` borrows the
    // value, and the parse below moves it (DriverKind lost Copy with
    // Extension(String), #2375). #2807: the axis is the manifest family
    // when the caller resolved one — the parse result depends on the axis
    // alone, so a family-named driver shares the cache with its own name.
    let key = (
        sql.trim().to_owned(),
        parse_axis(&driver, family),
    );
    {
        let cache = PARSE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(stmts) = cache.get(&key) {
            return Ok(Arc::clone(stmts));
        }
    }
    let stmts = Arc::new(parse_statements(sql.trim(), driver, family)?);
    let mut cache = PARSE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() >= PARSE_CACHE_MAX {
        cache.clear();
    }
    cache.insert(key, Arc::clone(&stmts));
    Ok(stmts)
}

fn multi_statement_err(n: usize) -> ConnectionError {
    ConnectionError::sql_guard(
        SqlGuardRule::MultiStatement,
        format!("Only one statement per call is allowed; got {n}. Send them separately."),
    )
}

/// The strict single-statement gate — pinned by the unit tests below and
/// the module's contract docs; the editor's execute path rides the
/// relaxed [`assert_statements_allowed`] (#2077), and #2706 removed the
/// last production caller (the relaxed gate no longer re-enters it, so
/// the shared parse is not paid twice).
#[allow(dead_code)]
pub fn assert_query_allowed(
    sql: &str,
    driver: DriverKind,
    family: Option<&str>,
    confirmed: bool,
) -> ConnectionResult<()> {
    let statements = parse_statements_cached(sql, driver, family)?;
    let stmt = match statements.len() {
        0 => return Err(empty_err()),
        1 => &statements[0],
        n => return Err(multi_statement_err(n)),
    };
    if confirmed {
        return Ok(());
    }
    if let Some((kind, message)) = classify_dangerous(stmt) {
        return Err(ConnectionError::needs_confirmation(kind, message));
    }
    Ok(())
}

/// Relaxed gate for the editor's execute path (#2077): a script mode sends
/// whatever the editor's splitter produced, so n ≥ 1 statements parse here
/// and EVERY statement gets the destructive check — the `MultiStatement`
/// rejection stays with the strict [`assert_query_allowed`] (MCP's
/// single-statement contract is untouched).
pub fn assert_statements_allowed(
    sql: &str,
    driver: DriverKind,
    family: Option<&str>,
    confirmed: bool,
) -> ConnectionResult<()> {
    let trimmed = sql.trim();
    if trimmed.is_empty() {
        return Err(empty_err());
    }
    // #2706: the ONE cached parse — the hot single-statement path no
    // longer re-enters the strict gate on top of a full re-parse.
    let statements = parse_statements_cached(sql, driver, family)?;
    if statements.is_empty() {
        // Comments-only text parses to nothing — the empty-query rule.
        return Err(empty_err());
    }
    if confirmed {
        return Ok(());
    }
    for stmt in statements.iter() {
        if let Some((kind, message)) = classify_dangerous(stmt) {
            return Err(ConnectionError::needs_confirmation(kind, message));
        }
    }
    Ok(())
}

/// Read-only gate for the MCP `run_query` tool (#2018, Flutter
/// `McpSqlGuard` parity): Query (SELECT / WITH / VALUES / UNION), the Show*
/// family, Explain without ANALYZE (ANALYZE runs the statement), and Pragma
/// reads (no value assignment). Everything else — DML, DDL, transaction
/// control, SET — is rejected: the MCP client must not mutate through it.
///
/// Data-modifying CTEs are walked, not just the top-level shape
/// (`WITH d AS (DELETE … RETURNING *) SELECT …` mutates, #2026 review),
/// and the Flutter `_forbiddenFunctions` denylist applies: sequence and
/// server-side calls (`nextval`, `pg_sleep`, advisory locks, …) are
/// rejected like any other write.
pub fn assert_read_only(sql: &str, driver: DriverKind, family: Option<&str>) -> ConnectionResult<()> {
    let statements = parse_statements_cached(sql, driver, family)?;
    let stmt = match statements.len() {
        0 => return Err(empty_err()),
        1 => &statements[0],
        n => return Err(multi_statement_err(n)),
    };
    let allowed = match stmt {
        Statement::Query(q) => query_is_read_only(q),
        Statement::Explain { analyze, .. } => !*analyze,
        Statement::ShowFunctions { .. }
        | Statement::ShowVariable { .. }
        | Statement::ShowStatus { .. }
        | Statement::ShowVariables { .. }
        | Statement::ShowCreate { .. }
        | Statement::ShowColumns { .. }
        | Statement::ShowCatalogs { .. }
        | Statement::ShowDatabases { .. }
        | Statement::ShowProcessList { .. }
        | Statement::ShowSchemas { .. }
        | Statement::ShowCharset(_)
        | Statement::ShowObjects(_)
        | Statement::ShowTables { .. }
        | Statement::ShowViews { .. }
        | Statement::ShowCollation { .. } => true,
        Statement::Pragma { value, .. } => value.is_none(),
        _ => false,
    };
    if allowed {
        return Ok(());
    }
    let kind = stmt
        .to_string()
        .split_whitespace()
        .next()
        .unwrap_or("statement")
        .to_owned();
    Err(ConnectionError::sql_guard(
        SqlGuardRule::ReadOnly,
        format!(
            "read-only: {kind} is not allowed here. run_query accepts              SELECT/WITH, SHOW, EXPLAIN/DESCRIBE (without ANALYZE) and PRAGMA reads."
        ),
    ))
}

/// Read-only probe for the AST walk (#2026 review): sqlparser's default
/// [`Visit`] recursion reaches every nested Query/Select — CTE bodies,
/// derived-table subqueries, scalar subqueries alike — and the probe flags
/// any write shape it meets, so the gate cannot drift apart from the
/// recursion again.
#[derive(Default)]
struct ReadOnlyProbe {
    found_write: bool,
}

impl Visitor for ReadOnlyProbe {
    type Break = ();

    fn pre_visit_query(&mut self, query: &Query) -> ControlFlow<()> {
        // DML shapes — including Postgres data-modifying CTE bodies, which
        // hide their write behind the SELECT shape.
        if matches!(
            query.body.as_ref(),
            SetExpr::Insert(_)
                | SetExpr::Update(_)
                | SetExpr::Delete(_)
                | SetExpr::Merge(_)
                | SetExpr::Table(_)
        ) {
            self.found_write = true;
        }
        // Row locks (FOR UPDATE / FOR SHARE) make the read write-adjacent —
        // Flutter `select_into_or_lock` parity.
        if !query.locks.is_empty() {
            self.found_write = true;
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_select(&mut self, select: &Select) -> ControlFlow<()> {
        // SELECT ... INTO creates a table (Postgres) or writes a file
        // (MySQL INTO OUTFILE) — Flutter `select_into_or_lock` parity.
        if select.into.is_some() {
            self.found_write = true;
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_expr(&mut self, expr: &Expr) -> ControlFlow<()> {
        // Function side effects — Flutter `_forbiddenFunctions` parity
        // (#2026 review): a denylisted call anywhere in the tree makes the
        // query a write over MCP. The AST gives call names directly, so
        // strings and comments never reach the match.
        if let Expr::Function(f) = expr {
            if forbidden_functions().is_match(&call_name(&f.name)) {
                self.found_write = true;
            }
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_table_factor(&mut self, factor: &TableFactor) -> ControlFlow<()> {
        // FROM-position calls are calls too: `SELECT * FROM nextval('s')`
        // advances a sequence exactly like the expression form (#2185
        // review — the denylist must not drift apart from the walk).
        // sqlparser 0.64 parses a table-valued call as a Table factor
        // WITH args (None = plain table), so both shapes are checked.
        match factor {
            // `Table { args: Some(_) }` — a table-valued call: sqlparser
            // parses `FROM nextval('s')` as a Table factor with args.
            TableFactor::Function { name, .. }
            | TableFactor::Table {
                name,
                args: Some(_),
                ..
            } if forbidden_functions().is_match(&call_name(name)) => {
                self.found_write = true;
            }
            _ => {}
        }
        ControlFlow::Continue(())
    }
}

/// Uppercased dotted call name — the denylist match key for both
/// expression calls and FROM-position table functions (#2185 review).
fn call_name(name: &ObjectName) -> String {
    name.0
        .iter()
        .filter_map(|part| part.as_ident())
        .map(|id| id.value.to_ascii_uppercase())
        .collect::<Vec<_>>()
        .join(".")
}

/// Flutter `McpSqlGuard._forbiddenFunctions` parity (#2026 review):
/// server-side calls with side effects are writes over MCP. The regex is
/// the Flutter pattern verbatim minus the trailing `\s*\(` — an AST
/// `Function` node is already a call — with `\b` in its place.
fn forbidden_functions() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        // One raw literal — Rust does not concatenate adjacent raw strings.
        Regex::new(concat!(
            r"\b(PG_TERMINATE_BACKEND|PG_CANCEL_BACKEND|PG_RELOAD_CONF|PG_ROTATE_LOGFILE|",
            r"PG_READ_FILE|PG_READ_BINARY_FILE|PG_LS_DIR|PG_STAT_FILE|LO_\w*|",
            r"QUERY_TO_XML\w*|CURSOR_TO_XML|TABLE_TO_XML\w*|PG_(?:TRY_)?ADVISORY_\w*|PG_SLEEP\w*|",
            r"NEXTVAL|SETVAL|DBLINK\w*|SET_CONFIG|LOAD_FILE|LOAD_EXTENSION|WRITEFILE|",
            r"READFILE|FSDIR|SLEEP|BENCHMARK|GET_LOCK|RELEASE_LOCK|RELEASE_ALL_LOCKS|IS_FREE_LOCK|",
            r"PG_STAT_\w*RESET\w*|PG_SWITCH_WAL|PG_CREATE_RESTORE_POINT|PG_LOGICAL_\w*|PG_REPLICATION_\w*|",
            r"PG_NOTIFY|PG_LS_\w*|PG_PROMOTE|PG_DROP_REPLICATION_SLOT|PG_CREATE_\w*_SLOT|PG_COPY_\w*_SLOT|",
            r"PG_BACKUP_\w*|PG_START_BACKUP|PG_STOP_BACKUP)\b",
        ))
        .expect("forbidden-functions regex compiles")
    })
}

fn query_is_read_only(query: &Query) -> bool {
    let mut probe = ReadOnlyProbe::default();
    let _ = Visit::visit(query, &mut probe);
    !probe.found_write
}

fn parse_statements(
    sql: &str,
    driver: DriverKind,
    family: Option<&str>,
) -> ConnectionResult<Vec<Statement>> {
    let primary = match driver {
        DriverKind::Postgres => Parser::parse_sql(&PostgreSqlDialect {}, sql),
        DriverKind::Sqlite => Parser::parse_sql(&SQLiteDialect {}, sql),
        DriverKind::Mysql => Parser::parse_sql(&MySqlDialect {}, sql),
        DriverKind::Redis => {
            return Err(ConnectionError::UnsupportedDriver {
                driver: DriverKind::Redis,
            });
        }
        DriverKind::Mongo => {
            return Err(ConnectionError::UnsupportedDriver {
                driver: DriverKind::Mongo,
            });
        }
        // #2634: the extension SQL lane — parse with the dialect the axis
        // names, so the relaxed gate and the destructive classification keep
        // working for driver sessions. #2807: the axis is the manifest
        // `family` when the caller resolved one (#2485's precedent — a
        // "tidb" driver whose family is "mysql" parses as MySQL), else the
        // driver id itself (trim + lowercase: the `dialectFamily` axis's
        // shape). The driver's own safe-mode precheck stays the wire gate.
        DriverKind::Extension(_) => {
            let axis = parse_axis(&driver, family);
            match axis.as_str() {
                "clickhouse" => Parser::parse_sql(&ClickHouseDialect {}, sql),
                "postgres" | "postgresql" => Parser::parse_sql(&PostgreSqlDialect {}, sql),
                "mysql" | "mariadb" => Parser::parse_sql(&MySqlDialect {}, sql),
                "sqlite" => Parser::parse_sql(&SQLiteDialect {}, sql),
                _ => Parser::parse_sql(&GenericDialect {}, sql),
            }
        }
    };

    match primary {
        Ok(stmts) => Ok(stmts),
        // #2858: one GenericDialect fallback for EVERY SQL driver — #1884
        // exempted the native Mysql driver without a recorded reason, so
        // the same statement failed on `DriverKind::Mysql` but parsed on
        // an Extension("tidb") whose family is "mysql". The reported error
        // stays the primary dialect's; the fallback only shapes the AST.
        Err(primary_err) => {
            Parser::parse_sql(&GenericDialect {}, sql).map_err(|_| parse_err(primary_err))
        }
    }
}

fn classify_dangerous(stmt: &Statement) -> Option<(DangerousSqlKind, String)> {
    match stmt {
        Statement::Drop {
            object_type, names, ..
        } => {
            let target = names
                .first()
                .map(ToString::to_string)
                .unwrap_or_else(|| "object".into());
            let label = object_type_label(*object_type);
            Some((
                DangerousSqlKind::Drop,
                format!("DROP {label} \"{target}\" requires confirmation."),
            ))
        }
        Statement::Truncate(truncate) => {
            let target = truncate
                .table_names
                .first()
                .map(|t| t.name.to_string())
                .unwrap_or_else(|| "table".into());
            Some((
                DangerousSqlKind::Truncate,
                format!("TRUNCATE \"{target}\" requires confirmation."),
            ))
        }
        Statement::Delete(delete) if delete.selection.is_none() => {
            let target = delete_target_name(delete);
            Some((
                DangerousSqlKind::UnconditionalDelete,
                format!("DELETE FROM \"{target}\" without WHERE requires confirmation."),
            ))
        }
        Statement::Update(update) if update.selection.is_none() => {
            let target = update.table.relation.to_string();
            Some((
                DangerousSqlKind::UnconditionalUpdate,
                format!("UPDATE \"{target}\" without WHERE requires confirmation."),
            ))
        }
        _ => None,
    }
}

fn object_type_label(object_type: ObjectType) -> String {
    object_type.to_string()
}

fn delete_target_name(delete: &sqlparser::ast::Delete) -> String {
    if let Some(name) = delete.tables.first() {
        return name.to_string();
    }
    match &delete.from {
        sqlparser::ast::FromTable::WithFromKeyword(tables)
        | sqlparser::ast::FromTable::WithoutKeyword(tables) => tables
            .first()
            .map(|t| t.relation.to_string())
            .unwrap_or_else(|| "table".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allow(sql: &str, driver: DriverKind) {
        // The clone feeds the guard; the panic below still names driver.
        assert_query_allowed(sql, driver.clone(), None, false).unwrap_or_else(|e| {
            panic!("expected allow for {sql:?} ({driver}): {e}");
        });
    }

    fn allow_confirmed(sql: &str, driver: DriverKind) {
        assert_query_allowed(sql, driver.clone(), None, true).unwrap_or_else(|e| {
            panic!("expected allow with confirm for {sql:?} ({driver}): {e}");
        });
    }

    fn block_rule(sql: &str, driver: DriverKind, rule: SqlGuardRule) {
        let err = assert_query_allowed(sql, driver, None, false).expect_err("expected block");
        match err {
            ConnectionError::SqlGuard { rule: r, .. } => assert_eq!(r, rule),
            other => panic!("expected SqlGuard, got {other:?}"),
        }
    }

    fn needs_confirm(sql: &str, driver: DriverKind, kind: DangerousSqlKind) {
        let err =
            assert_query_allowed(sql, driver.clone(), None, false).expect_err("expected confirm");
        match err {
            ConnectionError::NeedsConfirmation { kind: k, .. } => assert_eq!(k, kind),
            other => panic!("expected NeedsConfirmation, got {other:?}"),
        }
        allow_confirmed(sql, driver);
    }

    fn read_only(sql: &str, driver: DriverKind) {
        assert_read_only(sql, driver, None)
            .unwrap_or_else(|e| panic!("expected read-only allow for {sql:?}: {e}"));
    }

    fn read_only_block(sql: &str, driver: DriverKind) {
        let err = assert_read_only(sql, driver, None).expect_err("expected read-only block");
        match err {
            ConnectionError::SqlGuard {
                rule: SqlGuardRule::ReadOnly,
                ..
            } => {}
            other => panic!("expected ReadOnly guard, got {other:?}"),
        }
    }

    /// #2807: the manifest family axis — when the catalog names a family
    /// it drives the extension parse dialect (#2485's precedent): a
    /// "tidb" driver whose family is "mysql" parses with the MySQL
    /// dialect, and the family (not the id) is the axis. The differential
    /// is backticks: Generic and MySQL quote identifiers with them,
    /// Postgres does not.
    #[test]
    fn the_family_axis_drives_the_extension_dialect() {
        let tidb = || DriverKind::Extension("tidb".into());
        let use_index = "SELECT x FROM t USE INDEX (i)";
        assert_query_allowed(use_index, tidb(), Some("mysql"), false)
            .expect("family mysql gives the MySQL dialect");
        assert_query_allowed(use_index, tidb(), None, false)
            .expect_err("the id axis stays Generic");
        // A blank family reads as absent (the frontend `dialectFamily` parity).
        assert_query_allowed(use_index, tidb(), Some("  "), false)
            .expect_err("a blank family is no family");
        // The family normalizes — case and padding are the axis's shape.
        assert_query_allowed(use_index, tidb(), Some(" MySQL "), false)
            .expect("the family axis trims and lowercases");
        // The driver-id axis keeps its own dialects (#2634's shape).
        assert_query_allowed(
            "SELECT `x` FROM t",
            DriverKind::Extension("clickhouse".into()),
            None,
            false,
        )
        .expect("the clickhouse id names its own dialect");
    }

    /// #2858 differential: a statement the primary dialect rejects but
    /// GenericDialect accepts (`* EXCEPT` — Generic-only in sqlparser 0.64)
    /// must parse identically on the native Mysql driver and on a
    /// mysql-family extension. Before #2858 the Mysql driver had no
    /// Generic fallback, so this exact SQL failed there but parsed on
    /// the extension.
    #[test]
    fn mysql_driver_gets_the_generic_fallback() {
        let sql = "SELECT * EXCEPT (b) FROM t";
        // The differential itself: MySql rejects, Generic accepts.
        Parser::parse_sql(&MySqlDialect {}, sql).expect_err("mysql dialect rejects * EXCEPT");
        Parser::parse_sql(&GenericDialect {}, sql).expect("generic accepts it");
        // Both drivers now reach the Generic retry.
        assert_query_allowed(sql, DriverKind::Mysql, None, false)
            .expect("the mysql driver retries through Generic");
        assert_query_allowed(
            sql,
            DriverKind::Extension("tidb".into()),
            Some("mysql"),
            false,
        )
        .expect("the mysql-family extension parses it identically");
    }

    #[test]
    fn read_only_allows_reads() {
        read_only("SELECT 1", DriverKind::Sqlite);
        read_only("SELECT * FROM t WHERE id = 1", DriverKind::Postgres);
        read_only("WITH t AS (SELECT 1) SELECT * FROM t", DriverKind::Postgres);
        read_only("VALUES (1)", DriverKind::Sqlite);
        read_only("SHOW TABLES", DriverKind::Mysql);
        read_only("SHOW DATABASES", DriverKind::Postgres);
        read_only("EXPLAIN SELECT 1", DriverKind::Postgres);
        read_only("PRAGMA user_version", DriverKind::Sqlite);
        // NOTE: function-style pragmas (`PRAGMA table_info(items)`) do not
        // parse in sqlparser 0.64 and are rejected — describe_table covers
        // that case for MCP clients.
    }

    #[test]
    fn read_only_blocks_writes_and_ddl() {
        read_only_block("INSERT INTO t VALUES (1)", DriverKind::Sqlite);
        read_only_block("UPDATE t SET x = 1 WHERE id = 1", DriverKind::Postgres);
        read_only_block("DELETE FROM t WHERE id = 1", DriverKind::Sqlite);
        read_only_block("CREATE TABLE t (x INT)", DriverKind::Sqlite);
        read_only_block("DROP TABLE t", DriverKind::Postgres);
        read_only_block("TRUNCATE t", DriverKind::Postgres);
        read_only_block("PRAGMA user_version = 5", DriverKind::Sqlite);
        read_only_block("EXPLAIN ANALYZE SELECT 1", DriverKind::Postgres);
        read_only_block("SET search_path = public", DriverKind::Postgres);
        read_only_block("BEGIN", DriverKind::Postgres);
    }

    /// #2026 review: data-modifying CTEs hide writes behind the SELECT
    /// shape — the gate walks WITH clauses, so pg/mysql cannot mutate
    /// through MCP (previously only the SQLite read-only handle did).
    #[test]
    fn read_only_blocks_data_modifying_ctes() {
        read_only_block(
            "WITH d AS (DELETE FROM t WHERE id = 1 RETURNING *) SELECT * FROM d",
            DriverKind::Postgres,
        );
        read_only_block(
            "WITH u AS (UPDATE t SET x = 1 RETURNING *) SELECT count(*) FROM u",
            DriverKind::Postgres,
        );
        read_only_block(
            "WITH i AS (INSERT INTO t VALUES (1) RETURNING *) SELECT * FROM i",
            DriverKind::Postgres,
        );
        // Nested CTEs are walked too.
        read_only_block(
            "WITH a AS (WITH b AS (DELETE FROM t RETURNING *) SELECT * FROM b) SELECT * FROM a",
            DriverKind::Postgres,
        );
        // Both sides of a set operation are gated.
        read_only_block(
            "(SELECT 1) UNION (WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d)",
            DriverKind::Postgres,
        );
        // Derived-table subqueries hide writes too — the walk reaches every
        // nested Query (#2026 review).
        read_only_block(
            "SELECT * FROM (WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d) x",
            DriverKind::Postgres,
        );
        // SELECT-side writes, Flutter `select_into_or_lock` parity:
        // SELECT … INTO creates a table, row locks make the read
        // write-adjacent.
        read_only_block("SELECT id INTO new_tbl FROM t", DriverKind::Postgres);
        read_only_block("SELECT * FROM t FOR UPDATE", DriverKind::Postgres);
        read_only_block("SELECT * FROM t FOR SHARE", DriverKind::Postgres);
        // …while a read-only subquery in the same position stays allowed.
        read_only(
            "SELECT * FROM (SELECT id FROM t) x WHERE id IN (SELECT id FROM t)",
            DriverKind::Postgres,
        );
        // Read-only CTEs still pass, including multi-CTE chains.
        read_only(
            "WITH r AS (SELECT id FROM t) SELECT count(*) FROM r",
            DriverKind::Postgres,
        );
        read_only(
            "WITH a AS (SELECT 1), b AS (SELECT 2) SELECT * FROM a, b",
            DriverKind::Postgres,
        );
    }

    /// #2026 review: Flutter `_forbiddenFunctions` parity — sequence and
    /// server-side calls are writes over MCP.
    #[test]
    fn read_only_blocks_forbidden_functions() {
        read_only_block("SELECT nextval('s')", DriverKind::Postgres);
        read_only_block("SELECT pg_sleep(1)", DriverKind::Postgres);
        read_only_block("SELECT lo_import('/tmp/f')", DriverKind::Postgres);
        read_only_block("SELECT pg_try_advisory_lock(1)", DriverKind::Postgres);
        // Quoted spelling is the same call.
        read_only_block(r#"SELECT "nextval"('s')"#, DriverKind::Postgres);
        // A denylisted name inside a CTE still blocks.
        read_only_block(
            "WITH s AS (SELECT nextval('seq') AS n) SELECT * FROM s",
            DriverKind::Postgres,
        );
        // FROM-position calls are calls too (#2185 review).
        read_only_block("SELECT * FROM nextval('s')", DriverKind::Postgres);
        read_only_block("SELECT * FROM pg_sleep(1)", DriverKind::Postgres);
        // Control: allowed functions keep the read allowed — including a
        // FROM-position table function outside the denylist.
        read_only("SELECT count(*) FROM t", DriverKind::Postgres);
        read_only("SELECT coalesce(max(age), 0) FROM t", DriverKind::Postgres);
        read_only("SELECT * FROM generate_series(1, 5)", DriverKind::Postgres);
    }

    #[test]
    fn allows_single_select() {
        allow("SELECT 1", DriverKind::Sqlite);
        allow("SELECT * FROM t", DriverKind::Postgres);
        allow("SELECT 1", DriverKind::Mysql);
    }

    #[test]
    fn allows_trailing_semicolon_and_comment() {
        allow("SELECT * FROM t;", DriverKind::Postgres);
        allow("SELECT * FROM t; -- done", DriverKind::Postgres);
        allow("SELECT 1; /* trailing */", DriverKind::Sqlite);
    }

    #[test]
    fn allows_with_select_and_values() {
        allow("WITH x AS (SELECT 1) SELECT * FROM x", DriverKind::Postgres);
        allow("VALUES (1)", DriverKind::Postgres);
        allow("(SELECT 1)", DriverKind::Postgres);
    }

    #[test]
    fn allows_semicolon_inside_string_literal() {
        allow(
            "SELECT * FROM logs WHERE message = 'error; system halted'",
            DriverKind::Postgres,
        );
        allow("SELECT 'a;b' AS x", DriverKind::Sqlite);
    }

    #[test]
    fn allows_conditional_dml_without_confirm() {
        allow("DELETE FROM t WHERE id = 1", DriverKind::Postgres);
        allow("UPDATE t SET a = 1 WHERE id = 2", DriverKind::Sqlite);
        allow("INSERT INTO t VALUES (1)", DriverKind::Mysql);
    }

    #[test]
    fn requires_confirm_for_drop_truncate_unconditional() {
        needs_confirm("DROP TABLE t", DriverKind::Postgres, DangerousSqlKind::Drop);
        needs_confirm(
            "TRUNCATE TABLE t",
            DriverKind::Postgres,
            DangerousSqlKind::Truncate,
        );
        needs_confirm(
            "DELETE FROM t",
            DriverKind::Sqlite,
            DangerousSqlKind::UnconditionalDelete,
        );
        needs_confirm(
            "UPDATE t SET a = 1",
            DriverKind::Mysql,
            DangerousSqlKind::UnconditionalUpdate,
        );
    }

    #[test]
    fn rejects_multi_statement_even_when_first_is_select() {
        block_rule(
            "SELECT 1; DELETE FROM t",
            DriverKind::Postgres,
            SqlGuardRule::MultiStatement,
        );
        block_rule(
            "SELECT 1; SELECT 2",
            DriverKind::Sqlite,
            SqlGuardRule::MultiStatement,
        );
        block_rule(
            "SELECT 1; SELECT 2; SELECT 3",
            DriverKind::Mysql,
            SqlGuardRule::MultiStatement,
        );
    }

    #[test]
    fn rejects_empty_and_whitespace() {
        block_rule("", DriverKind::Sqlite, SqlGuardRule::Empty);
        block_rule("   \n\t  ", DriverKind::Postgres, SqlGuardRule::Empty);
        block_rule(
            "-- only a comment",
            DriverKind::Postgres,
            SqlGuardRule::Empty,
        );
        block_rule("/* block */", DriverKind::Sqlite, SqlGuardRule::Empty);
    }

    #[test]
    fn rejects_unparseable_sql() {
        block_rule(
            "SELECT FROM WHERE",
            DriverKind::Postgres,
            SqlGuardRule::Parse,
        );
    }

    /// Parity with Flutter MCP security splitter vectors (`mcp_security_test` /
    /// `mcp_sql_guard_test`): comment-hidden `;`, dollar quotes, backslash smuggle.
    #[test]
    fn rejects_hidden_second_statements() {
        block_rule(
            "SELECT 1 /* ; */; DROP TABLE t",
            DriverKind::Postgres,
            SqlGuardRule::MultiStatement,
        );
        block_rule(
            "SELECT $$ ; $$; DROP TABLE t",
            DriverKind::Postgres,
            SqlGuardRule::MultiStatement,
        );
        // Postgres/SQLite: `\'` does not escape inside `'...'`, so this is two
        // statements (string ends at the second `'`, then DELETE…).
        block_rule(
            "SELECT 'a\\'; DELETE FROM users; --'",
            DriverKind::Postgres,
            SqlGuardRule::MultiStatement,
        );
        block_rule(
            "SELECT 'a\\'; DELETE FROM users; --'",
            DriverKind::Sqlite,
            SqlGuardRule::MultiStatement,
        );
    }

    /* #2077: the relaxed editor gate — scripts parse, every statement gets
    the destructive check, and the strict single-statement contract
    (assert_query_allowed) is untouched. */
    #[test]
    fn statements_gate_allows_scripts() {
        assert_statements_allowed("SELECT 1; SELECT 2", DriverKind::Postgres, None, false).unwrap();
        assert_statements_allowed(
            "SELECT 1;\nINSERT INTO t VALUES (1);\nSELECT 2;",
            DriverKind::Sqlite,
            None,
            false,
        )
        .unwrap();
    }

    #[test]
    fn statements_gate_checks_every_statement() {
        // The dangerous statement is the SECOND one — the gate must not
        // stop at the first.
        let err = assert_statements_allowed(
            "SELECT 1; DROP TABLE t",
            DriverKind::Postgres,
            None,
            false,
        )
        .expect_err("expected confirm");
        match err {
            ConnectionError::NeedsConfirmation { kind, .. } => {
                assert_eq!(kind, DangerousSqlKind::Drop)
            }
            other => panic!("expected NeedsConfirmation, got {other:?}"),
        }
        assert_statements_allowed(
            "SELECT 1; DROP TABLE t",
            DriverKind::Postgres,
            None,
            true,
        )
        .unwrap();
    }

    #[test]
    fn statements_gate_rejects_empty_and_comment_only() {
        for sql in ["", "   ", "-- only a comment", "/* block */"] {
            let err = assert_statements_allowed(sql, DriverKind::Sqlite, None, false)
                .expect_err("expected empty");
            match err {
                ConnectionError::SqlGuard {
                    rule: SqlGuardRule::Empty,
                    ..
                } => {}
                other => panic!("expected Empty guard, got {other:?}"),
            }
        }
    }

    #[test]
    fn statements_gate_single_statement_matches_strict() {
        // Single-statement behaviour is unchanged (done-when 3).
        assert_statements_allowed("SELECT 1", DriverKind::Sqlite, None, false).unwrap();
        assert_statements_allowed(
            "SELECT * FROM t; -- done",
            DriverKind::Postgres,
            None,
            false,
        )
        .unwrap();
        let err = assert_statements_allowed("DELETE FROM t", DriverKind::Sqlite, None, false)
            .expect_err("expected confirm");
        assert!(matches!(
            err,
            ConnectionError::NeedsConfirmation {
                kind: DangerousSqlKind::UnconditionalDelete,
                ..
            }
        ));
        // The strict gate still rejects the multi text — its callers
        // (MCP) keep the single-statement contract.
        block_rule(
            "SELECT 1; SELECT 2",
            DriverKind::Sqlite,
            SqlGuardRule::MultiStatement,
        );
    }

    #[test]
    fn sql_guard_error_serde() {
        let err = ConnectionError::sql_guard(
            SqlGuardRule::MultiStatement,
            "Only one statement per call is allowed; got 2. Send them separately.",
        );
        let json = serde_json::to_value(&err).unwrap();
        assert_eq!(json["kind"], "sql_guard");
        assert_eq!(json["rule"], "single_statement");
    }

    #[test]
    fn needs_confirmation_serde() {
        let err = ConnectionError::needs_confirmation(
            DangerousSqlKind::Drop,
            "DROP TABLE \"t\" requires confirmation.",
        );
        let json = serde_json::to_value(&err).unwrap();
        assert_eq!(json["kind"], "needs_confirmation");
        assert_eq!(json["danger"], "drop");
    }
}
