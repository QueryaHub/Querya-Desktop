/**
 * Groupings / Pivot engine (#2085) — the TS port of Flutter
 * `grid_groupings_engine.dart`: multi-level grouping by column(s) with
 * per-group aggregates (COUNT/SUM/AVG/MIN/MAX over a target column),
 * sorting and the pivot-CSV export. Rows are text cells (the staging-aware
 * display rows), exactly like the Dart engine's `List<List<String>>`.
 */

import { userCollator } from "../lib/collator";

export const GROUPING_AGG_TYPES = ["count", "sum", "avg", "min", "max"] as const;
export type GroupingAggType = (typeof GROUPING_AGG_TYPES)[number];

/** Flutter `GroupingAggType.label` — the chip text prefix. */
export const GROUPING_AGG_LABELS: Record<GroupingAggType, string> = {
  count: "COUNT",
  sum: "SUM",
  avg: "AVG",
  min: "MIN",
  max: "MAX",
};

export const GROUP_SORT_BYS = ["count", "key", "aggregate"] as const;
export type GroupSortBy = (typeof GROUP_SORT_BYS)[number];

export interface GroupAggregationConfig {
  aggType: GroupingAggType;
  /** The column SUM/AVG/MIN/MAX read from; null = COUNT only. */
  targetColIndex: number | null;
}

export const DEFAULT_AGG_CONFIG: GroupAggregationConfig = {
  aggType: "count",
  targetColIndex: null,
};

/** One aggregated group — nested `subGroups` carry the next level. */
export interface GroupedCategory {
  groupKey: string;
  count: number;
  /** Percentage of the root row count. */
  percentage: number;
  rows: string[][];
  aggValue: number | null;
  subGroups: GroupedCategory[];
  level: number;
}

export interface BuildGroupsOptions {
  groupColIndices: number[];
  rows: string[][];
  aggConfig?: GroupAggregationConfig;
  sortBy?: GroupSortBy;
  sortAscending?: boolean;
}

/** `double.tryParse` parity: comma-tolerant, NaN/Inf rejected.
 * shortcut: no locale-aware grouping parse (the Dart engine's
 * parseThousandsSeparated); upgrade if European-format cells appear. */
function parseNumber(cell: string): number | null {
  const trimmed = cell.trim();
  // `Number("")` is 0 — Dart's `double.tryParse("")` is null, so an empty
  // cell must be skipped, not summed as zero (AVG would shift).
  if (trimmed === "") return null;
  const n = Number(trimmed.includes(",") ? trimmed.replace(/,/g, "") : trimmed);
  return Number.isFinite(n) ? n : null;
}

function computeAggregation(
  rows: string[][],
  config: GroupAggregationConfig,
): number | null {
  if (config.aggType === "count") return rows.length;
  if (config.targetColIndex === null) return null;

  const numbers: number[] = [];
  for (const row of rows) {
    const cell = row[config.targetColIndex];
    if (cell === undefined) continue;
    const parsed = parseNumber(cell);
    if (parsed !== null) numbers.push(parsed);
  }
  if (numbers.length === 0) return null;

  switch (config.aggType) {
    case "sum":
      return numbers.reduce((a, b) => a + b, 0);
    case "avg":
      return numbers.reduce((a, b) => a + b, 0) / numbers.length;
    case "min":
      return numbers.reduce((a, b) => (a < b ? a : b));
    case "max":
      return numbers.reduce((a, b) => (a > b ? a : b));
  }
}

function buildSubGroups(
  groupColIndices: number[],
  levelIndex: number,
  rows: string[][],
  totalRootRows: number,
  aggConfig: GroupAggregationConfig,
  sortBy: GroupSortBy,
  sortAscending: boolean,
): GroupedCategory[] {
  if (levelIndex >= groupColIndices.length || rows.length === 0) return [];

  const colIndex = groupColIndices[levelIndex]!;
  const map = new Map<string, string[][]>();
  for (const row of rows) {
    const key = colIndex < row.length ? row[colIndex]! : "NULL";
    const effectiveKey = key === "" ? "(Empty)" : key;
    const bucket = map.get(effectiveKey);
    if (bucket) bucket.push(row);
    else map.set(effectiveKey, [row]);
  }

  const hasNextLevel = levelIndex + 1 < groupColIndices.length;
  const categories: GroupedCategory[] = [];

  for (const [key, categoryRows] of map) {
    const subGroups = hasNextLevel
      ? buildSubGroups(
          groupColIndices,
          levelIndex + 1,
          categoryRows,
          totalRootRows,
          aggConfig,
          sortBy,
          sortAscending,
        )
      : [];
    categories.push({
      groupKey: key,
      count: categoryRows.length,
      percentage:
        totalRootRows > 0 ? (categoryRows.length / totalRootRows) * 100 : 0,
      rows: categoryRows,
      aggValue: computeAggregation(categoryRows, aggConfig),
      subGroups,
      level: levelIndex,
    });
  }

  categories.sort((a, b) => {
    let cmp: number;
    switch (sortBy) {
      case "count":
        cmp = a.count - b.count;
        break;
      case "key":
        // The shared collator (#2729) — the group-key list is user-visible.
        cmp = userCollator.compare(a.groupKey, b.groupKey);
        break;
      case "aggregate": {
        const aVal = a.aggValue ?? a.count;
        const bVal = b.aggValue ?? b.count;
        cmp = aVal - bVal;
        break;
      }
    }
    return sortAscending ? cmp : -cmp;
  });

  return categories;
}

/** Builds multi-level groups by `groupColIndices` with optional aggregation and sorting. */
export function buildGroups({
  groupColIndices,
  rows,
  aggConfig = DEFAULT_AGG_CONFIG,
  sortBy = "count",
  sortAscending = false,
}: BuildGroupsOptions): GroupedCategory[] {
  if (rows.length === 0 || groupColIndices.length === 0) return [];
  return buildSubGroups(
    groupColIndices,
    0,
    rows,
    rows.length,
    aggConfig,
    sortBy,
    sortAscending,
  );
}

/** The pivot summary as CSV, recursively including nested sub-groups
 * (Flutter `exportPivotToCsv`). */
export function exportPivotToCsv({
  groups,
  useCompoundKeys = false,
}: {
  groups: GroupedCategory[];
  useCompoundKeys?: boolean;
}): string {
  const lines: string[] = ["Group Key,Count,Percentage,Aggregate"];

  const writeCategory = (g: GroupedCategory, parentPath = ""): void => {
    const aggStr = g.aggValue !== null ? g.aggValue.toFixed(2) : "-";
    const keyText =
      useCompoundKeys && parentPath !== ""
        ? `${parentPath} > ${g.groupKey}`
        : `${"  ".repeat(g.level)}${g.groupKey}`;
    lines.push(
      `"${keyText.split('"').join('""')}",${g.count},${g.percentage.toFixed(2)}%,${aggStr}`,
    );
    for (const sub of g.subGroups) {
      writeCategory(sub, parentPath === "" ? g.groupKey : `${parentPath} > ${g.groupKey}`);
    }
  };

  for (const g of groups) writeCategory(g);
  return lines.join("\n") + "\n";
}