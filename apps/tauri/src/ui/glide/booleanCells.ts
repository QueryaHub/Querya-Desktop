import { GridCellKind, type BooleanCell } from "@glideapps/glide-data-grid";

/**
 * #2599: boolean columns rendered raw `1`/`0` (SQLite demo) or `true`/
 * `false` (mysql BOOLEAN, postgres bool) forced the 1/0 mapping to be
 * recalled per cell. `columns` events carry names only — the grid never sees
 * driver type introspection — so boolean columns are detected by the
 * `is_*` / `has_*` / `can_*` name heuristic (documented in the PR); every
 * other INTEGER column keeps its raw number rendering.
 */
const BOOLEAN_NAME = /^(is|has|can)[_]/i;

/** True when the column name marks a boolean under the name heuristic. */
export function isBooleanColumn(name: string): boolean {
  return BOOLEAN_NAME.test(name);
}

/**
 * A boolean (checkbox) cell for boolean columns, `null` when the column is
 * not boolean or the value is not 0/1-shaped (NULL keeps the italic "NULL"
 * text cell; unexpected values like `2` fall back to text). `editable`
 * gates `readonly` so a staging grid can toggle booleans like any other
 * editable cell, and lets an empty (unset) value become a clickable
 * BooleanEmpty checkbox instead of a blank text cell (#2599).
 */
export function booleanCellFor(
  colName: string,
  raw: unknown,
  editable = false,
): BooleanCell | null {
  if (!isBooleanColumn(colName)) return null;
  let data: boolean | null;
  if (raw === true || raw === 1 || raw === "1") data = true;
  else if (raw === false || raw === 0 || raw === "0") data = false;
  // BooleanEmpty (`null`) renders the clickable empty checkbox; only when
  // editable — readonly draws BooleanEmpty as nothing (drawBoolean gate).
  else if (editable && raw === "") data = null;
  else return null;
  return {
    kind: GridCellKind.Boolean,
    data,
    readonly: !editable,
    allowOverlay: false,
  };
}

/**
 * Paste normaliser for boolean cells (DataEditor `coercePasteValue`):
 * accepts both vocabularies — the raw "1"/"0" the grid copies and Glide's
 * "true"/"false" — plus "" → BooleanEmpty. `undefined` = not boolean-ish
 * (leave Glide's renderer onPaste to handle it).
 */
export function pasteBooleanValue(
  value: string,
): boolean | null | undefined {
  const v = value.trim().toLowerCase();
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;
  if (v === "") return null;
  return undefined;
}