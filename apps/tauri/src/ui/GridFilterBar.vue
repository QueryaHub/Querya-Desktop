<script setup lang="ts">
/**
 * Quick Filter Bar (#2084) — Flutter `data_grid_filter_bar.dart` parity:
 * the predicate-grammar text field with the `N / M` match count and a
 * close/clear button. The grammar parsing lives in glide/gridFilterEngine.
 */
import { ref, watch } from "vue";
import QueryaIcon from "./icons/QueryaIcon.vue";

const props = defineProps<{
  modelValue: string;
  totalRowCount: number;
  filteredRowCount: number;
}>();

const emit = defineEmits<{
  "update:modelValue": [value: string];
  close: [];
}>();

const input = ref<HTMLInputElement | null>(null);
watch(
  () => props.modelValue,
  (v) => {
    if (input.value && input.value.value !== v) input.value.value = v;
  },
);

const isFiltered = () => props.modelValue.trim() !== "";
</script>

<template>
  <div class="filter-bar q-glass-bar" data-testid="grid-filter-bar">
    <QueryaIcon
      name="filterAlt"
      :size="15"
      :class="{ active: isFiltered() }"
      aria-hidden="true"
    />
    <input
      ref="input"
      class="filter-input"
      data-testid="grid-filter-input"
      :value="modelValue"
      type="text"
      spellcheck="false"
      autocomplete="off"
      placeholder='Filter results… (e.g. "active", "status = ACTIVE", "amount > 100")'
      @input="emit('update:modelValue', ($event.target as HTMLInputElement).value)"
      @keydown.esc.stop="
        $emit('close')
      "
    />
    <span v-if="isFiltered()" class="count-badge" data-testid="grid-filter-count">
      {{ filteredRowCount }} / {{ totalRowCount }}
    </span>
    <button
      v-if="isFiltered()"
      type="button"
      class="clear-btn"
      data-testid="grid-filter-clear"
      title="Clear filter"
      @click="emit('update:modelValue', '')"
    >
      <QueryaIcon name="close" :size="14" aria-hidden="true" />
    </button>
    <button
      v-else
      type="button"
      class="clear-btn"
      data-testid="grid-filter-close"
      title="Close filter bar"
      @click="$emit('close')"
    >
      <QueryaIcon name="close" :size="14" aria-hidden="true" />
    </button>
  </div>
</template>

<style scoped>
.filter-bar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  padding: 0 10px;
  /* Glass chrome (#2626): material rides `.q-glass-bar` — the scoped
     background would outrank the class, so it stays off. */
  border-bottom: 1px solid var(--q-border-guide);
}

.filter-bar .q-icon,
.filter-bar :deep(.q-icon) {
  color: var(--q-muted-foreground);
}

.filter-bar :deep(.q-icon.active) {
  color: var(--q-primary);
}

.filter-input {
  flex: 1;
  min-width: 0;
  height: 26px;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--q-foreground);
  font: inherit;
  font-size: 12px;
}

.filter-input::placeholder {
  color: var(--q-muted-foreground);
}

.count-badge {
  flex-shrink: 0;
  padding: 2px 6px;
  border-radius: var(--q-radius-sm);
  background: color-mix(in srgb, var(--q-primary) 15%, transparent);
  color: var(--q-primary);
  font-size: 11px;
  font-weight: var(--q-weight-semibold);
}

.clear-btn {
  flex-shrink: 0;
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--q-muted-foreground);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 2px;
  border-radius: var(--q-radius-sm);
}

.clear-btn:hover {
  color: var(--q-foreground);
  background: color-mix(in srgb, var(--q-muted-foreground) 12%, transparent);
}
</style>