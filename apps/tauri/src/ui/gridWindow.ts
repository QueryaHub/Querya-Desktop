/**
 * Subtable row windowing (#2630) — the groupings pivot renders raw group
 * rows into a DOM table; a 5000-row group used to mount all 5000 rows.
 * Past the threshold only a scroll window (+ overscan) stays in the DOM,
 * with spacer rows carrying the scroll extent — the co-located pure
 * helper pattern of treeSlice.ts, so the math is testable without a DOM.
 */

/** Rows at or below this render in full — windowing below it is noise. */
export const SUBTABLE_WINDOW_ABOVE = 500;

/** Rows kept beyond the viewport on each side. */
export const SUBTABLE_OVERSCAN = 20;

/** Estimated subtable row height: 3px padding ×2 + one 12px line + the
 * 1px hairline. Cells are single-line nowrap, so rows are uniform —
 * the estimate feeds only the spacers, and the overscan absorbs its
 * error. shortcut: estimate, measure real row height if rows ever wrap. */
export const SUBTABLE_ROW_HEIGHT = 22;

/** `.subgrid` max-height — the viewport before the first scroll event
 * reports clientHeight (jsdom reports 0). */
export const SUBTABLE_VIEWPORT = 220;

export type RowWindow = {
  start: number;
  end: number;
  padTop: number;
  padBottom: number;
};

/** The window of `total` rows visible at `scrollTop` in a
 * `viewportHeight`-tall scroller (0 = the CSS default). */
export function windowRows(
  total: number,
  scrollTop: number,
  viewportHeight: number,
): RowWindow {
  if (total <= SUBTABLE_WINDOW_ABOVE) {
    return { start: 0, end: total, padTop: 0, padBottom: 0 };
  }
  const rowH = SUBTABLE_ROW_HEIGHT;
  const vh = viewportHeight > 0 ? viewportHeight : SUBTABLE_VIEWPORT;
  const first = Math.max(
    0,
    Math.floor(Math.max(0, scrollTop) / rowH) - SUBTABLE_OVERSCAN,
  );
  const count = Math.ceil(vh / rowH) + SUBTABLE_OVERSCAN * 2;
  const end = Math.min(total, first + count);
  return {
    start: first,
    end,
    padTop: first * rowH,
    padBottom: (total - end) * rowH,
  };
}