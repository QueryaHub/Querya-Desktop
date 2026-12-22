/**
 * Quote a SQL identifier for the connection's dialect (#2030, #2485).
 *
 * MySQL has no ANSI_QUOTES by default, so a double-quoted table name is a
 * string literal there (ERROR 1064) — MySQL gets backticks. Postgres/SQLite
 * use doubled double quotes.
 *
 * The axis is the dialect FAMILY, not the driver id (#2485): the caller
 * resolves the family from the catalog (the manifest's `family` field,
 * else the driver id itself — `dialectFamily`) and passes it as
 * `family`, so a MySQL-family extension driver gets backticks too.
 * `family` falls back to `driver`.
 */
export function sqlIdent(driver: string, s: string, family?: string): string {
  return (family ?? driver) === "mysql"
    ? `\`${s.replace(/`/g, "``")}\``
    : `"${s.replace(/"/g, '""')}"`;
}