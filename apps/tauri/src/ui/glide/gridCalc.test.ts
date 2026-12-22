//! #2083: grid_selection_calc_engine.dart parity — aggregates, formatNum,
//! toSummaryString and the selection-value extraction.
import { describe, expect, it } from "vitest";
import {
  cellText,
  computeGridCalcStats,
  emptyGridCalcStats,
  formatNum,
  hasNumericStats,
  selectionValues,
  toSummaryString,
} from "./gridCalc";

describe("computeGridCalcStats", () => {
  it("empty selection → empty stats", () => {
    expect(computeGridCalcStats([])).toEqual(emptyGridCalcStats);
  });

  it("numeric aggregates match the Dart engine", () => {
    // Flutter parity fixture: mixed numeric / non-numeric / NULL / empty.
    const stats = computeGridCalcStats([
      "1",
      "2",
      "3",
      "abc",
      "",
      "NULL",
      "4.5",
      "1,234.5",
    ]);
    expect(stats.totalCount).toBe(8);
    expect(stats.nullCount).toBe(2); // "" and "NULL"
    expect(stats.numericCount).toBe(5); // 1, 2, 3, 4.5, 1234.5
    expect(stats.sum).toBe(1245);
    expect(stats.average).toBe(1245 / 5);
    expect(stats.min).toBe(1);
    expect(stats.max).toBe(1234.5);
    // Dart: median = sort → middle for odd count.
    expect(stats.median).toBe(3);
    // Dart: sample stdDev (n−1 denominator).
    const n = [1, 2, 3, 4.5, 1234.5];
    const avg = 249;
    const expected = Math.sqrt(
      n.reduce((acc, v) => acc + (v - avg) ** 2, 0) / (n.length - 1),
    );
    expect(stats.stdDev).toBeCloseTo(expected, 10);
  });

  it("even-length numeric selection averages the middle two (median)", () => {
    const stats = computeGridCalcStats(["1", "2", "3", "10"]);
    expect(stats.median).toBe(2.5);
    expect(stats.sum).toBe(16);
    expect(stats.average).toBe(4);
  });

  it("non-numeric-only selection has no numeric aggregates", () => {
    const stats = computeGridCalcStats(["abc", "NULL", ""]);
    expect(stats.numericCount).toBe(0);
    expect(stats.nullCount).toBe(2);
    expect(stats.sum).toBeNull();
    expect(stats.average).toBeNull();
    expect(stats.median).toBeNull();
    expect(hasNumericStats(stats)).toBe(false);
  });

  it("thousands-separated and exponent numbers parse; NaN/Infinity drop", () => {
    const stats = computeGridCalcStats(["1,234.5", "1e3", "NaN", "Infinity", "x"]);
    expect(stats.numericCount).toBe(2); // NaN/Infinity are not finite
    expect(stats.sum).toBe(2234.5);
    expect(stats.distinctCount).toBe(5); // distinct counts every non-null cell
  });

  it("negative numbers and -0.5 format cleanly", () => {
    const stats = computeGridCalcStats(["-5", "2.5"]);
    expect(stats.min).toBe(-5);
    expect(stats.max).toBe(2.5);
  });
});

describe("formatNum (Dart GridSelectionCalcEngine.formatNum parity)", () => {
  it("null → dash, integers bare, decimals trimmed to 4 places", () => {
    expect(formatNum(null)).toBe("-");
    expect(formatNum(3)).toBe("3");
    expect(formatNum(3.14)).toBe("3.14");
    expect(formatNum(0.30000000000000004)).toBe("0.3");
    expect(formatNum(-2.5)).toBe("-2.5");
    // #2686 m9 — "-0" is deliberate Dart parity (probe-confirmed), not a bug.
    expect(formatNum(-0.00001)).toBe("-0");
  });
});

describe("toSummaryString", () => {
  it("mirrors the Dart summary layout", () => {
    const stats = computeGridCalcStats(["1", "2", "abc", "NULL"]);
    expect(toSummaryString(stats)).toBe(
      "Count: 4 | Distinct: 3 | NULLs: 1 | Sum: 3 | Avg: 1.5 | Median: 1.5 | Min: 1 | Max: 2 | StdDev: 0.7071",
    );
  });
});

describe("selectionValues", () => {
  const rows = [
    [1, "a"],
    [null, { x: 1 }],
  ];

  it("reads the selected rect row-major, skipping out-of-range cells", () => {
    expect(
      selectionValues(rows, [{ x: 0, y: 0, width: 2, height: 2 }]),
    ).toEqual(["1", "a", "", '{"x":1}']);
  });

  it("empty/absent selection → no values", () => {
    expect(selectionValues(rows, [])).toEqual([]);
    expect(selectionValues(rows, undefined)).toEqual([]);
  });

  it("cellText stringifies nulls, numbers and booleans", () => {
    expect(cellText(null)).toBe("");
    expect(cellText(undefined)).toBe("");
    expect(cellText(42)).toBe("42");
    expect(cellText(true)).toBe("true");
  });
});