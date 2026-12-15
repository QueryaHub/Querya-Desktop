/**
 * SQL target-table extraction — the TS port of Flutter
 * `core/database/sql_table_target_extractor.dart`.
 *
 * {@link extractTableTarget} resolves a simple single-table SELECT's target
 * (`{schema, table}`); JOINs, comma-FROM, subquery FROM, set operations,
 * CTEs and non-SELECT statements answer `null`. #2087 wires the SQL
 * workspace's staging target through it + {@link sqlResultGridSaveEnabled}.
 */

export type SqlTableTarget = {
  tableName: string;
  schema: string | null;
};

const FROM_FOLLOWERS = new Set([
  "where",
  "group",
  "order",
  "limit",
  "offset",
  "having",
  "window",
  "fetch",
  "for",
  "union",
  "except",
  "intersect",
  "returning",
  "on",
  "using",
]);

const JOIN_STARTERS = new Set([
  "join",
  "inner",
  "left",
  "right",
  "full",
  "cross",
  "natural",
]);

function isIdentStart(c: string): boolean {
  return (c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || c === "_";
}

function isIdentPart(c: string): boolean {
  return isIdentStart(c) || (c >= "0" && c <= "9");
}

function skipTrivia(sql: string, i: number): number {
  while (i < sql.length) {
    const c = sql[i]!;
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      i++;
      continue;
    }
    if (c === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? sql.length : end + 2;
      continue;
    }
    break;
  }
  return i;
}

/** The end index of the quoted run opened at `i`, or -1 when unterminated. */
function skipQuoted(sql: string, i: number, quote: string): number {
  const open = sql[i];
  i++;
  while (i < sql.length) {
    if (sql[i] === quote) {
      // Doubled quotes ("a""b") are an escaped quote, not the end.
      if (quote !== "]" && sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    if (open === "[" && sql[i] === "]") return i + 1;
    i++;
  }
  return -1;
}

function readBareWord(
  sql: string,
  i: number,
): { word: string; next: number } | null {
  if (i >= sql.length || !isIdentStart(sql[i]!)) return null;
  const start = i;
  i++;
  while (i < sql.length && isIdentPart(sql[i]!)) i++;
  return { word: sql.slice(start, i), next: i };
}

function readIdent(
  sql: string,
  i: number,
): { name: string; next: number } | null {
  if (i >= sql.length) return null;
  const c = sql[i]!;
  if (c === '"' || c === "`" || c === "[") {
    const close = c === "[" ? "]" : c;
    const end = skipQuoted(sql, i, close);
    if (end < 0) return null;
    return { name: sql.slice(i + 1, end - 1), next: end };
  }
  const word = readBareWord(sql, i);
  return word ? { name: word.word, next: word.next } : null;
}

/**
 * The index of a whole-word keyword at parenthesis depth 0 (strings and
 * quoted identifiers are skipped), or -1. The FROM inside
 * `extract(epoch FROM x)` is depth 1 and never matches.
 */
function indexOfTopLevelKeyword(sql: string, keyword: string): number {
  const want = keyword.toLowerCase();
  let i = 0;
  let depth = 0;
  while (i < sql.length) {
    i = skipTrivia(sql, i);
    if (i >= sql.length) break;
    const c = sql[i]!;
    if (c === "'" || c === '"' || c === "`") {
      const end = skipQuoted(sql, i, c);
      if (end < 0) return -1;
      i = end;
      continue;
    }
    if (c === "(") {
      depth++;
      i++;
      continue;
    }
    if (c === ")") {
      if (depth > 0) depth--;
      i++;
      continue;
    }
    if (depth === 0 && isIdentStart(c)) {
      const word = readBareWord(sql, i);
      if (!word) {
        i++;
        continue;
      }
      if (word.word.toLowerCase() === want) return i;
      i = word.next;
      continue;
    }
    i++;
  }
  return -1;
}

function startsWithKeyword(sql: string, keyword: string): boolean {
  const i = skipTrivia(sql, 0);
  if (i >= sql.length || !isIdentStart(sql[i]!)) return false;
  const word = readBareWord(sql, i);
  return word != null && word.word.toLowerCase() === keyword.toLowerCase();
}

/** Extracts the target schema and table from a simple single-table SELECT. */
export function extractTableTarget(sql: string): SqlTableTarget | null {
  const trimmed = sql.trim();
  if (trimmed.length === 0) return null;
  if (!startsWithKeyword(trimmed, "select")) return null;
  for (const kw of ["join", "union", "except", "intersect"]) {
    if (indexOfTopLevelKeyword(trimmed, kw) >= 0) return null;
  }

  const fromAt = indexOfTopLevelKeyword(trimmed, "from");
  if (fromAt < 0) return null;

  let i = skipTrivia(trimmed, fromAt + "from".length);
  if (i >= trimmed.length) return null;
  if (trimmed[i] === "(") return null;

  const first = readIdent(trimmed, i);
  if (!first) return null;
  i = first.next;

  let schema: string | null = null;
  let table: string;
  i = skipTrivia(trimmed, i);
  if (i < trimmed.length && trimmed[i] === ".") {
    i = skipTrivia(trimmed, i + 1);
    const second = readIdent(trimmed, i);
    if (!second) return null;
    schema = first.name;
    table = second.name;
    i = second.next;
    // A third part re-splits (`catalog.schema.table` in pg): the LAST
    // identifier is the table, the one before it the schema — a bare
    // two-name target would name the schema as the table (#2087 review).
    // The catalog part needs no threading: pg rejects cross-database
    // references, so a three-part FROM only resolves when its catalog IS
    // the connection's own database — the main-pool apply and describe
    // both honor that.
    i = skipTrivia(trimmed, i);
    if (i < trimmed.length && trimmed[i] === ".") {
      i = skipTrivia(trimmed, i + 1);
      const third = readIdent(trimmed, i);
      if (!third) return null;
      schema = second.name;
      table = third.name;
      i = third.next;
    }
  } else {
    table = first.name;
  }

  // A trailing alias is trivia for the target; a comma-FROM is not a
  // single-table query.
  i = skipTrivia(trimmed, i);
  if (i < trimmed.length) {
    const asKw = readBareWord(trimmed, i);
    if (asKw && asKw.word.toLowerCase() === "as") {
      i = skipTrivia(trimmed, asKw.next);
      const alias = readIdent(trimmed, i);
      if (!alias) return null;
      i = alias.next;
    } else if (
      asKw &&
      !FROM_FOLLOWERS.has(asKw.word.toLowerCase()) &&
      !JOIN_STARTERS.has(asKw.word.toLowerCase())
    ) {
      i = asKw.next;
    }
  }

  i = skipTrivia(trimmed, i);
  if (i < trimmed.length && trimmed[i] === ",") return null;

  if (table.length === 0) return null;
  return { tableName: table, schema };
}

/**
 * One identifier: quoted (`"…"`, `` `…` ``, `[…]`) or bare word.
 * Non-capturing at the top so PLAIN_SELECT_ITEM's groups stay
 * (1) = column, (2) = alias — Dart `_plainSelectItem` parity.
 */
const IDENT = '(?:"[^"]+"|`[^`]+`|\\[[^\\]]+\\]|[\\p{L}\\p{N}_$]+)';

/**
 * A select item that is a plain column of the table, unrenamed (`id`,
 * `t.id`, `"id"`, `id AS id`); expressions and renames are left out.
 * Groups: (1) = column, (2) = alias — the Dart `_plainSelectItem`
 * numbering (IDENT itself is non-capturing).
 */
const PLAIN_SELECT_ITEM = new RegExp(
  `^(?:${IDENT}\\s*\\.\\s*)*(${IDENT})(?:\\s+(?:as\\s+)?(${IDENT}))?$`,
  "iu",
);

function unquoteIdent(s: string): string {
  return s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("`") && s.endsWith("`")) ||
      (s.startsWith("[") && s.endsWith("]")))
    ? s.slice(1, -1)
    : s;
}

/**
 * The output names of [sql]'s select items that are a plain unrenamed
 * column, or `null` when the list holds a `*` / `t.*` (every column of
 * the table, as is) or has no top-level FROM.
 */
function directSelectColumns(sql: string): string[] | null {
  const text = sql.trim();
  const selectAt = skipTrivia(text, 0) + "select".length;
  const fromAt = indexOfTopLevelKeyword(text, "from");
  if (fromAt < 0 || fromAt <= selectAt) return null;
  let list = text.slice(selectAt, fromAt).trim();
  list = list.replace(/^(?:distinct|all)\s+/i, "");

  // Split on top-level commas — quote and depth aware.
  const items: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    const c = list[i]!;
    if (quote !== null) {
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"' || c === "`") {
      quote = c;
    } else if (c === "(") {
      depth++;
    } else if (c === ")") {
      if (depth > 0) depth--;
    } else if (c === "," && depth === 0) {
      items.push(list.slice(start, i).trim());
      start = i + 1;
    }
  }
  items.push(list.slice(start).trim());

  const direct: string[] = [];
  for (const item of items) {
    if (item === "*" || item.endsWith(".*")) return null;
    const m = PLAIN_SELECT_ITEM.exec(item);
    if (!m) continue;
    const column = unquoteIdent(m[1]!);
    const alias = m[2];
    if (
      alias == null ||
      unquoteIdent(alias).toLowerCase() === column.toLowerCase()
    ) {
      direct.push(column);
    }
  }
  return direct;
}

/**
 * Whether the SQL-grid Save may run for this result set (Flutter
 * `sqlResultGridSaveEnabled`): a simple single-table SELECT, a non-empty
 * primary key, and every PK column present in the result *as a column of
 * the table* — `SELECT number AS id …` has an `id` result column that is
 * not the key, and an UPDATE keyed on it would change another row.
 */
export function sqlResultGridSaveEnabled(
  sql: string,
  resultColumns: string[],
  primaryKeys: string[],
): boolean {
  if (extractTableTarget(sql) == null) return false;
  if (primaryKeys.length === 0) return false;
  // One comparison rule in both gates (#2087 review): the apply path
  // matches PKs case-insensitively (`normalize_identifier` lowercases),
  // so a driver-cased result column (`SELECT ID`) still gates as present.
  const cols = new Set(resultColumns.map((c) => c.toLowerCase()));
  if (!primaryKeys.every((pk) => cols.has(pk.toLowerCase()))) return false;
  const direct = directSelectColumns(sql);
  if (direct == null) return true; // `SELECT *`: every column is the table's.
  const names = new Set(direct.map((n) => n.toLowerCase()));
  return primaryKeys.every((pk) => names.has(pk.toLowerCase()));
}