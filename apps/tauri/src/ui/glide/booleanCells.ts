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

/** Checkbox square size — glide's `defaultCellMaxSize`; the cell sets it
 * explicitly so the deleted-row strikethrough tracks the drawn box. */
export const BOOLEAN_MAX_SIZE = 20;

/** True when the column name marks a boolean under the name heuristic. */
export function isBooleanColumn(name: string): boolean {
  return BOOLEAN_NAME.test(name);
}

/**
 * Shared token normaliser — the render path (`booleanCellFor`) and the
 * paste path (`pasteBooleanValue`) both go through this so their boolean
 * vocabularies can never drift apart again (#2599 review). Accepts both
 * spellings: the raw "1"/"0" the grid copies and Glide's "true"/"false"
 * (trim + case-insensitive). `undefined` = not a boolean token.
 */
function normalizeToken(token: string): boolean | undefined {
  const v = token.trim().toLowerCase();
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;
  return undefined;
}

/**
 * A boolean (checkbox) cell for boolean columns, `null` when the column is
 * not boolean or the value is not boolean-shaped (NULL keeps the italic
 * "NULL" text cell; unexpected values like `2` or `"yes"` fall back to
 * text). `editable` gates `readonly` so a staging grid can toggle booleans
 * like any other editable cell, and lets an empty (unset) value become a
 * clickable BooleanEmpty checkbox instead of a blank text cell (#2599).
 *
 * The BooleanEmpty state (`data: null`) fires for raw `""` — the inserted-
 * row padding, i.e. the genuinely unset case; the query path maps null →
 * "NULL" (italic text) long before this function, so a stored NULL never
 * becomes a checkbox. Clicking an empty checkbox sets true (glide's
 * `toggleBoolean(null) === true`); the NULL sentinel itself is only written
 * by pasting empty text (handleCellEdited's null branch).
 */
export function booleanCellFor(
  colName: string,
  raw: unknown,
  editable = false,
): BooleanCell | null {
  if (!isBooleanColumn(colName)) return null;
  let data: boolean | null;
  if (typeof raw === "boolean") {
    data = raw;
  } else if (typeof raw === "string") {
    const token = normalizeToken(raw);
    if (token === undefined) {
      // An empty/unset string is the clickable BooleanEmpty — but only in
      // editable grids (readonly draws BooleanEmpty as nothing, the
      // `drawBoolean` gate); any other non-boolean string falls back to
      // the text cell.
      return raw.trim() === "" && editable
        ? {
            kind: GridCellKind.Boolean,
            data: null,
            readonly: false,
            allowOverlay: false,
            maxSize: BOOLEAN_MAX_SIZE,
          }
        : null;
    }
    data = token;
  } else if (raw === 1) {
    data = true;
  } else if (raw === 0) {
    data = false;
  } else {
    return null; // NULL / undefined / unexpected (2, …) → text cell
  }
  return {
    kind: GridCellKind.Boolean,
    data,
    readonly: !editable,
    allowOverlay: false,
    maxSize: BOOLEAN_MAX_SIZE,
  };
}

/**
 * Paste normaliser for boolean cells (DataEditor `coercePasteValue`):
 * accepts both vocabularies via the shared `normalizeToken`, plus
 * "" → BooleanEmpty. `undefined` = not boolean-ish (leave Glide's renderer
 * onPaste to handle it).
 */
export function pasteBooleanValue(
  value: string,
): boolean | null | undefined {
  if (value.trim() === "") return null;
  return normalizeToken(value);
}