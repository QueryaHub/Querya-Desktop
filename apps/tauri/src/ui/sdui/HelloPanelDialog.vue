<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from "vue";
import { useFocusTrap } from "../useFocusTrap";
import {
  extHostCall,
  extHostStop,
  mountHelloPanel,
} from "../../api/extensions";
import { formatConnectionError } from "../../api/connection";
import { useShellStatusStore } from "../../stores/shellStatus";
import {
  type SduiActionEvent,
  type SduiPanelNode,
} from "../../sdui";
import QueryaButton from "../QueryaButton.vue";
import SduiPanelRenderer from "./SduiPanelRenderer.vue";

const props = defineProps<{ open: boolean }>();

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef);
const emit = defineEmits<{ close: [] }>();

const loading = ref(false);
const error = ref<string | null>(null);
const descriptor = ref<SduiPanelNode | null>(null);
const sessionId = ref<string | null>(null);
const lastAction = ref<string | null>(null);

async function teardown() {
  const id = sessionId.value;
  sessionId.value = null;
  descriptor.value = null;
  if (id) {
    // A kill-on-timeout is a distinguishable state (#2134) — say so on
    // the status bar instead of swallowing it.
    const outcome = await extHostStop(id).catch(() => undefined);
    if (outcome?.kind === "killed") {
      useShellStatusStore().setError(
        "Extension did not answer in 5 s — killed",
      );
    } else if (outcome?.kind === "crashed") {
      // #2299: the child died on its own terms — report the exit status.
      const how =
        outcome.signal != null
          ? `signal ${outcome.signal}`
          : `code ${outcome.code ?? "?"}`;
      useShellStatusStore().setError(`Extension crashed (${how})`);
    }
  }
}

async function boot() {
  loading.value = true;
  error.value = null;
  lastAction.value = null;
  try {
    const mounted = await mountHelloPanel();
    sessionId.value = mounted.sessionId;
    descriptor.value = mounted.descriptor;
  } catch (err) {
    error.value = formatConnectionError(err);
    await teardown();
  } finally {
    loading.value = false;
  }
}

watch(
  () => props.open,
  async (open) => {
    if (open) {
      await boot();
      // C125: closed mid-boot — the session mounted after teardown ran.
      if (!props.open) await teardown();
    } else {
      await teardown();
    }
  },
);

onUnmounted(() => {
  void teardown();
});

async function onAction(e: SduiActionEvent) {
  lastAction.value = `${e.nodeId}:${e.action}`;
  if (e.action === "ping" && sessionId.value) {
    try {
      const pong = await extHostCall(sessionId.value, "system.ping");
      lastAction.value = `system.ping → ${JSON.stringify(pong)}`;
    } catch (err) {
      lastAction.value = formatConnectionError(err);
    }
    return;
  }
  if (e.action === "dismiss") {
    emit("close");
  }
}

function onKey(e: KeyboardEvent) {
  if (!props.open) return;
  if (e.key === "Escape") {
    e.preventDefault();
    emit("close");
  }
}

onMounted(() => window.addEventListener("keydown", onKey));
onUnmounted(() => {
  window.removeEventListener("keydown", onKey);
  void teardown();
});
</script>

<template>
  <div
    v-if="open"
    ref="overlayRef"
    class="overlay q-modal-scrim"
    data-testid="hello-panel-dialog"
    @click.self="emit('close')"
  >
    <div
      class="shell"
      role="dialog"
      aria-modal="true"
      aria-label="Hello panel extension"
    >
      <p class="eyebrow">Extension · querya.hello-panel</p>
      <p v-if="loading" class="status">Starting extension…</p>
      <p v-else-if="error" class="status status--error" data-testid="hello-panel-error">
        {{ error }}
      </p>
      <SduiPanelRenderer
        v-else-if="descriptor"
        :descriptor="descriptor"
        @action="onAction"
      />
      <p v-if="lastAction" class="trace" data-testid="hello-panel-last-action">
        {{ lastAction }}
      </p>
      <div class="footer">
        <QueryaButton variant="ghost" size="sm" @click="emit('close')">
          Close
        </QueryaButton>
      </div>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 2200;
  display: grid;
  place-items: center;
  padding: 24px;
}

.shell {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 20px;
  border-radius: 14px;
  border: 1px solid var(--q-border);
  background: var(--q-surface);
  width: min(520px, 100%);
}

.eyebrow {
  margin: 0;
  font-size: 11px;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--q-muted-foreground);
}

.status {
  margin: 0;
  font-size: 13px;
}

.status--error {
  color: var(--q-danger, #e35d6a);
}

.trace {
  margin: 0;
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--q-muted-foreground);
}

.footer {
  display: flex;
  justify-content: flex-end;
}
</style>
