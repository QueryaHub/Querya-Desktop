//! #2085: the groupings / pivot engine — the `grid_groupings_engine.dart`
//! port: single & multi-level grouping, aggregates over a target column,
//! sorting and the pivot-CSV export.
import { describe, expect, it } from "vitest";
import {
  buildGroups,
  exportPivotToCsv,
  type GroupedCategory,
} from "./gridGroupings";

const ROWS = [
  ["1", "us", "alice", "10"],
  ["2", "eu", "bob", "20"],
  ["3", "us", "cara", "30"],
  ["4", "eu", "dan", "40"],
  ["5", "", "eve", "50"],
];

function byKey(groups: GroupedCategory[], key: string) {
  const g = groups.find((c) => c.groupKey === key);
  if (!g) throw new Error(`no group ${key}`);
  return g;
}

describe("buildGroups (#2085)", () => {
  it("groups rows by one column with counts and percentages", () => {
    const groups = buildGroups({ groupColIndices: [1], rows: ROWS });
    expect(groups.map((g) => g.groupKey)).toEqual(["us", "eu", "(Empty)"]); // count desc, stable ties keep insertion order
    const us = byKey(groups, "us");
    expect(us.count).toBe(2);
    expect(us.percentage).toBeCloseTo(40);
    expect(us.rows).toHaveLength(2);
    // COUNT is the default aggregate — the row count.
    expect(us.aggValue).toBe(2);
  });

  it("maps empty cells to (Empty) and missing cells to NULL", () => {
    const groups = buildGroups({ groupColIndices: [1], rows: ROWS });
    expect(byKey(groups, "(Empty)").count).toBe(1);
    const ragged = buildGroups({
      groupColIndices: [5],
      rows: [["1", "a"]],
    });
    expect(byKey(ragged, "NULL").count).toBe(1);
  });

  it("computes SUM/AVG/MIN/MAX over the target column", () => {
    for (const [agg, want] of [
      ["sum", 60],
      ["avg", 30],
      ["min", 20],
      ["max", 40],
    ] as const) {
      const groups = buildGroups({
        groupColIndices: [1],
        rows: ROWS,
        aggConfig: { aggType: agg, targetColIndex: 3 },
      });
      // The eu bucket carries the 20 and 40 rows.
      expect(byKey(groups, "eu").aggValue, agg).toBe(want);
    }
    // A non-numeric cell is skipped; an all-unparseable bucket is null.
    const rows = [["1", "us", "x", "1,234.5"], ["2", "us", "y", "oops"]];
    const groups = buildGroups({
      groupColIndices: [1],
      rows,
      aggConfig: { aggType: "sum", targetColIndex: 3 },
    });
    expect(byKey(groups, "us").aggValue).toBe(1234.5);
    // An empty cell is skipped, not summed as zero (AVG stays honest).
    const blanks = buildGroups({
      groupColIndices: [0],
      rows: [["a", ""], ["a", "5"], ["a", "9"]],
      aggConfig: { aggType: "avg", targetColIndex: 1 },
    });
    expect(blanks[0]!.aggValue).toBe(7);
  });

  it("builds multi-level nested groups", () => {
    const groups = buildGroups({ groupColIndices: [1, 2], rows: ROWS });
    expect(groups.map((g) => g.groupKey)).toEqual(["us", "eu", "(Empty)"]); // count desc, stable ties keep insertion order
    const us = byKey(groups, "us");
    expect(us.level).toBe(0);
    expect(us.subGroups.map((g) => g.groupKey)).toEqual(["alice", "cara"]);
    expect(us.subGroups[0]!.level).toBe(1);
    expect(us.subGroups[0]!.count).toBe(1);
    // Leaf groups carry the rows.
    expect(us.subGroups[0]!.rows).toEqual([["1", "us", "alice", "10"]]);
  });

  it("sorts by count, key and aggregate in both directions", () => {
    expect(
      buildGroups({ groupColIndices: [1], rows: ROWS }).map((g) => g.groupKey),
    ).toEqual(["us", "eu", "(Empty)"]); // count desc: 2, 2, 1 — stable ties
    expect(
      buildGroups({
        groupColIndices: [1],
        rows: ROWS,
        sortBy: "key",
        sortAscending: true,
      }).map((g) => g.groupKey),
    ).toEqual(["(Empty)", "eu", "us"]);
    const aggDesc = buildGroups({
      groupColIndices: [2],
      rows: ROWS,
      aggConfig: { aggType: "sum", targetColIndex: 3 },
      sortBy: "aggregate",
    });
    expect(aggDesc.map((g) => g.aggValue)).toEqual([50, 40, 30, 20, 10]);
  });

  it("returns nothing without rows or group columns", () => {
    expect(buildGroups({ groupColIndices: [0], rows: [] })).toEqual([]);
    expect(buildGroups({ groupColIndices: [], rows: ROWS })).toEqual([]);
  });
});

describe("exportPivotToCsv (#2085)", () => {
  it("writes the pivot summary with indented compound keys", () => {
    const groups = buildGroups({ groupColIndices: [1, 2], rows: ROWS });
    const csv = exportPivotToCsv({ groups });
    const lines = csv.trimEnd().split("\n");
    expect(lines[0]).toBe("Group Key,Count,Percentage,Aggregate");
    expect(lines).toContain('"eu",2,40.00%,2.00');
    expect(lines).toContain('"  alice",1,20.00%,1.00');
    const compound = exportPivotToCsv({ groups, useCompoundKeys: true });
    expect(compound.trimEnd().split("\n")).toContain('"us > alice",1,20.00%,1.00');
  });
});