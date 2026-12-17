<script setup lang="ts">
/**
 * Groupings / Pivot view (#2085) — Flutter `data_grid_groupings_view.dart`
 * parity: group rows by column(s) with expand/collapse, COUNT + optional
 * SUM/AVG/MIN/MAX aggregate chips, group sorting and the pivot-CSV copy.
 * The tree walk mirrors the Dart engine's nested groups; a collapsed
 * group hides its sub-groups (multi-level) or raw rows (leaf).
 */
import { computed, reactive, ref, watch } from "vue";
import QueryaIcon from "./icons/QueryaIcon.vue";
import { SUBTABLE_VIEWPORT, windowRows, type RowWindow } from "./gridWindow";
import { useShellStatusStore } from "../stores/shellStatus";
import {
  GROUPING_AGG_LABELS,
  GROUPING_AGG_TYPES,
  buildGroups,
  exportPivotToCsv,
  type GroupedCategory,
  type GroupingAggType,
  type GroupSortBy,
} from "./gridGroupings";

const props = defineProps<{
  columns: string[];
  rows: string[][];
}>();

/* Flutter `_selectedColIndices` / `_aggType` / `_aggTargetColIndex` /
   `_sortBy` / `_sortAscending` / `_expandedKeys` — view-local state. */
const groupCols = ref<number[]>([0]);
const aggType = ref<GroupingAggType>("count");
const aggTargetCol = ref<number | null>(null);
const sortBy = ref<GroupSortBy>("count");
const sortAscending = ref(false);
const expandedKeys = ref<Set<string>>(new Set());

/* #2630 — per-subtable scroll state for the row window. The subgrid is
 * its own scroll container (max-height 220), so each expanded group
 * windows independently; the entry dies with the collapse (the remount
 * starts at scrollTop 0) and with a new result set. */
const subViewports = reactive(new Map<string, { top: number; height: number }>());

function onSubScroll(path: string, e: Event) {
  const el = e.currentTarget as HTMLElement;
  subViewports.set(path, { top: el.scrollTop, height: el.clientHeight });
}

/* Flutter `didUpdateWidget`: clamp stale levels, keep at least one, drop
   a stale agg target and the expand state on a new result set. */
watch(
  () => props.columns,
  (cols) => {
    groupCols.value = groupCols.value.filter((i) => i < cols.length);
    if (groupCols.value.length === 0 && cols.length > 0) groupCols.value = [0];
    if (aggTargetCol.value !== null && aggTargetCol.value >= cols.length)
      aggTargetCol.value = null;
    expandedKeys.value = new Set();
    subViewports.clear();
  },
  { immediate: true },
);

const groups = computed(() =>
  buildGroups({
    groupColIndices: groupCols.value,
    rows: props.rows,
    aggConfig: { aggType: aggType.value, targetColIndex: aggTargetCol.value },
    sortBy: sortBy.value,
    sortAscending: sortAscending.value,
  }),
);

type GroupRow = {
  kind: "group";
  path: string;
  cat: GroupedCategory;
  expanded: boolean;
};
type SubtableRow = { kind: "subtable"; path: string; rows: string[][] };

/** Flatten the group tree into render rows — expanded parents contribute
 * their sub-groups, expanded leaves their raw-rows subtable. The expand
 * key is the JSON of the segment array: a joined string would let a key
 * containing "/" collide with a nested path ("x/y" ≡ "x" > "y"). */
const renderRows = computed<(GroupRow | SubtableRow)[]>(() => {
  const out: (GroupRow | SubtableRow)[] = [];
  const walk = (cats: GroupedCategory[], parentSegs: string[]) => {
    for (const cat of cats) {
      const segs = [...parentSegs, cat.groupKey];
      const path = JSON.stringify(segs);
      const expanded = expandedKeys.value.has(path);
      out.push({ kind: "group", path, cat, expanded });
      if (!expanded) continue;
      if (cat.subGroups.length > 0) walk(cat.subGroups, segs);
      // The "|rows" suffix can never equal a group path: those end in a quote.
      else out.push({ kind: "subtable", path: `${path}|rows`, rows: cat.rows });
    }
  };
  walk(groups.value, []);
  return out;
});

/* #2630 — purge the scroll windows under a collapsed group: its own
 * entry, its `|rows` subtable, and EVERY nested descendant (a group key
 * is a JSON array, so descendants nest as `["a"]` ⊂ `["a",…`). The
 * subgrids remount at scrollTop 0 — a stale entry would start their
 * window mid-list. */
function dropWindow(path: string) {
  const prefix = `${path.slice(0, -1)},`; // `["a"]` → `["a",`
  for (const key of [...subViewports.keys()]) {
    if (key === path || key === `${path}|rows` || key.startsWith(prefix)) {
      subViewports.delete(key);
    }
  }
}

function toggle(path: string) {
  const next = new Set(expandedKeys.value);
  if (next.has(path)) next.delete(path);
  else next.add(path);
  expandedKeys.value = next;
  if (!next.has(path)) dropWindow(path); // collapsed — the subtree died
}

/** #2630 — the rendered row window per expanded subtable (pure math in
 * gridWindow.ts; the component only feeds it the scroll state). */
const subWindows = computed(() => {
  const windows = new Map<string, RowWindow>();
  for (const row of renderRows.value) {
    if (row.kind !== "subtable") continue;
    const vp = subViewports.get(row.path);
    windows.set(
      row.path,
      windowRows(row.rows.length, vp?.top ?? 0, vp?.height ?? SUBTABLE_VIEWPORT),
    );
  }
  return windows;
});

function subtableWindow(row: SubtableRow): RowWindow {
  return (
    subWindows.value.get(row.path) ?? {
      start: 0,
      end: row.rows.length,
      padTop: 0,
      padBottom: 0,
    }
  );
}

/** Level selects and the add-level button — a group-column change drops
 * the expand state (Flutter clears `_expandedKeys` on selection). */
function setGroupCol(level: number, col: number) {
  groupCols.value = groupCols.value.map((c, i) => (i === level ? col : c));
  expandedKeys.value = new Set();
  // #2630 — the reset drops every expand state without going through
  // toggle(); the scroll windows die with it (same-columns new-result
  // swaps keep their entries: the subgrid DOM is reused, scrollTop
  // still matches, and windowRows clamps a shrunken total).
  subViewports.clear();
}

function addGroupLevel() {
  const unused = props.columns.findIndex(
    (_, i) => !groupCols.value.includes(i),
  );
  if (unused >= 0) groupCols.value = [...groupCols.value, unused];
}

/** The aggregate chip shows unless the agg is COUNT (Flutter parity). */
const showAggChip = (g: GroupedCategory) =>
  g.aggValue !== null && aggType.value !== "count";

async function copyPivotCsv() {
  try {
    await navigator.clipboard.writeText(exportPivotToCsv({ groups: groups.value }));
  } catch {
    // Denied permission (or a missing API) — the same voice
    // ConfirmDialog/DdlDialog use (#2471/#2533/#2565), instead of an
    // unhandled rejection (#2570).
    useShellStatusStore().setError("Clipboard unavailable");
  }
}
</script>

<template>
  <div class="groupings-view" data-testid="grid-groupings-view">
    <div v-if="columns.length === 0 || rows.length === 0" class="empty">
      <!-- Empty state as a glass card (#2626): the base-layout pass puts
           the material on the message, not just the chrome. -->
      <div class="empty-card q-glass-card">
        <p class="empty-title">No data to group</p>
        <p class="empty-desc">
          Run a query that returns rows, then group them here.
        </p>
      </div>
    </div>
    <template v-else>
      <!-- Toolbar: group-by levels, aggregation, sorting, pivot CSV copy. -->
      <div class="toolbar q-glass-bar">
        <QueryaIcon name="accountTree" :size="15" class="toolbar-icon" aria-hidden="true" />
        <span class="toolbar-label">Group:</span>
        <select
          v-for="(col, level) in groupCols"
          :key="level"
          class="toolbar-select q-select"
          :data-testid="level === 0 ? 'groupings-group-col' : `groupings-group-col-${level}`"
          :value="col"
          :title="`Group by level ${level + 1}`"
          aria-label="Group-by column"
          @change="
            setGroupCol(level, Number(($event.target as HTMLSelectElement).value))
          "
        >
          <option v-for="(name, i) in columns" :key="i" :value="i">
            {{ name }}
          </option>
        </select>
        <button
          v-if="groupCols.length < columns.length"
          type="button"
          class="toolbar-btn"
          data-testid="groupings-add-level"
          title="Add group level"
          @click="addGroupLevel"
        >
          <QueryaIcon name="add" :size="14" aria-hidden="true" />
        </button>

        <span class="toolbar-divider" aria-hidden="true" />

        <span class="toolbar-label">Agg:</span>
        <select
          class="toolbar-select q-select"
          data-testid="groupings-agg-type"
          :value="aggType"
          @change="
            aggType = ($event.target as HTMLSelectElement)
              .value as GroupingAggType
          "
        >
          <option v-for="t in GROUPING_AGG_TYPES" :key="t" :value="t">
            {{ GROUPING_AGG_LABELS[t] }}
          </option>
        </select>
        <select
          v-if="aggType !== 'count'"
          class="toolbar-select q-select"
          data-testid="groupings-agg-col"
          :value="aggTargetCol ?? ''"
          @change="
            aggTargetCol =
              ($event.target as HTMLSelectElement).value === ''
                ? null
                : Number(($event.target as HTMLSelectElement).value)
          "
        >
          <option value="">(column)</option>
          <option v-for="(name, i) in columns" :key="i" :value="i">
            {{ name }}
          </option>
        </select>

        <span class="toolbar-divider" aria-hidden="true" />

        <span class="toolbar-label">Sort:</span>
        <select
          class="toolbar-select q-select"
          data-testid="groupings-sort-by"
          :value="sortBy"
          @change="
            sortBy = ($event.target as HTMLSelectElement).value as GroupSortBy
          "
        >
          <option value="count">Count</option>
          <option value="key">Group Key</option>
          <option value="aggregate">Aggregate</option>
        </select>
        <button
          type="button"
          class="toolbar-btn"
          data-testid="groupings-sort-dir"
          :title="sortAscending ? 'Sort ascending' : 'Sort descending'"
          @click="sortAscending = !sortAscending"
        >
          <QueryaIcon
            :name="sortAscending ? 'arrowUp' : 'arrowDown'"
            :size="14"
            aria-hidden="true"
          />
        </button>

        <button
          type="button"
          class="toolbar-btn"
          data-testid="groupings-copy-csv"
          title="Copy Pivot CSV to Clipboard"
          @click="copyPivotCsv"
        >
          <QueryaIcon name="copy" :size="14" aria-hidden="true" />
        </button>
      </div>

      <!-- Group list -->
      <div class="group-list">
        <template v-for="row in renderRows" :key="row.path">
          <button
            v-if="row.kind === 'group'"
            type="button"
            class="group-header"
            data-testid="groupings-group-header"
            :style="{ paddingLeft: `${14 + row.cat.level * 16}px` }"
            :aria-expanded="row.expanded"
            @click="toggle(row.path)"
          >
            <QueryaIcon
              name="chevronRight"
              :size="18"
              class="group-chevron"
              :class="{ expanded: row.expanded }"
              aria-hidden="true"
            />
            <span class="group-key">{{ row.cat.groupKey }}</span>
            <span
              v-if="showAggChip(row.cat)"
              class="agg-chip"
              data-testid="groupings-agg-chip"
            >
              {{ GROUPING_AGG_LABELS[aggType] }}:
              {{ row.cat.aggValue!.toFixed(2) }}
            </span>
            <span class="count-chip" data-testid="groupings-count-chip">
              {{ row.cat.count }} row{{ row.cat.count === 1 ? "" : "s" }} ({{
                row.cat.percentage.toFixed(1)
              }}%)
            </span>
          </button>
          <!-- #2630 — the raw-rows subtable is a scroll window, not the
               whole group: past 500 rows only the viewport + overscan
               stay in the DOM, spacer rows carry the scroll extent. -->
          <div
            v-else
            class="subgrid"
            data-testid="groupings-subgrid"
            @scroll.passive="onSubScroll(row.path, $event)"
          >
            <table>
              <thead>
                <tr>
                  <th v-for="name in columns" :key="name">{{ name }}</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-if="subtableWindow(row).padTop > 0"
                  class="win-pad"
                  aria-hidden="true"
                  :style="{ height: `${subtableWindow(row).padTop}px` }"
                >
                  <td :colspan="columns.length" />
                </tr>
                <tr
                  v-for="(cells, i) in row.rows.slice(
                    subtableWindow(row).start,
                    subtableWindow(row).end,
                  )"
                  :key="`${row.path}:${subtableWindow(row).start + i}`"
                >
                  <td v-for="(cell, c) in cells" :key="c">{{ cell }}</td>
                </tr>
                <tr
                  v-if="subtableWindow(row).padBottom > 0"
                  class="win-pad"
                  aria-hidden="true"
                  :style="{ height: `${subtableWindow(row).padBottom}px` }"
                >
                  <td :colspan="columns.length" />
                </tr>
              </tbody>
            </table>
          </div>
        </template>
      </div>
    </template>
  </div>
</template>

<style scoped>
.groupings-view {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--q-canvas);
  color: var(--q-foreground);
}

.empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  text-align: center;
}

.empty-card {
  /* Glass empty-state card (#2626): material rides `.q-glass-card`; the
     card keeps its own padding/radius/border like the hero recents card —
     the card band runs --q-radius-lg..xl (12–16) with squircle corners
     from glass.css. */
  padding: var(--q-space-4) var(--q-space-6);
  border-radius: var(--q-radius-xl);
  border: 1px solid var(--q-glass-border);
  max-width: 22rem;
}

.empty-title {
  margin: 0 0 var(--q-space-1);
  font-size: 14px;
  font-weight: var(--q-weight-semibold);
}

.empty-desc {
  margin: 0;
  font-size: 12px;
  color: var(--q-muted-foreground);
}

/* -- toolbar ---------------------------------------------------------- */
.toolbar {
  flex: 0 0 auto;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-height: 40px;
  padding: 4px 10px;
  /* Glass chrome (#2626): material rides `.q-glass-bar`. */
  border-bottom: 1px solid var(--q-border-guide);
}

.toolbar-icon {
  color: var(--q-primary);
}

.toolbar-label {
  font-size: 12px;
  font-weight: var(--q-weight-semibold);
  color: color-mix(in srgb, var(--q-foreground) 75%, transparent);
}

.toolbar-select {
  font: inherit;
  font-size: 12px;
  max-width: 160px;
  /* Material (glass card + chevron) rides .q-select (#2660); the right
     pad clears the chevron glyph. */
  padding: 3px 24px 3px 6px;
  color: var(--q-foreground);
}

.toolbar-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 3px;
  border: 0;
  border-radius: var(--q-radius-sm);
  background: transparent;
  color: var(--q-muted-foreground);
  cursor: pointer;
}

.toolbar-btn:hover {
  background: color-mix(in srgb, var(--q-foreground) 8%, transparent);
  color: var(--q-foreground);
}

.toolbar-divider {
  width: 1px;
  align-self: stretch;
  margin: 4px 4px;
  background: var(--q-border-strong);
}

/* -- group list -------------------------------------------------------- */
.group-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
}

.group-header {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 14px;
  border: 0;
  border-bottom: 1px solid var(--q-border-hairline);
  background: transparent;
  color: var(--q-foreground);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.group-header:hover {
  background: color-mix(in srgb, var(--q-foreground) 5%, transparent);
}

.group-chevron {
  transition: transform 120ms ease;
}

.group-chevron.expanded {
  transform: rotate(90deg);
}

.group-key {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  font-weight: var(--q-weight-semibold);
  font-family: var(--q-mono-font-family, monospace);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agg-chip {
  flex-shrink: 0;
  padding: 2px 6px;
  border-radius: var(--q-radius-control);
  background: color-mix(in srgb, var(--q-secondary) 30%, transparent);
  font-size: 11px;
  font-weight: var(--q-weight-semibold);
}

.count-chip {
  flex-shrink: 0;
  padding: 2px 8px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--q-primary) 15%, transparent);
  color: var(--q-primary);
  font-size: 11px;
  font-weight: var(--q-weight-semibold);
}

.subgrid {
  max-height: 220px;
  overflow: auto;
  margin: 8px 12px 8px 28px;
  border: 1px solid var(--q-border-strong);
  border-radius: var(--q-radius-sm);
}

.subgrid table {
  border-collapse: collapse;
  width: 100%;
  font-size: 12px;
}

.subgrid th,
.subgrid td {
  padding: 3px 8px;
  text-align: left;
  border-bottom: 1px solid var(--q-border-hairline);
  white-space: nowrap;
}

/* #2630 — window spacer rows carry scroll extent, not content: no
 * padding, no hairline (they are aria-hidden). */
.subgrid .win-pad td {
  padding: 0;
  border-bottom: 0;
}

.subgrid th {
  position: sticky;
  top: 0;
  background: var(--q-card, var(--q-surface));
  font-weight: var(--q-weight-semibold);
}
</style>