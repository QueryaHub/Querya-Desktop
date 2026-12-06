/**
 * Quote a SQL identifier for the connection's dialect (#2030).
 *
 * MySQL has no ANSI_QUOTES by default, so a double-quoted table name is a
 * string literal there (ERROR 1064) — MySQL gets backticks. Postgres/SQLite
 * use doubled double quotes.
 */
export function sqlIdent(driver: string, s: string): string {
  return driver === "mysql"
    ? `\`${s.replace(/`/g, "``")}\``
    : `"${s.replace(/"/g, '""')}"`;
}