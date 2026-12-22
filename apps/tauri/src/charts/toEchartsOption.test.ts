import { describe, expect, it } from "vitest";
import { toEchartsOption } from "./toEchartsOption";
import type { ChartSeries } from "./chartData";

const series: ChartSeries = {
  points: [
    { label: "a", value: 1 },
    { label: "b", value: 2 },
    { label: "c", value: 3 },
  ],
  droppedRows: 0,
};

const opts = { series, title: "y by x", dark: true, animationMs: 0 };

describe("toEchartsOption chart palette (#2069)", () => {
  it("cycles the chart tokens across bar columns", () => {
    const opt = toEchartsOption({ ...opts, type: "bar" });
    const data = (opt.series as { data: unknown[] }[])[0]!.data as {
      itemStyle: { color: string };
    }[];
    expect(data.map((d) => d.itemStyle.color)).toEqual([
      "#2662d9",
      "#2eb88a",
      "#e88c30",
    ]);
  });

  it("cycles the chart tokens across pie slices", () => {
    const opt = toEchartsOption({ ...opts, type: "pie" });
    const data = (
      opt.series as { data: { itemStyle: { color: string } }[] }[]
    )[0]!.data;
    expect(data.map((d) => d.itemStyle.color)).toEqual([
      "#2662d9",
      "#2eb88a",
      "#e88c30",
    ]);
  });

  it("gives a line one palette colour, no smoothing, no area fill", () => {
    const opt = toEchartsOption({ ...opts, type: "line" });
    const s = (opt.series as Record<string, unknown>[])[0]!;
    expect((s.itemStyle as { color: string }).color).toBe("#2662d9");
    expect(s.smooth).toBeUndefined();
    expect(s.areaStyle).toBeUndefined();
  });

  it("paints 10px axes and borderSubtle split lines at full opacity", () => {
    const opt = toEchartsOption({ ...opts, type: "bar" });
    const x = opt.xAxis as { axisLabel: { fontSize: number } };
    const y = opt.yAxis as {
      axisLabel: { fontSize: number };
      splitLine: { lineStyle: { color: string; opacity: number } };
    };
    expect(x.axisLabel.fontSize).toBe(10);
    expect(y.axisLabel.fontSize).toBe(10);
    expect(y.splitLine.lineStyle).toEqual({ color: "#27272a", opacity: 1 });
  });
});

describe("toEchartsOption whole ticks on integer data (#2781)", () => {
  const yOf = (opt: { yAxis?: unknown }) =>
    opt.yAxis as { minInterval?: number };

  it("sets minInterval 1 for an integer dataset with no aggregation", () => {
    const opt = toEchartsOption({ ...opts, type: "bar" });
    expect(yOf(opt).minInterval).toBe(1);
  });

  it("sets minInterval 1 for an integer count dataset", () => {
    const opt = toEchartsOption({
      ...opts,
      type: "bar",
      aggregation: "count",
    });
    expect(yOf(opt).minInterval).toBe(1);
  });

  it("keeps the divided axis for fractional aggregates", () => {
    const opt = toEchartsOption({
      ...opts,
      type: "bar",
      aggregation: "avg",
    });
    expect(yOf(opt).minInterval).toBeUndefined();
  });

  it("keeps the divided axis when values are fractional", () => {
    const fractional: ChartSeries = {
      points: [{ label: "a", value: 0.6 }],
      droppedRows: 0,
    };
    const opt = toEchartsOption({ ...opts, type: "bar", series: fractional });
    expect(yOf(opt).minInterval).toBeUndefined();
  });
});