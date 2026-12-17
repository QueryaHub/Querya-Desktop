/**
 * Natural grid-row sort — Flutter `grid_sorting.dart` parity (#2064).
 *
 * NULL/empty values sort last in ascending (first in descending), numeric
 * values compare numerically, ISO-ish timestamps compare chronologically,
 * everything else compares case-insensitively with a raw-string tie-break.
 */

export type GridSortOrder = "ascending" | "descending";

type SortKeyType = "nullOrEmpty" | "numeric" | "dateTime" | "string";

interface SortKey {
  type: SortKeyType;
  /** numeric — the parsed value */
  numVal?: number;
  /** dateTime — epoch millis */
  dtMs?: number;
  /** lowercased form — every type but nullOrEmpty carries it (#2723:
   * the mixed-type comparator branch used to re-lowercase inside
   * compareSortKeys, O(n log n) allocations on mixed columns). */
  strLower?: string;
  /** raw text (numeric/dateTime/string carry their source value) */
  strRaw: string;
}

const NUMERIC_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** Stringify a query cell the way the grid paints it (NULL sentinel first). */
function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value);
}

// #2283: a re-sort re-parsed every cell (NUMERIC_RE + Date.parse each) —
// the same text recurs across rows (statuses, categories) and across
// re-sorts of the same buffer. The key is a pure function of the text, so
// cache it by raw text with a hard cap; overflow clears rather than
// evicts (a >5k-distinct-value sort column re-parses once per session).
const SORT_KEY_CACHE_MAX = 5_000;
const sortKeyCache = new Map<string, SortKey>();

export function parseSortKey(val: string): SortKey {
  const cached = sortKeyCache.get(val);
  if (cached !== undefined) return cached;
  const key = computeSortKey(val);
  if (sortKeyCache.size >= SORT_KEY_CACHE_MAX) sortKeyCache.clear();
  sortKeyCache.set(val, key);
  return key;
}

function computeSortKey(val: string): SortKey {
  if (val === "NULL" || val === "") {
    return { type: "nullOrEmpty", strRaw: val };
  }
  if (NUMERIC_RE.test(val)) {
    return {
      type: "numeric",
      numVal: Number(val),
      strLower: val.toLowerCase(),
      strRaw: val,
    };
  }
  const ms = Date.parse(val);
  if (!Number.isNaN(ms)) {
    return { type: "dateTime", dtMs: ms, strLower: val.toLowerCase(), strRaw: val };
  }
  return { type: "string", strLower: val.toLowerCase(), strRaw: val };
}

/** Flutter `_SortKey.compareTo`. */
export function compareSortKeys(a: SortKey, b: SortKey): number {
  if (a.type === "nullOrEmpty" && b.type === "nullOrEmpty") return 0;
  if (a.type === "nullOrEmpty") return 1;
  if (b.type === "nullOrEmpty") return -1;

  if (a.type === "numeric" && b.type === "numeric") {
    return a.numVal! < b.numVal! ? -1 : a.numVal! > b.numVal! ? 1 : 0;
  }
  if (a.type === "dateTime" && b.type === "dateTime") {
    return a.dtMs! < b.dtMs! ? -1 : a.dtMs! > b.dtMs! ? 1 : 0;
  }

  // Mixed numeric/dateTime/string pairs fall through to the case-insensitive
  // raw comparison, exactly as the Dart key does. #2723: every non-null key
  // carries its lowered form from build time — no per-comparison toLowerCase.
  const aLower = a.strLower ?? a.strRaw.toLowerCase();
  const bLower = b.strLower ?? b.strRaw.toLowerCase();
  if (aLower < bLower) return -1;
  if (aLower > bLower) return 1;
  if (a.strRaw < b.strRaw) return -1;
  if (a.strRaw > b.strRaw) return 1;
  return 0;
}

export interface SortedGridRows {
  rows: unknown[][];
  /** `indices[i]` = the model row now shown at display row `i`. */
  indices: number[];
}

/**
 * Sort `rows` by `columnIndex`, returning the reordered rows plus the
 * display→model index mapping (the staging buffer keys on model rows).
 * JS `Array.prototype.sort` is stable, so equal keys keep model order —
 * Flutter's Dart sort leaves ties unordered; stable is the closer parity.
 */
export function sortRowsWithIndices(
  rows: readonly unknown[][],
  columnIndex: number,
  order: GridSortOrder,
): SortedGridRows {
  if (rows.length === 0 || columnIndex < 0) {
    return { rows: [...rows], indices: rows.map((_, i) => i) };
  }
  const keys = rows.map((row) =>
    parseSortKey(cellText(row[columnIndex] ?? "")),
  );
  const indices = rows.map((_, i) => i);
  indices.sort((a, b) => {
    const cmp = compareSortKeys(keys[a]!, keys[b]!);
    return order === "ascending" ? cmp : -cmp;
  });
  return {
    rows: indices.map((i) => rows[i]!),
    indices,
  };
}