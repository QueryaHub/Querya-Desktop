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
 * editable cell (#2599).
 */
export function booleanCellFor(
  colName: string,
  raw: unknown,
  editable = false,
): BooleanCell | null {
  if (!isBooleanColumn(colName)) return null;
  let checked: boolean;
  if (raw === true || raw === 1 || raw === "1") checked = true;
  else if (raw === false || raw === 0 || raw === "0") checked = false;
  else return null;
  return {
    kind: GridCellKind.Boolean,
    data: checked,
    readonly: !editable,
    allowOverlay: false,
  };
}