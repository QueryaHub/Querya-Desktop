<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from "vue";
import { useFocusTrap } from "./useFocusTrap";
import { useShellStatusStore } from "../stores/shellStatus";
import QueryaButton from "./QueryaButton.vue";

/**
 * The shared confirm dialog (#2104) — replaces `window.confirm` for the
 * destructive-run confirm (queryResult.run) and the dirty-tab-close guard
 * (workspace.requestClose). Modelled on ReauthPasswordDialog: scrim +
 * card + focus trap + window-level Escape.
 */
const props = withDefaults(
  defineProps<{
    open: boolean;
    title: string;
    message: string;
    /** The SQL a destructive run would execute — rendered as a mono preview. */
    preview?: string | null;
    confirmLabel: string;
    cancelLabel?: string;
    /** #2467: seconds the accept button stays armed before firing; 0 arms
     *  instantly (the dirty-tab-close guard). Default: the spec's 3s hold. */
    holdSeconds?: number;
  }>(),
  { preview: null, cancelLabel: "Cancel", holdSeconds: 3 },
);

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef);
const emit = defineEmits<{
  confirm: [];
  cancel: [];
}>();

/* The preview's Copy-SQL affordance (Flutter destructive_query_dialog
   parity) — the "Copied" indicator reverts after 2s. */
const copied = ref(false);
let copyTimer: number | undefined;

async function onCopy() {
  if (!props.preview) return;
  try {
    await navigator.clipboard.writeText(props.preview);
  } catch {
    // Denied permission — the same voice the export copy uses (#2099),
    // instead of an unhandled rejection over a dead Copy button (#2471).
    useShellStatusStore().setError("Clipboard unavailable");
    return;
  }
  copied.value = true;
  window.clearTimeout(copyTimer);
  copyTimer = window.setTimeout(() => (copied.value = false), 2000);
}

/* The spec's «таймер подтверждения на 3 секунды» (Миграция на Tauri,
   Глава 3): the destructive button arms after a 3s hold — a mistimed
   click cannot fire the DROP. Cancel/Escape stay instant. #2467: the
   hold is an option — `holdSeconds: 0` arms the accept button at once
   (the dirty-tab-close guard must not gate on the countdown). */
const holdLeft = ref(0);
let holdTimer: number | undefined;

watch(
  () => props.open,
  (open) => {
    window.clearInterval(holdTimer);
    if (!open) {
      copied.value = false;
      window.clearTimeout(copyTimer);
      holdLeft.value = 0;
      return;
    }
    holdLeft.value = props.holdSeconds;
    if (props.holdSeconds > 0) {
      holdTimer = window.setInterval(() => {
        holdLeft.value -= 1;
        if (holdLeft.value <= 0) window.clearInterval(holdTimer);
      }, 1000);
    }
  },
  { immediate: true },
);

function onKey(e: KeyboardEvent) {
  // C127 pattern: window-level Escape while open — an overlay keydown
  // misses clicks that land on non-focusable copy.
  if (!props.open) return;
  if (e.key === "Escape") {
    e.preventDefault();
    emit("cancel");
  }
}
onMounted(() => window.addEventListener("keydown", onKey, true));
onUnmounted(() => {
  window.removeEventListener("keydown", onKey, true);
  window.clearTimeout(copyTimer);
  window.clearInterval(holdTimer);
});
</script>

<template>
  <Transition name="q-overlay">
  <div
    v-if="open"
    ref="overlayRef"
    class="overlay q-modal-scrim"
    data-testid="confirm-dialog"
    @click.self="emit('cancel')"
  >
    <div
      class="dialog q-dialog-card"
      role="dialog"
      aria-modal="true"
      :aria-label="title"
    >
      <h2>{{ title }}</h2>
      <p class="msg">{{ message }}</p>
      <template v-if="preview">
        <div class="preview-head">
          <span class="preview-title">Query preview</span>
          <QueryaButton
            variant="ghost"
            size="sm"
            :aria-label="copied ? 'Copied' : 'Copy SQL'"
            :title="copied ? 'Copied' : 'Copy SQL'"
            data-testid="confirm-copy"
            @click="onCopy"
          >
            {{ copied ? "Copied" : "Copy SQL" }}
          </QueryaButton>
        </div>
        <pre class="preview" data-testid="confirm-preview">{{ preview }}</pre>
      </template>
      <footer>
        <QueryaButton variant="ghost" size="lg" type="button" @click="emit('cancel')">
          {{ cancelLabel }}
        </QueryaButton>
        <QueryaButton
          variant="destructive"
          size="lg"
          type="button"
          :disabled="holdLeft > 0"
          data-testid="confirm-accept"
          @click="emit('confirm')"
        >
          {{ holdLeft > 0 ? `${confirmLabel} (${holdLeft})` : confirmLabel }}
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
  width: min(440px, 92vw);
  padding: 18px 18px 14px;
}

h2 {
  margin: 0 0 6px;
  font-size: 16px;
  font-weight: 600;
}

.msg {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--q-muted-foreground);
  white-space: pre-line;
}

.preview-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 12px;
}

.preview-title {
  font-size: 10px;
  font-weight: 650;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--q-muted-foreground);
}

.preview {
  margin: 6px 0 0;
  padding: 10px 12px;
  max-height: 180px;
  overflow: auto;
  border-radius: var(--q-radius-sm, 6px);
  border: 1px solid var(--q-border);
  background: var(--q-surface);
  color: var(--q-foreground);
  font-family: var(--q-font-mono);
  font-size: 12px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
}

footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}
</style>
