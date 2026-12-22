<script setup lang="ts">
/**
 * #2655: the connection-error stack — one floating surface for failed
 * connects. Entries arrive deduped from the store (one per connection +
 * error, stores/connectionErrorStack.ts); the card caps what it renders
 * at CONNECTION_ERROR_STACK_CAP and folds the rest into a «+N» chip.
 *
 * Anchor: bottom-right. Flutter's showAppToast stacks bottom-right
 * (lib/shared/widgets/app_toast.dart) and the Tauri command-toast host
 * sits bottom-centre, so this corner keeps the two stacks apart.
 */
import { computed, ref } from "vue";
import { splitVisible } from "../stores/connectionErrorStack";
import { useConnectionsStore } from "../stores/connections";

const connections = useConnectionsStore();
const expanded = ref(false);

const stack = computed(() => connections.errorStack);
const split = computed(() => splitVisible(stack.value));
const visible = computed(() =>
  expanded.value ? stack.value : split.value.visible,
);
const overflow = computed(() =>
  expanded.value ? 0 : split.value.overflow,
);
</script>

<template>
  <div
    v-if="stack.length"
    class="err-stack"
    data-testid="connection-error-stack"
    aria-live="polite"
  >
    <div
      v-for="entry in visible"
      :key="entry.key"
      class="err-toast q-toast-card"
      data-testid="connection-error-toast"
    >
      <span class="err-name">{{ entry.name }}</span>
      <span class="err-msg">{{ entry.message }}</span>
    </div>
    <button
      v-if="stack.length > visible.length || expanded"
      type="button"
      class="err-more"
      data-testid="connection-error-more"
      :aria-expanded="expanded"
      @click="expanded = !expanded"
    >
      {{ expanded ? "−" : `+${overflow} more` }}
    </button>
  </div>
</template>

<style scoped>
.err-stack {
  position: fixed;
  inset-inline-end: var(--q-space-4);
  bottom: calc(var(--q-statusbar-h) + var(--q-space-4));
  display: flex;
  flex-direction: column;
  gap: var(--q-space-2);
  z-index: var(--q-z-toast);
  pointer-events: none;
}

.err-stack > * {
  pointer-events: auto;
}

/* #2655/#2663 B3: the material + card geometry ride the .q-toast-card kit
   recipe (glass.css); what stays scoped is this surface's own layout and
   the danger tint the kit's glass border does not carry. */
.err-toast {
  display: flex;
  flex-direction: column;
  gap: 2px;
  overflow-wrap: anywhere;
  border-color: color-mix(in srgb, var(--q-danger) 45%, var(--q-glass-border));
}

.err-name {
  font-weight: var(--q-weight-semibold);
}

.err-msg {
  color: var(--q-destructive);
}

.err-more {
  align-self: flex-end;
  width: var(--q-toast-w);
  box-sizing: border-box;
  /* #2663 B4 — the 4px block pad is on the space ladder; 14px is not. */
  padding: var(--q-space-1) 14px;
  border-radius: var(--q-radius-md);
  border: 1px solid var(--q-glass-border);
  background: var(--q-glass-bg-strong);
  color: var(--q-muted-foreground);
  font-size: 12px;
  line-height: 1.4;
  cursor: pointer;
}
</style>
