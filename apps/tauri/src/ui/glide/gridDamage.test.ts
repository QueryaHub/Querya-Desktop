//! #2283: the damage diff must cover exactly the rows a buffer swap
//! touched — a staged edit keeps untouched rows by reference, so the
//! identity diff narrows 100k cells to the edited row.
import { describe, expect, it } from "vitest";
import { damagedCells } from "./gridDamage";

const row = (v: string) => [v];

describe("damagedCells", () => {
  it("damages the whole grid when there is no previous buffer", () => {
    const cells = damagedCells(null, [row("a"), row("b")], 3);
    expect(cells).toEqual([
      { cell: [0, 0] },
      { cell: [1, 0] },
      { cell: [2, 0] },
      { cell: [0, 1] },
      { cell: [1, 1] },
      { cell: [2, 1] },
    ]);
  });

  it("damages only the rows whose identity changed", () => {
    const a = row("a");
    const c = row("c");
    const prev = [a, row("b"), c];
    const next = [a, row("B-edited"), c]; // replace the edited row only
    const cells = damagedCells(prev, next, 2);
    expect(cells).toEqual([
      { cell: [0, 1] },
      { cell: [1, 1] },
    ]);
  });

  it("damages nothing when every row keeps its identity", () => {
    const rows = [row("a"), row("b")];
    expect(damagedCells(rows, rows, 4)).toEqual([]);
  });

  it("damages an appended row only", () => {
    const prev = [row("a"), row("b")];
    const next = [...prev, row("c")];
    const cells = damagedCells(prev, next, 2);
    expect(cells).toEqual([
      { cell: [0, 2] },
      { cell: [1, 2] },
    ]);
  });

  it("damages the shifted tail after a head insert", () => {
    const prev = [row("a"), row("b")];
    const next = [row("new"), prev[0]!, prev[1]!];
    const cells = damagedCells(prev, next, 2);
    // Every row from the insert point mismatches by identity.
    expect(cells.length).toBe(6);
    expect(new Set(cells.map((x) => x.cell[1]))).toEqual(new Set([0, 1, 2]));
  });

  it("bounds damage by the new length on a removal", () => {
    const prev = [row("a"), row("b"), row("c")];
    const next = [prev[0]!, prev[2]!];
    const cells = damagedCells(prev, next, 2);
    // Row 1 of the new buffer is prev[2] (shifted) — damaged; row 0 kept.
    expect(cells).toEqual([
      { cell: [0, 1] },
      { cell: [1, 1] },
    ]);
  });
});