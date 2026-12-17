<script setup lang="ts">
import { onUnmounted, ref, watch } from "vue";
import { useFocusTrap } from "./useFocusTrap";
import { useShellStatusStore } from "../stores/shellStatus";
import QueryaButton from "./QueryaButton.vue";

/**
 * The table/view DDL viewer (#2104) — the Flutter DDL dialog parity
 * (sqlite_table_view `_showDdlDialog`): a read-only code block plus the
 * Copy-SQL affordance with its reverting "Copied" indicator.
 */
const props = defineProps<{
  open: boolean;
  title: string;
  ddl: string | null;
}>();

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef);
const emit = defineEmits<{ close: [] }>();

const copied = ref(false);
let copyTimer: number | undefined;

async function onCopy() {
  if (!props.ddl) return;
  try {
    await navigator.clipboard.writeText(props.ddl);
  } catch {
    // Denied permission — the same voice the export copy uses (#2099)
    // (#2471).
    useShellStatusStore().setError("Clipboard unavailable");
    return;
  }
  copied.value = true;
  window.clearTimeout(copyTimer);
  // Flutter's indicator reverts after 2s (destructive_query_dialog).
  copyTimer = window.setTimeout(() => (copied.value = false), 2000);
}

watch(
  () => props.open,
  (open) => {
    if (open) return;
    copied.value = false;
    window.clearTimeout(copyTimer);
  },
);

function onKey(e: KeyboardEvent) {
  if (!props.open) return;
  if (e.key === "Escape") {
    e.preventDefault();
    emit("close");
  }
}
onUnmounted(() => window.removeEventListener("keydown", onKey, true));
// The listener is window-level (C127 pattern) — register only while open.
watch(
  () => props.open,
  (open) => {
    if (open) window.addEventListener("keydown", onKey, true);
    else window.removeEventListener("keydown", onKey, true);
  },
  { immediate: true },
);
</script>

<template>
  <Transition name="q-overlay">
  <div
    v-if="open"
    ref="overlayRef"
    class="overlay q-modal-scrim"
    data-testid="ddl-dialog"
    @click.self="emit('close')"
  >
    <div
      class="dialog q-dialog-card"
      role="dialog"
      aria-modal="true"
      :aria-label="title"
    >
      <header>
        <h2>{{ title }}</h2>
        <QueryaButton
          variant="ghost"
          size="sm"
          :aria-label="copied ? 'Copied' : 'Copy SQL'"
          :title="copied ? 'Copied' : 'Copy SQL'"
          @click="onCopy"
        >
          {{ copied ? "Copied" : "Copy" }}
        </QueryaButton>
      </header>
      <pre class="ddl" data-testid="ddl-text">{{ ddl }}</pre>
      <footer>
        <QueryaButton variant="ghost" size="lg" type="button" @click="emit('close')">
          Close
        </QueryaButton>
      </footer>
    </div>
  </div>
  </Transition>
</template>

<style scoped>
.overlay {
  z-index: var(--q-z-dialog);
  place-items: center;
}

.dialog {
  width: min(640px, 92vw);
  padding: 18px 18px 14px;
}

header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
}

h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}

.ddl {
  margin: 0;
  padding: 12px;
  min-height: 120px;
  max-height: min(420px, 55vh);
  overflow: auto;
  border-radius: var(--q-radius-sm, 6px);
  border: 1px solid var(--q-border);
  background: var(--q-surface);
  color: var(--q-foreground);
  font-family: var(--q-font-mono);
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}

footer {
  display: flex;
  justify-content: flex-end;
  margin-top: 14px;
}
</style>
