import { describe, expect, it } from "vitest";
import {
  buildChartSeries,
  CHART_SAMPLE_ROWS,
  defaultAggregation,
  numericColumns,
  parseNumber,
  sampleChartRows,
} from "./chartData";

describe("chartData", () => {
  const columns = ["city", "sales", "qty"];
  const rows = [
    ["Paris", "10", "2"],
    ["Paris", "5", "1"],
    ["Berlin", "7", "3"],
  ];

  it("detects numeric columns", () => {
    expect(numericColumns(columns, rows)).toEqual([1, 2]);
    expect(parseNumber(" 3.5 ")).toBe(3.5);
    expect(parseNumber("x")).toBeNull();
  });

  it("defaults aggregation to sum when labels repeat", () => {
    expect(
      defaultAggregation({ rows, labelColumn: 0, valueColumn: 1 }),
    ).toBe("sum");
    expect(
      defaultAggregation({ rows, labelColumn: null, valueColumn: 1 }),
    ).toBe("none");
  });

  it("builds bar series with topN Other bucket", () => {
    const series = buildChartSeries({
      rows,
      labelColumn: 0,
      valueColumn: 1,
      type: "bar",
      aggregation: "sum",
      topN: 1,
    });
    expect(series.points).toHaveLength(2);
    expect(series.points[0]?.label).toBe("Paris");
    expect(series.points[0]?.value).toBe(15);
    expect(series.points[1]?.label).toBe("Other");
    expect(series.points[1]?.value).toBe(7);
  });

  it("caps line series", () => {
    const many = Array.from({ length: 60 }, (_, i) => [
      String(i),
      String(i),
    ]);
    const series = buildChartSeries({
      rows: many,
      labelColumn: 0,
      valueColumn: 1,
      type: "line",
    });
    expect(series.points).toHaveLength(50);
    expect(series.droppedRows).toBe(10);
  });
});

describe("sampleChartRows (#2285 G3)", () => {
  it("passes short matrices through by reference", () => {
    const rows = [
      [1],
      [2],
      [3],
    ];
    expect(sampleChartRows(rows)).toBe(rows);
  });

  it("caps a long matrix with head and tail coverage", () => {
    const rows = Array.from({ length: 50_000 }, (_, i) => [i]);
    const sampled = sampleChartRows(rows);
    expect(sampled.length).toBe(CHART_SAMPLE_ROWS);
    expect(sampled[0]).toBe(rows[0]);
    expect(sampled[CHART_SAMPLE_ROWS - 1]).toBe(rows[49_999]);
  });

  it("spaces the sample evenly (monotonic, bounded stride)", () => {
    const rows = Array.from({ length: 10_003 }, (_, i) => [i]);
    const sampled = sampleChartRows(rows);
    const maxStride = Math.ceil(10_003 / CHART_SAMPLE_ROWS) + 1;
    for (let i = 1; i < sampled.length; i++) {
      const step = (sampled[i]![0] as number) - (sampled[i - 1]![0] as number);
      expect(step).toBeGreaterThanOrEqual(0);
      expect(step).toBeLessThanOrEqual(maxStride);
    }
  });
});
