//! MySQL routine detail payloads (#2109 — Flutter MysqlRoutineView
//! parity: `SHOW CREATE` rendered as a read-only code view).

use super::error::{ConnectionError, ConnectionResult};
use super::id::DriverKind;
use super::mysql::{decode_text, MysqlSession};
use super::object_tree::{parse_object_id, ParsedObjectId, SqlObjectKind};
use super::runtime;
use serde::Serialize;
use sqlx::{AssertSqlSafe, Row};

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MysqlObjectDetail {
    Routine {
        schema: String,
        name: String,
        /// "function" or "procedure" — the ROUTINES row's type, shown as
        /// the detail's type pill.
        routine_type: String,
        definition: String,
    },
}

fn mysql_err(message: impl std::fmt::Display) -> ConnectionError {
    ConnectionError::driver(DriverKind::Mysql, message.to_string())
}

fn quote_ident(s: &str) -> String {
    format!("`{}`", s.replace('`', "``"))
}

/// Resolve a tree routine id into its `SHOW CREATE` definition. The
/// detail surface is shared with Postgres (PgObjectView drives both), so
/// the payload carries the type the row's `ROUTINE_TYPE` gave.
pub fn fetch_detail(
    session: &MysqlSession,
    object_id: &str,
) -> ConnectionResult<MysqlObjectDetail> {
    let (kind_word, routine_type, schema, name) = match parse_object_id(object_id)? {
        ParsedObjectId::Named {
            kind: SqlObjectKind::Function,
            schema,
            name,
            ..
        } => ("FUNCTION", "function", schema, name),
        ParsedObjectId::Named {
            kind: SqlObjectKind::Procedure,
            schema,
            name,
            ..
        } => ("PROCEDURE", "procedure", schema, name),
        _ => {
            return Err(ConnectionError::invalid_config(
                "mysql detail requires a routine id",
            ))
        }
    };
    let schema = schema.to_owned();
    let name = name.to_owned();
    session.with_pool(|pool| {
        let pool = pool.clone();
        let kind_word = kind_word.to_owned();
        runtime::block_on_handed_off(async move {
            let rows = sqlx::query(AssertSqlSafe(format!(
                "SHOW CREATE {kind_word} {}.{}",
                quote_ident(&schema),
                quote_ident(&name),
            )))
            .fetch_all(&pool)
            .await
            .map_err(mysql_err)?;
            let row = rows
                .first()
                .ok_or_else(|| mysql_err(format!("SHOW CREATE {kind_word} returned no row")))?;
            // The CREATE column is not at a fixed index across MySQL
            // versions — Flutter's MysqlRoutineView prefers column 2 and
            // then scans for the FULL keywords (mysql_routine_view.dart:
            // 92-108). #2109 review: a bare "CREATE"-prefix scan matched
            // the routine's OWN name when it starts with `create_` —
            // column 0 is the name, and the loop broke there instead of
            // reaching the DDL. Column-2-first, keyword-scan second, on
            // decoded text (#2268: metadata arrives VARBINARY).
            let column_count = row.columns().len();
            let mut definition = None;
            if column_count > 2 {
                if let Ok(text) = decode_text(row, 2) {
                    let trimmed = text.trim();
                    // Security review: accept column 2 only when it
                    // actually LOOKS like the DDL — a future SHOW CREATE
                    // shape that puts something else at index 2 falls
                    // through to the keyword scan instead of rendering
                    // as the definition.
                    if !trimmed.is_empty()
                        && trimmed
                            .get(..6)
                            .is_some_and(|head| head.eq_ignore_ascii_case("CREATE"))
                    {
                        definition = Some(text);
                    }
                }
            }
            if definition.is_none() {
                for i in 0..column_count {
                    let Ok(text) = decode_text(row, i) else {
                        continue;
                    };
                    // Security review: the '(' requirement keeps a
                    // routine NAMED like a keyword (`create_function_helper`
                    // — column 0 of SHOW CREATE) from masquerading as the
                    // DDL; a real definition always carries the routine's
                    // parameter list.
                    let upper = text.to_uppercase();
                    if text.contains('(')
                        && (upper.contains("CREATE PROCEDURE")
                            || upper.contains("CREATE DEFINER")
                            || upper.contains("CREATE FUNCTION"))
                    {
                        definition = Some(text);
                        break;
                    }
                }
            }
            let definition =
                definition.ok_or_else(|| mysql_err("SHOW CREATE returned no CREATE statement"))?;
            Ok(MysqlObjectDetail::Routine {
                schema,
                name,
                routine_type: routine_type.to_owned(),
                definition,
            })
        })
    })
}
