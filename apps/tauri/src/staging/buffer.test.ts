import { describe, expect, it } from "vitest";
import { rowsToStrings, StagingBuffer } from "./buffer";

describe("rowsToStrings", () => {
  it("keeps big-id strings exact (#2035)", () => {
    // Decoders now send integers beyond ±2^53 as strings — the staging
    // round-trip must not degrade them to a lossy double.
    expect(rowsToStrings([["9007199254740993"]])[0]).toEqual([
      "9007199254740993",
    ]);
  });

  it("maps nullish cells to the NULL sentinel", () => {
    expect(rowsToStrings([[null, undefined, 42, true]])[0]).toEqual([
      "NULL",
      "NULL",
      "42",
      "true",
    ]);
  });
});

describe("toApplySnapshot delta wire (#2277)", () => {
  const baseline = () =>
    new StagingBuffer(
      ["id", "name"],
      [
        ["1", "alice"],
        ["2", "bob"],
        ["3", "carol"],
        ["4", "dave"],
      ],
      ["id"],
    );

  it("ships only the edited and deleted rows, with their original values", () => {
    const buf = baseline();
    buf.setCell(1, 1, "renamed");
    buf.toggleDeleteRow(2);
    const snap = buf.toApplySnapshot();
    expect(snap.originalRowCount).toBe(4);
    expect(snap.originalRowsDelta).toEqual([
      { row: 1, values: ["2", "bob"] },
      { row: 2, values: ["3", "carol"] },
    ]);
    expect(snap.modifiedCells).toEqual([{ row: 1, col: 1, value: "renamed" }]);
    expect(snap.deletedRowIndices).toEqual([2]);
  });

  it("sends an empty delta when nothing is staged", () => {
    const snap = baseline().toApplySnapshot();
    expect(snap.originalRowCount).toBe(4);
    expect(snap.originalRowsDelta).toEqual([]);
  });
});
