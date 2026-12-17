<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from "vue";
import { useFocusTrap } from "../useFocusTrap";
import {
  SAMPLE_HELLO_PANEL_DESCRIPTOR,
  type SduiActionEvent,
} from "../../sdui";
import QueryaButton from "../QueryaButton.vue";
import SduiPanelRenderer from "./SduiPanelRenderer.vue";

const props = defineProps<{ open: boolean }>();

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef);
const emit = defineEmits<{ close: [] }>();

const lastAction = ref<string | null>(null);

function onAction(e: SduiActionEvent) {
  lastAction.value = `${e.nodeId}:${e.action}`;
  if (e.action === "dismiss") emit("close");
}

function onKey(e: KeyboardEvent) {
  // C124: the parent keeps the dialog mounted — guard on open.
  if (!props.open) return;
  if (e.key === "Escape") {
    e.preventDefault();
    emit("close");
  }
}

onMounted(() => window.addEventListener("keydown", onKey));
onUnmounted(() => window.removeEventListener("keydown", onKey));

// #2310 U14: a re-opened preview must not show the previous visit's
// stale action trace — reset on open, like HelloPanelDialog's boot.
watch(
  () => props.open,
  (open) => {
    if (open) lastAction.value = null;
  },
);
</script>

<template>
  <Transition name="q-overlay">
  <div
    v-if="open"
    ref="overlayRef"
    class="overlay q-modal-scrim"
    data-testid="sdui-sample-dialog"
    @click.self="emit('close')"
  >
    <div class="shell" role="dialog" aria-modal="true" aria-label="SDUI sample panel">
      <p class="eyebrow">SDUI preview</p>
      <SduiPanelRenderer
        :descriptor="SAMPLE_HELLO_PANEL_DESCRIPTOR"
        @action="onAction"
      />
      <p v-if="lastAction" class="trace" data-testid="sdui-last-action">
        Last action: {{ lastAction }}
      </p>
      <div class="footer">
        <QueryaButton variant="ghost" size="sm" @click="emit('close')">
          Close
        </QueryaButton>
      </div>
    </div>
  </div>
  </Transition>
</template>

<style scoped>
.overlay {
  z-index: var(--q-z-dialog);
  place-items: center;
  padding: 24px;
}





.footer {
  display: flex;
  justify-content: flex-end;
}
</style>
