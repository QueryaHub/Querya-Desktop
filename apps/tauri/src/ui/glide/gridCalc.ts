//! #2083: selection aggregates — Flutter
//! `grid_selection_calc_engine.dart` parity. The maths is the Dart one:
//! trimmed cells, `NULL`/empty count as nulls, non-numeric cells are
//! ignored by Sum/Avg/Median/Min/Max/StdDev, sample standard deviation
//! (n−1), thousands-separated numbers parsed as in Dart
//! (`double.tryParse(s.replaceAll(',', ''))`).

/** Aggregated statistics for a selection of grid cell values. */
export type GridCalcStats = {
  totalCount: number;
  distinctCount: number;
  numericCount: number;
  nullCount: number;
  sum: number | null;
  average: number | null;
  median: number | null;
  min: number | null;
  max: number | null;
  stdDev: number | null;
};

export const emptyGridCalcStats: GridCalcStats = {
  totalCount: 0,
  distinctCount: 0,
  numericCount: 0,
  nullCount: 0,
  sum: null,
  average: null,
  median: null,
  min: null,
  max: null,
  stdDev: null,
};

/** `stats.hasNumericStats` — the numeric aggregates are meaningful. */
export function hasNumericStats(stats: GridCalcStats): boolean {
  return stats.numericCount > 0 && stats.sum !== null;
}

/** Dart `double.tryParse` semantics: `NaN`/non-numeric round-trips reject. */
function tryParseDouble(s: string): number | null {
  const n = s.includes(",") ? Number(s.replace(/,/g, "")) : Number(s);
  if (!Number.isFinite(n)) return null; // covers NaN, ±Infinity, ""
  return n;
}

export function computeGridCalcStats(values: string[]): GridCalcStats {
  if (values.length === 0) return emptyGridCalcStats;

  const distinct = new Set<string>();
  const numeric: number[] = [];
  let sum = 0;
  let nulls = 0;
  let min: number | null = null;
  let max: number | null = null;

  for (const raw of values) {
    const trimmed = raw.trim();
    if (trimmed === "NULL" || trimmed === "") {
      nulls++;
      continue;
    }
    distinct.add(trimmed);
    const parsed = tryParseDouble(trimmed);
    if (parsed === null) continue;
    numeric.push(parsed);
    sum += parsed;
    if (min === null || parsed < min) min = parsed;
    if (max === null || parsed > max) max = parsed;
  }

  const numericCount = numeric.length;
  const average = numericCount > 0 ? sum / numericCount : null;

  // Dart: sort for ≤500 values, QuickSelect beyond. One JS sort is the
  // same semantics with less code — shortcut: no quickselect port,
  // upgrade only if a huge selection measures slow.
  let median: number | null = null;
  if (numericCount > 0) {
    const sorted = [...numeric].sort((a, b) => a - b);
    const mid = Math.floor(numericCount / 2);
    median =
      numericCount % 2 === 1
        ? sorted[mid]
        : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  let stdDev: number | null = null;
  if (numericCount > 1 && average !== null) {
    let varianceSum = 0;
    for (const n of numeric) varianceSum += (n - average) ** 2;
    stdDev = Math.sqrt(varianceSum / (numericCount - 1));
  }

  return {
    totalCount: values.length,
    distinctCount: distinct.size,
    numericCount,
    nullCount: nulls,
    sum: numericCount > 0 ? sum : null,
    average,
    median,
    min,
    max,
    stdDev,
  };
}

/** Dart `GridSelectionCalcEngine.formatNum` — integers bare, otherwise 4
 * decimals with trailing zeros and the trailing dot dropped. */
export function formatNum(val: number | null): string {
  if (val === null) return "-";
  if (Number.isInteger(val)) return String(val);
  const formatted = val.toFixed(4);
  let end = formatted.length;
  while (end > 0 && formatted[end - 1] === "0") end--;
  if (end > 0 && formatted[end - 1] === ".") end--;
  /* #2686 m9 — "-0" is DELIBERATE Dart parity, not a bug: the probe
     confirmed Dart's toStringAsFixed renders a tiny negative the same
     way ("-0.0000" trimmed to "-0"); normalizing to "0" here would
     diverge from grid_selection_calc_engine. */
  return end === formatted.length ? formatted : formatted.slice(0, end);
}

/** Dart `GridCalcStats.toSummaryString` — the copy-all-stats summary. */
export function toSummaryString(stats: GridCalcStats): string {
  const parts = [`Count: ${stats.totalCount}`, `Distinct: ${stats.distinctCount}`];
  if (stats.nullCount > 0) parts.push(`NULLs: ${stats.nullCount}`);
  if (hasNumericStats(stats)) {
    parts.push(`Sum: ${formatNum(stats.sum)}`);
    parts.push(`Avg: ${formatNum(stats.average)}`);
    if (stats.median !== null) parts.push(`Median: ${formatNum(stats.median)}`);
    parts.push(`Min: ${formatNum(stats.min)}`);
    parts.push(`Max: ${formatNum(stats.max)}`);
    if (stats.stdDev !== null) parts.push(`StdDev: ${formatNum(stats.stdDev)}`);
  }
  return parts.join(" | ");
}

/** A cell value as display text — the editor's `cellText` (null/undefined
 * are empty, objects stringify like JSON). */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value);
}

/** A Glide `Rectangle` — the drawn selection rect in data coordinates. */
export type SelectionRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

/** Dart `_dispatchSelectionValues`: the selected rects' cell texts, row
 * then column per rect, out-of-range cells skipped. */
export function selectionValues(
  rows: unknown[][],
  rects: readonly SelectionRect[] | undefined,
): string[] {
  if (!rects) return [];
  const values: string[] = [];
  for (const { x, y, width, height } of rects) {
    for (let r = y; r < y + height; r++) {
      const row = rows[r];
      if (!row) continue;
      for (let c = x; c < x + width; c++) {
        if (c < row.length) values.push(cellText(row[c]));
      }
    }
  }
  return values;
}