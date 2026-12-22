import { describe, expect, it } from "vitest";
import { parseSortKey, sortRowsWithIndices } from "./gridSorting";

function texts(rows: unknown[][], col = 0): string[] {
  return rows.map((r) => String(r[col]));
}

describe("sortRowsWithIndices", () => {
  it("sorts numbers numerically, not lexicographically", () => {
    const rows = [[10], [2], [100], [1]];
    const out = sortRowsWithIndices(rows, 0, "ascending");
    expect(texts(out.rows)).toEqual(["1", "2", "10", "100"]);
    expect(out.indices).toEqual([3, 1, 0, 2]);
  });

  it("puts NULL and empty last in ascending, first in descending", () => {
    const rows = [[null], ["b"], [""], ["a"]];
    const asc = sortRowsWithIndices(rows, 0, "ascending");
    // null and "" are both nullOrEmpty — the stable order keeps model order.
    expect(texts(asc.rows)).toEqual(["a", "b", "null", ""]);
    const desc = sortRowsWithIndices(rows, 0, "descending");
    expect(texts(desc.rows)).toEqual(["null", "", "b", "a"]);
  });

  it("sorts strings case-insensitively with a raw tie-break", () => {
    const rows = [["delta"], ["Alpha"], ["alpha"], ["CERBERUS"], ["cerberus"]];
    const out = sortRowsWithIndices(rows, 0, "ascending");
    // Lowercase compare: alpha < alpha < cerberus(raw c) ... ties keep the
    // case-insensitive order, then the raw string breaks the tie.
    expect(texts(out.rows).map((t) => t.toLowerCase())).toEqual([
      "alpha",
      "alpha",
      "cerberus",
      "cerberus",
      "delta",
    ]);
    expect(out.rows[0]![0]).toBe("Alpha"); // "Alpha" < "alpha" raw
  });

  it("sorts ISO timestamps chronologically", () => {
    const rows = [
      ["2024-03-01T00:00:00Z"],
      ["2023-12-31T23:59:59Z"],
      ["2024-01-15T10:30:00Z"],
    ];
    const out = sortRowsWithIndices(rows, 0, "ascending");
    expect(texts(out.rows)).toEqual([
      "2023-12-31T23:59:59Z",
      "2024-01-15T10:30:00Z",
      "2024-03-01T00:00:00Z",
    ]);
  });

  it("mixed-type pairs compare on the build-time lowered form (#2723)", () => {
    // numeric/dateTime cells falling through to the case-insensitive
    // branch must not allocate a toLowerCase per comparison — the order
    // is the lowered strRaw compare with the raw tie-break, unchanged.
    const rows = [
      ["10"],
      ["apple"],
      ["2024-01-15T10:30:00Z"],
      ["Banana"],
      ["Apple"],
    ];
    const out = sortRowsWithIndices(rows, 0, "ascending");
    expect(texts(out.rows)).toEqual([
      "10",
      "2024-01-15T10:30:00Z",
      "Apple",
      "apple",
      "Banana",
    ]);
  });

  it("keeps the display→model mapping stable for equal keys", () => {
    const rows = [["a", 1], ["a", 2], ["a", 3]];
    const out = sortRowsWithIndices(rows, 0, "ascending");
    expect(out.indices).toEqual([0, 1, 2]);
    expect(out.rows).toEqual(rows);
  });

  it("sorts by another column and maps rows through it", () => {
    const rows = [
      ["x", 3],
      ["y", 1],
      ["z", 2],
    ];
    const out = sortRowsWithIndices(rows, 1, "ascending");
    expect(out.indices).toEqual([1, 2, 0]);
    expect(texts(out.rows, 1)).toEqual(["1", "2", "3"]);
  });

  it("treats missing cells as NULL", () => {
    const rows = [["b"], [], ["a"]];
    const out = sortRowsWithIndices(rows, 0, "ascending");
    expect(out.indices).toEqual([2, 0, 1]);
  });

  it("returns the input unchanged for an empty grid or bad column", () => {
    expect(sortRowsWithIndices([], 0, "ascending").rows).toEqual([]);
    const rows = [["b"], ["a"]];
    const bad = sortRowsWithIndices(rows, -1, "ascending");
    expect(bad.rows).toEqual(rows);
    expect(bad.indices).toEqual([0, 1]);
  });
});
describe("parseSortKey cache (#2283)", () => {
  it("returns the identical key object for repeated text (cache hit)", () => {
    // Identity, not equality: the cache must hand back the SAME object —
    // a re-parse would allocate a new one.
    expect(parseSortKey("42")).toBe(parseSortKey("42"));
    expect(parseSortKey("2026-12-10T00:00:00Z")).toBe(
      parseSortKey("2026-12-10T00:00:00Z"),
    );
    expect(parseSortKey("hello")).toBe(parseSortKey("hello"));
  });

  it("keeps distinct texts distinct", () => {
    expect(parseSortKey("42")).not.toBe(parseSortKey("43"));
    expect(parseSortKey("42").type).toBe("numeric");
    expect(parseSortKey("").type).toBe("nullOrEmpty");
  });
});
