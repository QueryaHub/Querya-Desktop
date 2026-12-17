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
      class="err-toast"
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
  right: 16px;
  bottom: calc(var(--q-statusbar-h, 26px) + 16px);
  display: flex;
  flex-direction: column;
  gap: 8px;
  /* Toast layer on purpose: the error stack stays visible above every
     dialog. Was z 2100 — a DOM-order tie with plain dialogs; #2726 made
     the precedence over PreferencesDialog (the base dialog layer)
     explicit. */
  z-index: var(--q-z-toast);
  pointer-events: none;
}

.err-stack > * {
  pointer-events: auto;
}

/* #2655: the fixed toast scale — one token width for EVERY entry; the
   message wraps inside the card instead of resizing it per instance. */
.err-toast {
  width: var(--q-toast-w, 320px);
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 14px;
  border-radius: var(--q-radius-md, 8px);
  font-size: 13px;
  line-height: 1.4;
  overflow-wrap: anywhere;
  box-shadow: 0 4px 16px rgb(0 0 0 / 0.18);
  /* Glass overlay material (#2612 wave 1) — same contract as .toast:
     strong tint + blur, solid card where the engine cannot blur. */
  background: var(--q-glass-bg-strong, #fff);
  color: var(--q-fg, #1a1a1a);
  border: 1px solid var(--q-glass-border, rgb(0 0 0 / 0.12));
  border-color: color-mix(
    in srgb,
    var(--q-danger, #d33) 45%,
    var(--q-glass-border, rgb(0 0 0 / 0.12))
  );
  backdrop-filter: blur(var(--q-glass-blur)) saturate(var(--q-glass-saturate));
  -webkit-backdrop-filter: blur(var(--q-glass-blur)) saturate(
    var(--q-glass-saturate)
  );
}

@supports not ((-webkit-backdrop-filter: blur(1px)) or (backdrop-filter: blur(1px))) {
  .err-toast {
    background: var(--q-surface, #fff);
  }
}

.err-name {
  font-weight: var(--q-weight-semibold, 600);
}

.err-msg {
  color: var(--q-destructive, #e35d6a);
}

.err-more {
  align-self: flex-end;
  width: var(--q-toast-w, 320px);
  box-sizing: border-box;
  padding: 4px 14px;
  border-radius: var(--q-radius-md, 8px);
  border: 1px solid var(--q-glass-border, rgb(0 0 0 / 0.12));
  background: var(--q-glass-bg-strong, #fff);
  color: var(--q-muted-foreground, #666);
  font-size: 12px;
  line-height: 1.4;
  cursor: pointer;
}
</style>