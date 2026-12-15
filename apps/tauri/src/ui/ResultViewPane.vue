<script setup lang="ts">
import {
  computed,
  defineAsyncComponent,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from "vue";
import { storeToRefs } from "pinia";
import { useQueryResultStore } from "../stores/queryResult";
import { useGridFilterStore } from "../stores/gridFilter";
import { useQueryaMotion } from "../motion";
import { useSlidingPill } from "./slidingPill";
import ResultGrid from "./ResultGrid.vue";
import GridGroupingsView from "./GridGroupingsView.vue";
// echarts loads only when the Charts tab opens (#2048).
const QuickChartView = defineAsyncComponent(
  () => import("./QuickChartView.vue"),
);

const emit = defineEmits<{
  applied: [];
}>();

type ResultViewMode = "grid" | "groupings" | "charts";

const query = useQueryResultStore();
const filter = useGridFilterStore();
const { columns, rows, revision } = storeToRefs(query);
const { filteredRows, displayRows, isFiltered } = storeToRefs(filter);
const mode = ref<ResultViewMode>("grid");

/* #2085: the groupings view reads the same staging-aware display rows
   ResultGrid does — filtered when the quick filter is active. */
const groupingsRows = computed(() =>
  isFiltered.value ? filteredRows.value : displayRows.value,
);

/* #2085: Ctrl/Cmd+G toggles Grid ↔ Groupings (the Flutter results_tab's
   `SingleActivator(keyG)` parity). Gated on a loaded result set, like
   ResultGrid's Ctrl+F. */
function onKeydown(e: KeyboardEvent) {
  if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "g") return;
  if (columns.value.length === 0) return;
  e.preventDefault();
  mode.value = mode.value === "grid" ? "groupings" : "grid";
}

const stripEl = ref<HTMLElement | null>(null);
const pillEl = ref<HTMLElement | null>(null);
const motion = useQueryaMotion();

/* Sliding pill on the mode strip (#2072) — sm row, 14px labels. */
const { glide } = useSlidingPill(
  pillEl,
  () => motion.level.value,
  () => motion.duration("fast"),
);

function syncPill() {
  const active = stripEl.value?.querySelector<HTMLElement>(
    '[role="tab"][aria-selected="true"]',
  );
  glide(active ? { left: active.offsetLeft, width: active.offsetWidth } : null);
}
let pillRo: ResizeObserver | null = null;
onMounted(() => {
  window.addEventListener("keydown", onKeydown);
  syncPill();
  pillRo = new ResizeObserver(syncPill);
  if (stripEl.value) pillRo.observe(stripEl.value);
});
onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeydown);
  pillRo?.disconnect();
});
watch(mode, () => {
  void nextTick(syncPill);
});
</script>

<template>
  <div class="result-view" data-testid="result-view-pane">
    <div
      ref="stripEl"
      class="strip q-tab-row"
      role="tablist"
      aria-label="Result view mode"
    >
      <span ref="pillEl" class="q-tab-pill" aria-hidden="true" />
      <button
        type="button"
        class="q-tab-btn"
        role="tab"
        :aria-selected="mode === 'grid'"
        data-testid="result-mode-grid"
        @click="mode = 'grid'"
      >
        Grid
      </button>
      <!-- #2085: the Groupings / Pivot tab (Flutter QueryaTabStrip order:
           Grid, Groupings, Charts). -->
      <button
        type="button"
        class="q-tab-btn"
        role="tab"
        :aria-selected="mode === 'groupings'"
        data-testid="result-mode-groupings"
        @click="mode = 'groupings'"
      >
        Groupings
      </button>
      <button
        type="button"
        class="q-tab-btn"
        role="tab"
        :aria-selected="mode === 'charts'"
        data-testid="result-mode-charts"
        @click="mode = 'charts'"
      >
        Charts
      </button>
    </div>
    <div class="body">
      <ResultGrid v-if="mode === 'grid'" @applied="emit('applied')" />
      <GridGroupingsView
        v-else-if="mode === 'groupings'"
        :columns="columns"
        :rows="groupingsRows"
      />
      <QuickChartView
        v-else
        :columns="columns"
        :rows="rows"
        :revision="revision"
      />
    </div>
  </div>
</template>

<style scoped>
.result-view {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

/* The row chrome (relative row, 28px, pill-ready) and the label tones
   live in styles/tabs.css; the strip only adds its bottom padding. */
.strip {
  flex-shrink: 0;
  padding: 0 0 6px;
}

.body {
  flex: 1;
  min-height: 0;
}
</style>
