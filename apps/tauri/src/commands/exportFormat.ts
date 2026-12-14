/**
 * Result-grid export formatters — the TS mirror of Flutter's
 * `DataExportService.formatCsv` / `formatJson` / `formatMarkdownTable`
 * (#2099 palette parity). Grid cells arrive as `unknown` from the query
 * stream; the export convention matches the Flutter grid: a missing cell
 * is the string `NULL`, and JSON maps `NULL` back to `null`.
 */

export type ResultExportFormat = "csv" | "json" | "markdown";

/** Display text of one cell — `NULL` for a missing/null value. */
function cellText(value: unknown): string {
  return value === null || value === undefined ? "NULL" : String(value);
}

/** RFC 4180 escaping (`result_grid_csv.dart`). shortcut: no formula-cell
 * prefix for `=`/`+`/`-`/`@` cells — Flutter's export writes raw bytes
 * too, so both apps open `=SUM(A1)` as an Excel formula; the quote
 * escaping below is the whole rule. Add the prefix if parity ever breaks. */
function escapeCsvField(s: string): string {
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function formatCsv(columns: string[], rows: unknown[][]): string {
  const lines = [columns.map(escapeCsvField).join(",")];
  for (const row of rows) {
    const cells: string[] = [];
    for (let i = 0; i < columns.length; i++) {
      // Short rows pad with an empty cell — `formatCsvDataRow`.
      cells.push(i < row.length ? escapeCsvField(cellText(row[i])) : "");
    }
    lines.push(cells.join(","));
  }
  return lines.join("\n");
}

function formatJson(columns: string[], rows: unknown[][]): string {
  const list = rows.map((row) => {
    const obj: Record<string, string | null> = {};
    for (let i = 0; i < columns.length; i++) {
      const val = i < row.length ? row[i] : null;
      const text = val === null || val === undefined ? "NULL" : String(val);
      obj[columns[i]] = text === "NULL" ? null : text;
    }
    return obj;
  });
  return JSON.stringify(list, null, 2);
}

function escapeMd(s: string): string {
  if (s === "NULL") return "`NULL`";
  return s.replace(/\|/g, "\\|").replace(/\r\n/g, " ").replace(/\n/g, " ");
}

function formatMarkdown(columns: string[], rows: unknown[][]): string {
  if (columns.length === 0) return "";
  const lines = [
    `| ${columns.map(escapeMd).join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
  ];
  for (const row of rows) {
    const cells: string[] = [];
    for (let i = 0; i < columns.length; i++) {
      cells.push(
        i < row.length ? escapeMd(cellText(row[i])) : "`NULL`",
      );
    }
    lines.push(`| ${cells.join(" | ")} |`);
  }
  return `${lines.join("\n")}\n`;
}

/** Formats a result grid in the requested export format. */
export function formatResult(
  columns: string[],
  rows: unknown[][],
  format: ResultExportFormat,
): string {
  switch (format) {
    case "csv":
      return formatCsv(columns, rows);
    case "json":
      return formatJson(columns, rows);
    case "markdown":
      return formatMarkdown(columns, rows);
  }
}