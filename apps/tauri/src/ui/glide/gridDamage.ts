//! #2283: pinpoint invalidation for the Glide grid.
//!
//! Glide blits only damaged cells. A content-only change (a staging edit)
//! swaps the row buffer, and the old path damaged every row × column —
//! 5k×20 = 100k cell objects per commit, 50k×20 = 1M. A staging edit
//! replaces exactly the edited row array and keeps the others by
//! reference, so an identity diff against the previous buffer narrows
//! the damage to the rows that actually changed. Row insert/remove
//! shifts the buffer: every row from the change point mismatches by
//! identity and is damaged — still correct, and never more than the
//! full-grid pass it replaces.

/**
 * Cells to damage when the row buffer swaps from `prev` to `next`.
 * `null` prev (first paint, nothing to diff) damages the whole grid.
 * Returns `[col, row]` tuples in row-major order.
 */
export function damagedCells(
  prev: readonly (readonly unknown[])[] | null,
  next: readonly (readonly unknown[])[],
  columns: number,
): [number, number][] {
  const cells: [number, number][] = [];
  const damageRow = (r: number) => {
    for (let c = 0; c < columns; c++) cells.push([c, r]);
  };
  if (prev === null) {
    for (let r = 0; r < next.length; r++) damageRow(r);
    return cells;
  }
  for (let r = 0; r < next.length; r++) {
    if (prev[r] !== next[r]) damageRow(r);
  }
  return cells;
}