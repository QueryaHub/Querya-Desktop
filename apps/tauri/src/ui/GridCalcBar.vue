<script setup lang="ts">
/**
 * Selection stats footer (#2083) — Flutter `data_grid_calc_bar.dart`
 * parity: Count/Distinct/NULLs + Sum/Avg/Median/Min/Max/StdDev badges
 * over the numeric selection, click-to-copy per badge, plus the copy-all
 * summary. Hidden for an empty selection and for a single non-numeric
 * cell (Flutter `visible` rule). The maths lives in glide/gridCalc.
 */
import { computed } from "vue";
import { useShellStatusStore } from "../stores/shellStatus";
import {
  type GridCalcStats,
  formatNum,
  hasNumericStats,
  toSummaryString,
} from "./glide/gridCalc";

const props = defineProps<{ stats: GridCalcStats }>();

const visible = computed(
  () => props.stats.totalCount > 1 || hasNumericStats(props.stats),
);

function badges(): { label: string; value: string }[] {
  const s = props.stats;
  const out: { label: string; value: string }[] = [
    { label: "Count", value: String(s.totalCount) },
    { label: "Distinct", value: String(s.distinctCount) },
  ];
  if (s.nullCount > 0) out.push({ label: "NULLs", value: String(s.nullCount) });
  if (hasNumericStats(s)) {
    out.push({ label: "Sum", value: formatNum(s.sum) });
    out.push({ label: "Avg", value: formatNum(s.average) });
    if (s.median !== null) out.push({ label: "Median", value: formatNum(s.median) });
    out.push({ label: "Min", value: formatNum(s.min) });
    out.push({ label: "Max", value: formatNum(s.max) });
    if (s.stdDev !== null) out.push({ label: "StdDev", value: formatNum(s.stdDev) });
  }
  return out;
}

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Denied permission (or a missing API) — the same voice
    // ConfirmDialog/DdlDialog use (#2471/#2533/#2565); the old `void`
    // left the rejection unhandled with no UI signal (#2570).
    useShellStatusStore().setError("Clipboard unavailable");
  }
}
</script>

<template>
  <div v-if="visible" class="calc-bar q-glass-bar" data-testid="grid-calc-bar">
    <div class="badges">
      <button
        v-for="b in badges()"
        :key="b.label"
        type="button"
        class="badge"
        :data-testid="`calc-badge-${b.label.toLowerCase()}`"
        :title="`Click to copy ${b.label}: ${b.value}`"
        @click="copy(b.value)"
      >
        <span class="badge-label">{{ b.label }}: </span>
        <span class="badge-value">{{ b.value }}</span>
      </button>
    </div>
    <button
      type="button"
      class="copy-stats"
      data-testid="calc-copy-stats"
      title="Copy all stats summary"
      @click="copy(toSummaryString(stats))"
    >
      Copy Stats
    </button>
  </div>
</template>

<style scoped>
/* Flutter DataGridCalcBar: 26px status-bar footer, hairline top border,
   muted 11px badges. Glass chrome (#2626): the card fill rides
   `.q-glass-bar`, so no scoped background here. */
.calc-bar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 10px;
  border-top: 1px solid var(--q-border-guide);
}

.badges {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  overflow-x: auto;
  scrollbar-width: none;
  /* The global thin scrollbar (#2632) styles ::-webkit-scrollbar
     too — without this the row grows a 10px webkit gutter. */
}

.badges::-webkit-scrollbar {
  width: 0;
  height: 0;
}

.badge,
.copy-stats {
  /* Kit secondary glass recipe (#2726): borderless chips join the
     material language of .q-btn--secondary. */
  border: 1px solid var(--q-border-hairline);
  background: var(--q-glass-bg);
  box-shadow: var(--q-vibrancy-edge);
  padding: 2px 4px;
HEAD
  /* #2726: the app's only 3px radius literal — on the --q-radius-sm step. */
  border-radius: var(--q-radius-sm);
  font: inherit;
  font-size: 11px;
  white-space: nowrap;
  cursor: pointer;
}

.badge:hover,
.copy-stats:hover {
  background: var(--q-glass-bg-strong);
}

.badge-label {
  color: var(--q-muted-foreground);
}

.badge-value {
  color: var(--q-foreground);
}

.copy-stats {
  flex: 0 0 auto;
  font-size: 10.5px;
  color: var(--q-muted-foreground);
}
</style>