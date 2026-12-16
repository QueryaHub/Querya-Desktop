<script setup lang="ts">
/**
 * #2612 wave 2b: the connection-home tab strip on the kit GlassTabs.
 * A separate async component because ConnectionHome is statically imported
 * in App.vue — a static bitoflab import here would pull the vue entry's
 * 257 kB CSS sheet into the boot chunk. As its own async chunk, the sheet
 * rides the home surface instead.
 *
 * The strip keeps its house layout (the `.strip` class lives in
 * ConnectionHome: flex row, 6px/10px padding, hairline border-bottom) and
 * the kit renders the tablist/panels inside it. The tabs carry the house
 * active treatment (inset bar + canvas bg) via `.q-glass-kit.strip` rules
 * in glassShowcase.css.
 */
import { GlassTab, GlassTabs } from "@bitoflab/liquid-glass-vue";
import type { HomeStripTab } from "../stores/shellNav";

defineProps<{ modelValue: HomeStripTab }>();
const emit = defineEmits<{ "update:modelValue": [HomeStripTab] }>();

// GlassTab's dist collects slot children by comparing the vnode type with
// the raw GlassTab component (Q8) — an async wrapper around it would never
// match, so the tabs are imported statically HERE and the wrapper lives one
// level up (ConnectionHome).
</script>

<template>
  <GlassTabs
    :model-value="modelValue"
    variant="line"
    label="Connection workspace"
    @update:model-value="emit('update:modelValue', $event as HomeStripTab)"
  >
    <!-- The dist collects tabs by vnode type and renders the title from the
         `title` prop OR the named `title` slot; the default slot is the
         panel content. The testid rides the title slot so it lands INSIDE
         the header button (the e2e clicks it). -->
    <GlassTab name="overview" title="Overview">
      <template #title>
        <span data-testid="home-tab-overview">Overview</span>
      </template>
    </GlassTab>
    <GlassTab name="sql" title="SQL">
      <template #title>
        <span data-testid="home-tab-sql">SQL</span>
      </template>
    </GlassTab>
    <GlassTab name="erd" title="ER Diagram">
      <template #title>
        <span data-testid="home-tab-erd">ER Diagram</span>
      </template>
    </GlassTab>
  </GlassTabs>
</template>