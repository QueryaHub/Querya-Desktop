import type { EChartsOption } from "echarts";
import type {
  ChartAggregation,
  ChartSeries,
  QuickChartType,
} from "./chartData";

/** Fallbacks mirroring --q-chart-1..5 (tokens.css / querya_theme.dart) for
 * environments without the stylesheet (tests, SSR). */
const CHART_FALLBACK = ["#2662d9", "#2eb88a", "#e88c30", "#af57db", "#e23670"];

/** The semantic chart palette, read from the live CSS tokens so a theme
 * override wins; the hexes are identical in both themes (#2069). */
// #2287 G7: the ERD renders one chartPalette() read per NODE setup (and
// toEchartsOption per render) — memoize per applied theme. The key covers
// both the explicit data-theme and the system preference; a theme switch
// (data-theme flip or media change) misses and re-reads once.
let paletteCache: { key: string; palette: string[] } | null = null;

export function chartPalette(): string[] {
  if (typeof getComputedStyle === "undefined") return CHART_FALLBACK;
  const key = `${document.documentElement.dataset.theme ?? ""}|${
    window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light"
  }`;
  if (paletteCache && paletteCache.key === key) return paletteCache.palette;
  const styles = getComputedStyle(document.documentElement);
  const read = (name: string, i: number) =>
    styles.getPropertyValue(name).trim() || CHART_FALLBACK[i]!;
  const palette = [1, 2, 3, 4, 5].map((n) => read(`--q-chart-${n}`, n - 1));
  paletteCache = { key, palette };
  return palette;
}

export function toEchartsOption(opts: {
  type: QuickChartType;
  series: ChartSeries;
  title: string;
  dark: boolean;
  /** The chart's aggregation; whole ticks apply to none/count (#2781). */
  aggregation?: ChartAggregation;
  /**
   * Entry-animation duration in ms; 0 disables it. The caller derives this
   * from the motion level — echarts otherwise animates ~1000ms no matter
   * what the user picked (#2146).
   */
  animationMs: number;
}): EChartsOption {
  const { type, series, title, dark, animationMs, aggregation } = opts;
  const text = dark ? "#e2e8f0" : "#1e293b";
  const muted = dark ? "#94a3b8" : "#64748b";
  /* Split lines paint borderSubtle at full opacity (ChartSvg grid lines:
     stroke = wb.borderSubtle, width 1 — chart_svg.dart:127-129). */
  const grid = dark ? "#27272a" : "#e4e4e7";
  const palette = chartPalette();
  const labels = series.points.map((p) => p.label);
  const values = series.points.map((p) => p.value);
  /* Integer count data gets whole tick steps so a Y axis never reads
     "0.6 rows" (chart_svg.dart parity: integerData → step 1/2/5 × 10^k;
     minInterval 1 lets ECharts pick the same nice steps, floored at 1).
     Fractional aggregates (AVG) keep the divided axis (#2781). */
  const integerDataset =
    values.length > 0 &&
    values.every((v) => Number.isInteger(v)) &&
    (aggregation == null || aggregation === "none" || aggregation === "count");

  const base: EChartsOption = {
    backgroundColor: "transparent",
    textStyle: { color: text },
    animation: animationMs > 0,
    animationDuration: animationMs,
    title: {
      text: title,
      left: "center",
      top: 8,
      /* quick_chart_view.dart:438-441 — 13px w600 in mutedForeground. */
      textStyle: { color: muted, fontSize: 13, fontWeight: 600 },
    },
    tooltip: { trigger: type === "pie" ? "item" : "axis" },
    grid: {
      left: 48,
      right: 24,
      top: 48,
      bottom: type === "pie" ? 24 : 40,
    },
  };

  if (type === "pie") {
    return {
      ...base,
      legend: {
        type: "scroll",
        orient: "vertical",
        right: 8,
        top: 48,
        textStyle: { color: muted },
      },
      series: [
        {
          type: "pie",
          radius: ["35%", "65%"],
          center: ["40%", "55%"],
          /* Slices cycle the palette (chart_svg.dart:281). */
          data: series.points.map((p, i) => ({
            name: p.label,
            value: p.value,
            itemStyle: { color: palette[i % palette.length] },
          })),
          label: { color: muted },
        },
      ],
    };
  }

  return {
    ...base,
    xAxis: {
      type: "category",
      data: labels,
      /* Axis labels are 10px muted in Flutter (quick_chart_view.dart:609). */
      axisLabel: { color: muted, fontSize: 10, hideOverlap: true },
      axisLine: { lineStyle: { color: grid } },
    },
    yAxis: {
      type: "value",
      ...(integerDataset ? { minInterval: 1 } : {}),
      axisLabel: { color: muted, fontSize: 10 },
      splitLine: { lineStyle: { color: grid, opacity: 1 } },
    },
    series: [
      {
        type,
        data:
          type === "bar"
            ? /* Bars cycle the palette per point (chart_svg.dart:259). */
              values.map((v, i) => ({
                value: v,
                itemStyle: { color: palette[i % palette.length] },
              }))
            : values,
        /* Flutter's chart_svg draws straight polylines with no area fill —
           the Tauri-only smooth/area tint is dropped for parity (#2069);
           a line keeps the first palette colour. */
        itemStyle: { color: palette[0] },
      },
    ],
  };
}