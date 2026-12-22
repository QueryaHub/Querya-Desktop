<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from "vue";
import * as echarts from "echarts/core";
import { BarChart, LineChart, PieChart } from "echarts/charts";
import {
  GridComponent,
  LegendComponent,
  TitleComponent,
  TooltipComponent,
} from "echarts/components";
import { CanvasRenderer, SVGRenderer } from "echarts/renderers";
import {
  buildChartSeries,
  DEFAULT_TOP_N,
  defaultAggregation,
  defaultLabelColumn,
  numericColumns,
  PIE_TOP_N,
  TOP_N_CHOICES,
  type ChartAggregation,
  type QuickChartType,
  CHART_SAMPLE_ROWS,
  rowsToChartStrings,
  sampleChartRows,
} from "../charts/chartData";
import { toEchartsOption } from "../charts/toEchartsOption";
import QueryaButton from "./QueryaButton.vue";
import { subscribeThemeChanges } from "./glide/queryaGlideTheme";
import { useQueryaMotion } from "../motion";

echarts.use([
  BarChart,
  LineChart,
  PieChart,
  GridComponent,
  LegendComponent,
  TitleComponent,
  TooltipComponent,
  CanvasRenderer,
  // getDataURL({ type: "svg" }) re-renders through this renderer (#2069).
  SVGRenderer,
]);

const props = defineProps<{
  columns: string[];
  rows: unknown[][];
  /**
   * Query-result revision (#2050): rows is the durable in-place buffer, so
   * a deep watch re-scanned 5000×N per tab open — the store's revision
   * counter is the invalidation signal instead.
   */
  revision?: number;
}>();

const host = ref<HTMLDivElement | null>(null);
let chart: echarts.ECharts | null = null;
let ro: ResizeObserver | null = null;

const chartType = ref<QuickChartType>("bar");
const labelCol = ref<number | null>(null);
const valueCol = ref<number | null>(null);
const aggregation = ref<ChartAggregation>("none");
const topN = ref<number | null>(DEFAULT_TOP_N);

const stringRows = computed(() => {
  // #2285 G3+G4: sample before stringify (one bounded pass, not four
  // full ones) and read the revision counter — rows mutate in place
  // behind it, so an identity-only dep froze the chart at the first
  // snapshot while streaming (#2050).
  void props.revision;
  return rowsToChartStrings(sampleChartRows(props.rows));
});
const numeric = computed(() =>
  numericColumns(props.columns, stringRows.value),
);

/* C65/C102: the theme read needs a reactive dependency — the glide grid
   already watches data-theme; the chart borrows the same subscription so
   a theme switch repaints instead of leaving stale colors. */
const themeTick = ref(0);
let unsubTheme: (() => void) | null = null;
onMounted(() => {
  unsubTheme = subscribeThemeChanges(() => themeTick.value++);
});
onBeforeUnmount(() => unsubTheme?.());

const dark = computed(() => {
  void themeTick.value;
  /* The applied theme wins; matchMedia only fills the unset case (the
     classList arm was dead — nothing writes a .dark class) (#2247 review). */
  const t = document.documentElement.dataset.theme;
  return t ? t === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
});

const motion = useQueryaMotion();

/**
 * Chart entry animation follows the motion level (#2146): echarts
 * defaults to ~1000ms regardless. `reduced` halves it (the app-wide
 * rule), `off` disables the animation entirely.
 */
const animationMs = computed(() =>
  motion.level.value === "off"
    ? 0
    : motion.level.value === "reduced"
      ? 500
      : 1000,
);

/**
 * Screen-reader summary of the canvas (#2146) — echarts paints pixels,
 * so the chart needs a spoken stand-in: kind, point count, max value.
 */
// #2285 review: the sample changes reported totals (sum/avg over the
// sampled rows) — surface it instead of silently shrinking them.
const sampledBadge = computed(() => props.rows.length > CHART_SAMPLE_ROWS);

const chartSummary = computed(() => {
  const pts = series.value.points;
  const sampled = sampledBadge.value
    ? ` — sampled ${CHART_SAMPLE_ROWS} of ${props.rows.length} rows`
    : "";
  if (pts.length === 0) return `${chartType.value} chart — no data${sampled}`;
  // #2293 G13: a spread of 50k args (topN=all) blew the argument stack —
  // a plain fold over the points.
  let max = Number.NEGATIVE_INFINITY;
  for (const p of pts) if (p.value > max) max = p.value;
  return `${chartType.value} chart, ${pts.length} points, max ${max}${sampled}`;
});

function recomputeDefaults() {
  const nums = numeric.value;
  if (nums.length === 0) {
    valueCol.value = null;
    labelCol.value = null;
    return;
  }
  if (valueCol.value == null || !nums.includes(valueCol.value)) {
    valueCol.value = nums[nums.length - 1]!;
  }
  if (labelCol.value != null && labelCol.value >= props.columns.length) {
    labelCol.value = null;
  }
  if (labelCol.value == null) {
    labelCol.value = defaultLabelColumn(
      props.columns,
      valueCol.value!,
      nums,
    );
  }
  aggregation.value = defaultAggregation({
    rows: stringRows.value,
    labelColumn: labelCol.value,
    valueColumn: valueCol.value!,
  });
  topN.value = chartType.value === "pie" ? PIE_TOP_N : DEFAULT_TOP_N;
}

/** Lines never aggregate; the others use the chosen aggregation (#2781). */
const seriesAggregation = computed<ChartAggregation>(
  () => (chartType.value === "line" ? "none" : aggregation.value),
);

const series = computed(() => {
  if (valueCol.value == null) {
    return { points: [], droppedRows: 0 };
  }
  return buildChartSeries({
    rows: stringRows.value,
    labelColumn: labelCol.value,
    valueColumn: valueCol.value,
    type: chartType.value,
    aggregation: seriesAggregation.value,
    topN: chartType.value === "line" ? null : topN.value,
  });
});

const title = computed(() => {
  if (valueCol.value == null) return "";
  const y = props.columns[valueCol.value] ?? "Y";
  const x =
    labelCol.value == null
      ? "(row #)"
      : (props.columns[labelCol.value] ?? "X");
  const base = `${y} by ${x}`;
  const agg = seriesAggregation.value;
  return agg === "none" ? base : `${base} (${agg})`;
});

/**
 * PNG / SVG export via echarts `getDataURL` (#2069) — the Flutter client
 * exports through ChartSvg + svgToPng (quick_chart_view.dart:202-258); the
 * data URL makes the same pair cheap here. The PNG carries the editor
 * background so the saved file matches the panel it came from.
 */
function exportChart(kind: "png" | "svg") {
  if (!chart) return;
  const background =
    getComputedStyle(document.documentElement)
      .getPropertyValue("--q-editor-bg")
      .trim() || "#ffffff";
  const url = chart.getDataURL({ type: kind, pixelRatio: 2, backgroundColor: background });
  const a = document.createElement("a");
  a.href = url;
  a.download = `querya-chart.${kind}`;
  a.click();
}

// #2285 G5: notMerge rebuilds the whole ECharts option per revision
// batch. Data-only updates merge (series data by index); a type change
// (bar↔line↔pie) swaps the option shape, so only that takes notMerge.
let lastRenderType: QuickChartType | null = null;

function renderChart() {
  if (!host.value || valueCol.value == null) {
    chart?.clear();
    return;
  }
  if (!chart) chart = echarts.init(host.value, undefined, { renderer: "canvas" });
  const fresh = lastRenderType !== chartType.value;
  chart.setOption(
    toEchartsOption({
      type: chartType.value,
      series: series.value,
      title: title.value,
      dark: dark.value,
      animationMs: animationMs.value,
      aggregation: seriesAggregation.value,
    }),
    fresh,
  );
  lastRenderType = chartType.value;
}

// columns get a fresh identity per query; rows change in place behind the
// revision counter — watching the counter skips the deep 5000×N scan (#2050).
// #2285 G5: a revision bump repaints with the CURRENT selections; only a
// new result set (columns identity change) recomputes the defaults — the
// old path reset the user's topN/label picks on every streamed batch.
watch(
  () => [props.columns, props.revision] as const,
  (next, prev) => {
    // #2731 #12: a revision-only bump re-renders through watch #2 — the
    // `series` computed recomputes behind the revision counter. Rendering
    // here too rebuilt toEchartsOption up to 3× per streamed batch.
    if (prev != null && prev[0] === next[0]) return;
    recomputeDefaults();
    renderChart();
  },
);

/* #2787: onMounted's recomputeDefaults dirties this watch's deps, and its
   first trigger re-rendered the option bindHost had just drawn. Arm the
   skip so that one redundant setOption collapses; the watcher consumes it,
   and the nextTick reset clears a stale arm when the defaults pass changed
   nothing (no numeric columns → the watcher never fires). */
let defaultsRenderSkips = false;
watch([chartType, labelCol, valueCol, aggregation, topN, series], () => {
  if (defaultsRenderSkips) {
    defaultsRenderSkips = false;
    return;
  }
  renderChart();
});

// A motion-level change re-renders so the new animation duration applies.
watch(() => motion.level.value, () => renderChart());

/* C64: the host div can unmount (empty state) and remount — rebind the
   instance and the observer to whatever host exists now. */
function bindHost(el: HTMLElement | null) {
  ro?.disconnect();
  ro = null;
  chart?.dispose();
  chart = null;
  // A fresh ECharts instance needs the full option again (#2285 G5).
  lastRenderType = null;
  if (el) {
    chart = echarts.init(el);
    ro = new ResizeObserver(() => chart?.resize());
    ro.observe(el);
  }
  renderChart();
}
watch(host, (el) => bindHost(el));
watch(themeTick, () => renderChart());

onMounted(() => {
  recomputeDefaults();
  // #2731 #13: no bindHost here — watch(host) already fires when the
  // template ref is assigned, and the second call disposed + re-inited
  // the chart and its ResizeObserver on every mount.
  // #2787: the defaults pass above is what dirties watch #2's deps — skip
  // that one trigger instead of rebuilding the option bindHost just drew.
  defaultsRenderSkips = true;
  nextTick(() => {
    defaultsRenderSkips = false;
  });
});

onBeforeUnmount(() => {
  ro?.disconnect();
  ro = null;
  chart?.dispose();
  chart = null;
});
</script>

<template>
  <div class="quick-chart" data-testid="quick-chart">
    <div class="controls">
      <div class="types" role="tablist" aria-label="Chart type">
        <button
          v-for="t in (['bar', 'line', 'pie'] as const)"
          :key="t"
          type="button"
          class="tab"
          role="tab"
          :aria-selected="chartType === t"
          :class="{ active: chartType === t }"
          :data-testid="`chart-type-${t}`"
          @click="chartType = t"
        >
          {{ t[0]!.toUpperCase() + t.slice(1) }}
        </button>
      </div>

      <label>
        {{ chartType === "line" ? "Time" : "Category" }}
        <select
          class="q-select"
          data-testid="chart-label-col"
          :value="labelCol === null ? '' : String(labelCol)"
          @change="
            labelCol =
              ($event.target as HTMLSelectElement).value === ''
                ? null
                : Number(($event.target as HTMLSelectElement).value)
          "
        >
          <option value="">(row #)</option>
          <option
            v-for="(name, i) in columns"
            :key="i"
            :value="i"
          >
            {{ name }}
          </option>
        </select>
      </label>

      <label>
        Value
        <select
          class="q-select"
          data-testid="chart-value-col"
          :value="valueCol ?? ''"
          :disabled="!numeric.length"
          @change="valueCol = Number(($event.target as HTMLSelectElement).value)"
        >
          <option
            v-for="i in numeric"
            :key="i"
            :value="i"
          >
            {{ columns[i] }}
          </option>
        </select>
      </label>

      <label v-if="chartType !== 'line'">
        Aggregation
        <select
          class="q-select"
          data-testid="chart-aggregation"
          :value="aggregation"
          @change="
            aggregation = ($event.target as HTMLSelectElement)
              .value as ChartAggregation
          "
        >
          <option value="none">None</option>
          <option value="sum">Sum</option>
          <option value="count">Count</option>
          <option value="avg">Avg</option>
          <option value="min">Min</option>
          <option value="max">Max</option>
        </select>
      </label>

      <label v-if="chartType !== 'line'">
        Top N
        <select
          class="q-select"
          data-testid="chart-topn"
          :value="topN === null ? 'all' : String(topN)"
          @change="
            topN =
              ($event.target as HTMLSelectElement).value === 'all'
                ? null
                : Number(($event.target as HTMLSelectElement).value)
          "
        >
          <option
            v-for="n in TOP_N_CHOICES"
            :key="String(n)"
            :value="n === null ? 'all' : n"
          >
            {{ n === null ? "All" : n }}
          </option>
        </select>
      </label>

      <!-- PNG / SVG export (#2069) — the Flutter client's export pair.
           #2725: kit secondary — the flat-outline copy is gone. -->
      <div class="exports">
        <QueryaButton
          size="sm"
          data-testid="chart-export-png"
          @click="exportChart('png')"
        >
          PNG
        </QueryaButton>
        <QueryaButton
          size="sm"
          data-testid="chart-export-svg"
          @click="exportChart('svg')"
        >
          SVG
        </QueryaButton>
      </div>
    </div>

    <p v-if="!numeric.length" class="empty" data-testid="chart-empty">
      No numeric columns to chart.
    </p>
    <!-- role=img collapses the canvas subtree into one labelled node for
         screen readers — the summary says what the pixels show (#2146). -->
    <div
      v-else
      ref="host"
      class="canvas"
      data-testid="chart-canvas"
      role="img"
      :aria-label="chartSummary"
    />
    <p v-if="sampledBadge" class="hint" data-testid="chart-sampled">
      Sampled {{ CHART_SAMPLE_ROWS }} of {{ rows.length }} rows —
      aggregated values reflect the sample
    </p>
    <p v-if="series.droppedRows" class="hint">
      Showing first {{ series.points.length }} points ·
      {{ series.droppedRows }} omitted
    </p>
  </div>
</template>

<style scoped>
.quick-chart {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: var(--q-space-2);
  padding: var(--q-space-2) 10px;
  background: var(--q-editor-bg);
  color: var(--q-foreground);
}

.controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}

.types {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border-radius: var(--q-radius-control);
  background: color-mix(in srgb, var(--q-foreground) 6%, transparent);
}

.tab {
  font: inherit;
  font-size: 12px;
  border: none;
  border-radius: var(--q-radius-sm);
  padding: var(--q-space-1) 10px;
  cursor: pointer;
  background: transparent;
  color: var(--q-foreground);
}

.tab.active {
  background: color-mix(in srgb, var(--q-accent) 28%, transparent);
  font-weight: 600;
}

.exports {
  display: inline-flex;
  gap: var(--q-space-1);
  margin-inline-start: auto;
}

label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: color-mix(in srgb, var(--q-foreground) 75%, transparent);
}

/* Material (glass card + chevron) rides .q-select (#2660); the chevron-clearance
     end pad is the kit default (#2663 B5) — only the START pad is per-surface. */
select {
  font: inherit;
  font-size: 12px;
  max-width: 160px;
  padding-block: 3px;
  padding-inline-start: 6px;
  color: var(--q-foreground);
}

.canvas {
  flex: 1;
  min-height: 180px;
}

.empty,
.hint {
  margin: 0;
  font-size: 12px;
  color: color-mix(in srgb, var(--q-foreground) 65%, transparent);
}

.empty {
  padding: var(--q-space-6) var(--q-space-2);
  text-align: center;
}
</style>
