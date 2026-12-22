import { describe, expect, it } from "vitest";
import { ROW_MARKER_WIDTH, sizeGlideColumns } from "./columnWidths";

describe("sizeGlideColumns", () => {
  it("sets grow when viewport has spare width", () => {
    const cols = sizeGlideColumns({
      columns: ["id", "name"],
      rows: [[1, "a"]],
      viewportWidth: 1200,
    });
    expect(cols).toHaveLength(2);
    expect(cols.every((c) => c.grow === 1)).toBe(true);
    const total = cols.reduce((s, c) => s + c.width, 0);
    expect(total).toBeLessThan(1200 - ROW_MARKER_WIDTH);
  });

  it("skips grow when content already fills the viewport", () => {
    const wide = "x".repeat(80);
    const cols = sizeGlideColumns({
      columns: [wide, wide, wide, wide, wide],
      rows: [[wide, wide, wide, wide, wide]],
      viewportWidth: 400,
    });
    expect(cols.every((c) => c.grow === 0)).toBe(true);
  });

  /// #2044: the grid mounts on the columns event with an empty buffer —
  /// widths must grow once the streamed rows land, not stay header-sized.
  it("re-sizes from content that arrives after mount", () => {
    const atMount = sizeGlideColumns({
      columns: ["id", "payload"],
      rows: [],
      viewportWidth: 1200,
    });
    // The stream grows the SAME buffer in place — the length dep is the
    // invalidation signal, so only the recomputation matters here.
    const rows: unknown[][] = [];
    rows.push([1, "x".repeat(120)]);
    const afterStream = sizeGlideColumns({
      columns: ["id", "payload"],
      rows,
      viewportWidth: 1200,
    });
    const atMountPayload = atMount[1]!;
    const streamedPayload = afterStream[1]!;
    expect(streamedPayload.width).toBeGreaterThan(atMountPayload.width);
    expect(streamedPayload.width).toBe(280); // clamped to MAX_COLUMN_WIDTH
  });

  /* #2686 m8 — CJK glyphs are two units wide (the 7.5px-per-char
     constant is a Latin width); counting UTF-16 length truncated CJK
     columns to half their rendered width. */
  it("counts CJK cells as two glyph units", () => {
    const cjk = sizeGlideColumns({
      columns: ["名前"],
      rows: [["ユーザー名"]], // 5 chars → 10 units
      viewportWidth: 4000,
    });
    const latin = sizeGlideColumns({
      columns: ["名前"],
      rows: [["a".repeat(10)]], // 10 units
      viewportWidth: 4000,
    });
    expect(cjk[0]!.width).toBe(latin[0]!.width);
    expect(cjk[0]!.width).toBeGreaterThan(5 * 7.5 + 38); // > UTF-16-length math
  });
});
