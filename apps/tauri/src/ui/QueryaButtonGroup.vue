<script setup lang="ts">
/**
 * Segmented control port — Flutter `QueryaButtonGroup`
 * (querya_button_group.dart): one outline + corner radius, equal heights,
 * a 1px divider between segments instead of a gap, accent-tinted active
 * segment (the ghost button's `isActive` channel).
 */
import QueryaButton from "./QueryaButton.vue";

export type QueryaButtonGroupItem = {
  label: string;
  active?: boolean;
  disabled?: boolean;
  tooltip?: string;
};

const props = withDefaults(
  defineProps<{
    items: QueryaButtonGroupItem[];
    size?: "sm" | "md" | "lg";
    ariaLabel?: string;
  }>(),
  { size: "md", ariaLabel: undefined },
);

const emit = defineEmits<{ click: [index: number] }>();
</script>

<template>
  <div class="q-bgroup" role="group" :aria-label="props.ariaLabel">
    <template v-for="(item, i) in props.items" :key="item.label">
      <span v-if="i > 0" class="q-bgroup__divider" aria-hidden="true" />
      <QueryaButton
        variant="ghost"
        :size="props.size"
        :active="item.active ?? false"
        :disabled="item.disabled ?? false"
        :title="item.tooltip"
        :aria-pressed="item.active ?? false"
        class="q-bgroup__segment"
        @click="emit('click', i)"
      >
        {{ item.label }}
      </QueryaButton>
    </template>
  </div>
</template>

<style scoped>
.q-bgroup {
  display: inline-flex;
  align-items: stretch;
  border: 1px solid var(--q-border);
  border-radius: var(--q-radius-control);
  overflow: hidden;
}

.q-bgroup__divider {
  width: 1px;
  align-self: stretch;
  flex: 0 0 auto;
  background: var(--q-border-hairline);
}

/* Segments share the group's outline — no per-segment radius or border;
   hover / pressed / active tints come from the ghost button's own
   state rules in button.css. */
.q-bgroup .q-bgroup__segment {
  border-radius: 0;
  border-color: transparent;
}
</style>