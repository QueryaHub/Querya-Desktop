<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { storeToRefs } from "pinia";
import type { Theme } from "@glideapps/glide-data-grid";
import { useQueryResultStore } from "../stores/queryResult";
import { useGridStagingStore } from "../stores/gridStaging";
import { useGridFilterStore } from "../stores/gridFilter";
import { ResultDataEditor } from "./glide/ResultDataEditor";
import {
  buildQueryaGlideTheme,
  buildQueryaGridPalette,
  subscribeThemeChanges,
  type GridPalette,
} from "./glide/queryaGlideTheme";
import { sortRowsWithIndices, type GridSortOrder } from "./glide/gridSorting";
import { plural, str } from "../lib/strings";
import GridStagingToolbar from "./GridStagingToolbar.vue";
import QueryaContextMenu, { type CtxItem } from "./QueryaContextMenu.vue";
import { useGridExport } from "./gridExport";
import type { ResultExportFormat } from "../commands/exportFormat";
import GridFilterBar from "./GridFilterBar.vue";
import GridCalcBar from "./GridCalcBar.vue";
import CellInspectorDialog from "./CellInspectorDialog.vue";
import {
  computeGridCalcStats,
  emptyGridCalcStats,
  selectionValues,
  type GridCalcStats,
  type SelectionRect,
} from "./glide/gridCalc";
import "@glideapps/glide-data-grid/dist/index.css";

const query = useQueryResultStore();
const staging = useGridStagingStore();
const filter = useGridFilterStore();
const { columns, revision, rowCount, running } = storeToRefs(query);
const { revision: stagingRevision, isDirty, changeCount } =
  storeToRefs(staging);
const { filteredRows } = storeToRefs(filter);

const host = ref<HTMLDivElement | null>(null);
const size = ref({ width: 640, height: 320 });
let root: Root | null = null;
let ro: ResizeObserver | null = null;
let unsubTheme: (() => void) | null = null;
let glideTheme: Partial<Theme> = buildQueryaGlideTheme();
let glidePalette: GridPalette = buildQueryaGridPalette();

const showToolbar = computed(
  () => columns.value.length > 0 && !running.value,
);

/* #2084: the quick filter owns the display rows now — with no filter text
   they are the unfiltered display rows (the store's `displayRows`), so an
   empty filter is the identity. */
const displayRows = computed(() =>
  filter.isFiltered ? filteredRows.value : filter.displayRows,
);

/* C61: the display rows (staging included) gate editing — an empty
 * table with one staged Add Row opens its cell editor. */
const editable = computed(
  () => !running.value && columns.value.length > 0 && displayRows.value.length > 0,
);

// Header-click sort (Flutter `_toggleSort`): a new column sorts ascending,
// the same column flips to descending, a third click clears the sort.
const sortColumn = ref<number | null>(null);
const sortOrder = ref<GridSortOrder>("ascending");

function onSortHeaderClicked(col: number) {
  if (sortColumn.value === null || sortColumn.value !== col) {
    sortColumn.value = col;
    sortOrder.value = "ascending";
  } else if (sortOrder.value === "ascending") {
    sortOrder.value = "descending";
  } else {
    sortColumn.value = null;
  }
}

// A new result set resets the sort (Flutter didUpdateWidget on columns).
watch(columns, () => {
  sortColumn.value = null;
  sortOrder.value = "ascending";
  // #2086: the open inspector's cell coordinates go stale with the buffer.
  inspecting.value = null;
});

/* #2082: the grid's right-click export/copy menu — the copy-as + export
   flows share `useGridExport` with the palette commands (#2099), so the
   wire (clipboard, save dialog, status) lives in exactly one place. */
const gridExport = useGridExport();
const ctx = ref({ open: false, x: 0, y: 0 });

const ctxItems: CtxItem[] = [
  { id: "copy:tsv", label: "Copy as TSV" },
  { id: "copy:csv", label: "Copy as CSV" },
  { id: "copy:json", label: "Copy as JSON" },
  { id: "export:csv", label: "Export as CSV", divider: true },
  { id: "export:json", label: "Export as JSON" },
  { id: "export:markdown", label: "Export as Markdown" },
  { id: "export:sqlDump", label: "Export as SQL Dump" },
];

function onGridContextMenu(e: MouseEvent) {
  // An empty result has nothing to copy/export — no menu (the native
  // contextmenu default is still prevented to avoid the OS menu flash).
  if (columns.value.length === 0) return;
  ctx.value = { open: true, x: e.clientX, y: e.clientY };
}

function onCtxSelect(id: string) {
  const [kind, format] = id.split(":") as [
    "copy" | "export",
    ResultExportFormat,
  ];
  if (kind === "copy") void gridExport.copyAs(format);
  else void gridExport.saveAs(format);
}

/* #2084: a staged edit or a new result re-evaluates the active filter —
   the Flutter didUpdateWidget/_applyFilter refresh path.
   #2723: a stream bumps `revision` per batch, and the undebounced refresh
   re-evaluated the whole filter matrix per batch (O(n²/batch) overall).
   The debounce coalesces the burst, and while the query is RUNNING the
   refresh defers to the completion edge — one evaluation for the final
   result set instead of one per streamed batch. */
const FILTER_REFRESH_DEBOUNCE_MS = 150;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
watch(
  [columns, revision, stagingRevision, isDirty],
  () => {
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
    if (running.value) return; // the completion watch below fires it
    refreshTimer = setTimeout(() => filter.refresh(), FILTER_REFRESH_DEBOUNCE_MS);
  },
);
watch(running, (isRunning) => {
  if (isRunning) return;
  clearTimeout(refreshTimer);
  refreshTimer = undefined;
  filter.refresh();
});

const sortedView = computed(() => {
  const base = displayRows.value;
  const col = sortColumn.value;
  if (col === null || base.length === 0) {
    // #2283: unsorted — the display→model mapping is the identity;
    // rebuilding an index array per recompute was pure waste.
    return { rows: base, indices: null as number[] | null };
  }
  return sortRowsWithIndices(base, col, sortOrder.value);
});

/** Grid row → model (staging) row under the active sort AND filter:
 * grid row → sorted display row → (filter) matched row → buffer row. */
function modelRow(gridRow: number): number {
  const display =
    sortColumn.value === null
      ? gridRow
      : sortedView.value.indices?.[gridRow] ?? gridRow;
  const indices = filter.filteredIndices;
  return filter.isFiltered && indices ? indices[display] ?? display : display;
}

function onCellEdited(row: number, col: number, value: string | null) {
  // #2599: a null value is a cleared BooleanEmpty checkbox → NULL.
  if (value === null) staging.setCellNull(modelRow(row), col);
  else staging.setCell(modelRow(row), col, value);
}

function onCellClicked(row: number) {
  staging.selectedRowIndex = modelRow(row);
}

/* #2086: the cell inspector — Space / Enter / double click on a cell opens
   the formatted view (Flutter grid_view_builder's Space/Ctrl+I parity) with
   the grid row remembered; the raw value is read from the sorted display
   row, the title's row number from the model row (staging coordinates). */
const inspecting = ref<{ gridRow: number; col: number } | null>(null);

/* #2871: the grid host goes `inert` while the modal is open — that is what
   keeps Glide's a1y underlay (and Glide's own rAF re-focus of the selected
   cell) from pulling focus back through the scrim. Two side effects the trap
   alone cannot cover: `inert` BLURS the opener, and a cold double click
   focuses nothing yet, so the trap's return-focus target degrades to
   `<body>`. Remember the opener (and fall back to the grid canvas, Glide's
   own focus proxy) and hand the focus back on close. */
let inspectOpener: HTMLElement | null = null;

function onCellInspect(gridRow: number, col: number) {
  const active = document.activeElement;
  inspectOpener =
    active instanceof HTMLElement && active !== document.body ? active : null;
  inspecting.value = { gridRow, col };
}

// Any close path (Close button, Escape, scrim, a filter/sort remap) restores
// the focus. Post-flush on purpose: the host's `inert` only comes off in this
// very patch, and focusing an inert element is a no-op.
watch(inspecting, (next, prev) => {
  if (next !== null || prev === null) return;
  const opener = inspectOpener;
  inspectOpener = null;
  void nextTick(() => {
    const fallback = host.value?.querySelector<HTMLElement>("canvas");
    (opener ?? fallback)?.focus();
  });
});

const inspectCell = computed(() => {
  const ins = inspecting.value;
  if (ins === null) return null;
  const rows = sortedView.value.rows;
  // The row buffer shrank (filter/staging reset) — the coordinates dangle.
  if (ins.gridRow >= rows.length) return null;
  return {
    columnName: columns.value[ins.col] ?? "",
    rowIndex: modelRow(ins.gridRow),
    value: rows[ins.gridRow]?.[ins.col] ?? null,
  };
});

// A filter or sort remaps the grid rows under the open inspector — close
// it so its coordinates never point at a remapped cell.
// #2863: `filter.text` is a plain string on the store proxy — a watch
// source must be a ref/getter, so it went dead (and warned). Getter it is.
watch([() => filter.text, sortColumn, sortOrder], () => {
  inspecting.value = null;
});

/* #2083: the selection calc bar — aggregates recompute after a short
   pause (Flutter kSelectionStatsDebounce, 60ms), so a drag does not run
   the maths on every selection step. #2713 f3: the cellText EXTRACTION
   rides the same debounce — a full-grid drag no longer pays Σ over steps
   × selected cells (2.5M cellText); only the settled selection
   materialises the values. */
const calcStats = ref<GridCalcStats>(emptyGridCalcStats);
let statsTimer: ReturnType<typeof setTimeout> | undefined;
let pendingRects: readonly SelectionRect[] = [];

function onSelectionRectsChanged(rects: readonly SelectionRect[]) {
  pendingRects = rects;
  clearTimeout(statsTimer);
  if (rects.length === 0) {
    calcStats.value = emptyGridCalcStats;
    return;
  }
  statsTimer = setTimeout(() => {
    // The rects index the grid's display rows — read them at settle time
    // (a stream growth keeps the indices; a replacement skips the
    // out-of-range cells inside selectionValues).
    const values = selectionValues(sortedView.value.rows, pendingRects);
    calcStats.value =
      values.length === 0
        ? emptyGridCalcStats
        : computeGridCalcStats(values);
  }, 60);
}

onBeforeUnmount(() => {
  clearTimeout(statsTimer);
  clearTimeout(refreshTimer);
});

function render() {
  if (!root || !host.value) return;
  root.render(
    createElement(ResultDataEditor, {
      columns: columns.value,
      rows: sortedView.value.rows,
      width: Math.max(100, size.value.width),
      height: Math.max(100, size.value.height),
      theme: glideTheme,
      palette: glidePalette,
      editable: editable.value,
      sortColumn: sortColumn.value,
      sortOrder: sortColumn.value === null ? null : sortOrder.value,
      onSortHeaderClicked,
      cellStatus: (r, c) => staging.cellStatus(modelRow(r), c),
      rowStatus: (r) => staging.rowStatus(modelRow(r)),
      onCellEdited,
      onRowActivated: onCellClicked,
      onCellInspect,
      onSelectionRectsChanged,
    }),
  );
}

// #2284 S7+G9: one render per frame. A 5k stream bumps the row store per
// batch (256 rows → ~20 bumps → ~20 synchronous React renders per query),
// and the ResizeObserver ticks per resize frame. Every trigger coalesces
// into a single rAF — the render reads the refs at frame time, so the
// queued render always paints the latest state (same pattern as
// slidingPill, minus the cancel: first-in-frame wins, later triggers
// piggyback).
let renderRaf = 0;
function scheduleRender() {
  if (renderRaf !== 0) return;
  renderRaf = requestAnimationFrame(() => {
    renderRaf = 0;
    render();
  });
}

function refreshTheme() {
  glideTheme = buildQueryaGlideTheme();
  glidePalette = buildQueryaGridPalette();
  scheduleRender();
}

/* #2084: Ctrl/Cmd+F toggles the quick filter bar (Flutter results_tab's
   SingleActivator parity). Only while the grid is on screen — the
   ConnectionsPanel's Ctrl+F owner runs its own listener.
   defaultPrevented + text-target gates mirror ConnectionsPanel
   (#2063 review): on TableObjectView one Ctrl+F must not fire both the grid
   and the sidebar filter, and a focused text input keeps its own find. */
function onKeydown(e: KeyboardEvent) {
  if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "f") return;
  if (!showToolbar.value) return;
  if (e.defaultPrevented) return;
  const target = e.target as HTMLElement | null;
  if (
    target &&
    (target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.isContentEditable)
  ) {
    return;
  }
  e.preventDefault();
  filter.toggleBar();
}

onMounted(() => {
  window.addEventListener("keydown", onKeydown);
  if (!host.value) return;
  root = createRoot(host.value);
  ro = new ResizeObserver((entries) => {
    const cr = entries[0]?.contentRect;
    if (!cr) return;
    size.value = {
      width: Math.floor(cr.width),
      height: Math.floor(cr.height),
    };
    scheduleRender();
  });
  ro.observe(host.value);
  unsubTheme = subscribeThemeChanges(refreshTheme);
  refreshTheme();
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeydown);
});

watch(
  [
    columns,
    revision,
    rowCount,
    stagingRevision,
    isDirty,
    changeCount,
    running,
    sortColumn,
    sortOrder,
    filteredRows,
    // #2863: getter — a bare `filter.text` string is an invalid watch source.
    () => filter.text,
  ],
  () => scheduleRender(),
);

onBeforeUnmount(() => {
  if (renderRaf !== 0) {
    cancelAnimationFrame(renderRaf);
    renderRaf = 0;
  }
  unsubTheme?.();
  unsubTheme = null;
  ro?.disconnect();
  ro = null;
  root?.unmount();
  root = null;
});
</script>

<template>
  <div class="result-grid-wrap" data-testid="result-grid-wrap">
    <GridStagingToolbar v-if="showToolbar" />
    <!-- #2084: the quick filter bar (Flutter DataGridFilterBar parity) —
         Ctrl/Cmd+F or the palette's Toggle Quick Filter shows it. -->
    <GridFilterBar
      v-if="showToolbar && filter.showBar"
      :model-value="filter.text"
      :total-row-count="filter.totalRowCount"
      :filtered-row-count="filteredRows.length"
      @update:model-value="filter.setText"
      @close="filter.closeBar"
    />
    <div
      ref="host"
      class="result-grid"
      data-testid="result-grid"
      :data-staging-dirty="isDirty ? 'true' : 'false'"
      :inert="inspecting !== null || undefined"
      :aria-label="
        isDirty
          ? `Query results, ${changeCount} staged ${plural(str.change, changeCount)}`
          : 'Query results'
      "
      @contextmenu.prevent="onGridContextMenu"
    />
    <!-- #2083: selection footer (Flutter DataGridCalcBar parity) —
         Sum/Avg/Median/Min/Max/StdDev/Count over the selected cells. -->
    <GridCalcBar v-if="showToolbar" :stats="calcStats" />
    <QueryaContextMenu
      :open="ctx.open"
      :x="ctx.x"
      :y="ctx.y"
      :items="ctxItems"
      @close="ctx.open = false"
      @select="onCtxSelect"
    />
    <!-- #2086: the per-cell inspector (Flutter grid_cell_popover_inspector
         parity) — opens on cell activation, closes on Close/Escape/scrim. -->
    <CellInspectorDialog
      :open="inspecting !== null"
      :column-name="inspectCell?.columnName ?? ''"
      :row-index="inspectCell?.rowIndex ?? null"
      :value="inspectCell?.value ?? null"
      @close="inspecting = null"
    />
  </div>
</template>

<style scoped>
.result-grid-wrap {
  width: 100%;
  height: 100%;
  min-height: 120px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.result-grid {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  /* The grid canvas is --q-canvas, not the editor surface (#2064). */
  background: var(--q-canvas);
  color: var(--q-foreground);
}
</style>
