<script setup lang="ts">
/**
 * The find-a-table overlay (#2093 — erd_search_panel.dart parity): the
 * field and the tables it matches, best first. Enter picks the first.
 * The canvas owns the query and the match list.
 */
import { ref, watch } from "vue";
import type { ErdTable } from "../../api/connection";

const props = defineProps<{
  matches: ErdTable[];
  /** True once anything was typed — the result list shows then. */
  hasQuery: boolean;
}>();

const emit = defineEmits<{
  change: [text: string];
  pick: [name: string];
  close: [];
}>();

const text = ref("");
const input = ref<HTMLInputElement | null>(null);

defineExpose({ focus: () => input.value?.focus() });

watch(
  () => props.hasQuery,
  (open) => {
    if (!open) {
      text.value = "";
      emit("change", "");
    }
  },
);

/** Enter picks the first match; Escape closes. Both preventDefault, so the
 * canvas's own window-level Escape chain (defaultPrevented guard) skips
 * this field's keypresses. */
function onKey(e: KeyboardEvent) {
  if (e.key === "Enter" && props.matches.length > 0) {
    e.preventDefault();
    emit("pick", props.matches[0]!.name);
  } else if (e.key === "Escape") {
    e.preventDefault();
    emit("close");
  }
}
</script>

<template>
  <div class="search-panel q-glass-card" data-testid="erd-search-panel">
    <input
      ref="input"
      v-model="text"
      type="text"
      placeholder="Find table"
      aria-label="Find table"
      data-testid="erd-search-input"
      @input="emit('change', text)"
      @keydown="onKey"
    />
    <div v-if="hasQuery" class="results" data-testid="erd-search-results">
      <p v-if="matches.length === 0" class="none">No tables match</p>
      <button
        v-for="t in matches"
        :key="t.name"
        type="button"
        class="row"
        :data-testid="`erd-search-result-${t.name}`"
        @click="emit('pick', t.name)"
      >
        {{ t.name }}
      </button>
    </div>
  </div>
</template>

<style scoped>
/* #2597: a floating card — bg + border + shadow — so the overlay reads as
   its own surface instead of an input bleeding into the node header under
   it, plus the issue's 8–12 px offset off the canvas edge.
 * Glass chrome (#2624): the material rides `.q-glass-card`; the scoped
 * box keeps only the geometry (size, padding, radius, shadow, border). */
.search-panel {
  width: 260px;
  padding: 8px;
  /* #2864: the glass-card border token, not --q-border-strong — the dark
     strong-border is a near-invisible hairline on the black canvas, and the
     shadow-sm lift vanished with it. shadow-md keeps the card readable. */
  border: 1px solid var(--q-glass-border);
  border-radius: var(--q-radius-sm);
  box-shadow: var(--q-shadow-md);
}

.search-panel input {
  width: 100%;
  font: inherit;
  font-size: 12px;
  color: var(--q-foreground);
  background: var(--q-surface);
  border: 1px solid var(--q-border-strong);
  border-radius: var(--q-radius-sm);
  padding: 6px 9px;
}

.search-panel input:focus {
  outline: none;
  border-color: var(--q-primary);
}

.results {
  margin-top: 4px;
  background: var(--q-surface);
  border: 1px solid var(--q-border);
  border-radius: var(--q-radius-md);
  overflow: hidden;
}

.none {
  margin: 0;
  padding: 8px;
  font-size: 12px;
  color: var(--q-muted-foreground);
}

.row {
  display: block;
  width: 100%;
  padding: 6px 10px;
  border: 0;
  background: transparent;
  color: var(--q-foreground);
  font-size: 12px;
  text-align: start;
  cursor: pointer;
}

.row:hover {
  background: color-mix(in srgb, var(--q-primary) 30%, transparent);
}
</style>