//! #2630 — the subtable row window: the pure math behind the groupings
//! virtualization (threshold, overscan, clamping, spacer extent).
import { describe, expect, it } from "vitest";
import {
  SUBTABLE_OVERSCAN,
  SUBTABLE_ROW_HEIGHT,
  SUBTABLE_VIEWPORT,
  SUBTABLE_WINDOW_ABOVE,
  windowRows,
} from "./gridWindow";

describe("windowRows (#2630)", () => {
  it("passes lists up to the threshold through in full", () => {
    const w = windowRows(SUBTABLE_WINDOW_ABOVE, 9999, 0);
    expect(w).toEqual({ start: 0, end: SUBTABLE_WINDOW_ABOVE, padTop: 0, padBottom: 0 });
  });

  it("windows around the scroll position with overscan on both sides", () => {
    // scrollTop 2200 = row 100 → the window starts 20 rows before it.
    const w = windowRows(5000, 100 * SUBTABLE_ROW_HEIGHT, SUBTABLE_VIEWPORT);
    expect(w.start).toBe(100 - SUBTABLE_OVERSCAN);
    expect(w.end).toBe(
      w.start + Math.ceil(SUBTABLE_VIEWPORT / SUBTABLE_ROW_HEIGHT) + SUBTABLE_OVERSCAN * 2,
    );
    expect(w.end - w.start).toBeLessThan(5000);
  });

  it("spacers carry the full scroll extent", () => {
    const w = windowRows(5000, 44 * SUBTABLE_ROW_HEIGHT, SUBTABLE_VIEWPORT);
    expect(w.padTop).toBe(w.start * SUBTABLE_ROW_HEIGHT);
    expect(w.padTop + (w.end - w.start) * SUBTABLE_ROW_HEIGHT + w.padBottom).toBe(
      5000 * SUBTABLE_ROW_HEIGHT,
    );
  });

  it("clamps at both edges (negative and past-the-end scroll)", () => {
    const top = windowRows(5000, -500, SUBTABLE_VIEWPORT);
    expect(top.start).toBe(0);
    expect(top.padTop).toBe(0);
    const bottom = windowRows(5000, 5000 * SUBTABLE_ROW_HEIGHT, SUBTABLE_VIEWPORT);
    expect(bottom.end).toBe(5000);
    expect(bottom.padBottom).toBe(0);
    expect(bottom.start).toBeGreaterThan(0);
  });

  it("falls back to the CSS viewport when the scroller reports 0", () => {
    const w = windowRows(5000, 0, 0);
    expect(w.start).toBe(0);
    expect(w.end).toBe(
      Math.ceil(SUBTABLE_VIEWPORT / SUBTABLE_ROW_HEIGHT) + SUBTABLE_OVERSCAN * 2,
    );
  });
});