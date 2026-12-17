<script setup lang="ts">
import { onMounted, onUnmounted, ref } from "vue";
import { useFocusTrap } from "./useFocusTrap";
import QueryaButton from "./QueryaButton.vue";

/// #2379: the ambiguous-target picker (#892 parity) — when a palette
/// command's owning extension has SEVERAL live driver sessions, the user
/// chooses which connection runs it. The app owns the target resolution
/// (the flutter `ExtensionCommandSync` picker lives in App.vue); this
/// dialog only lists the candidates and emits the chosen connection id.
export type PickerCandidate = { connectionId: string; name: string };

const props = defineProps<{
  open: boolean;
  extensionName: string;
  commandTitle: string;
  candidates: PickerCandidate[];
}>();

const emit = defineEmits<{
  pick: [connectionId: string];
  close: [];
}>();

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef);

function onKey(e: KeyboardEvent) {
  // C127: window-level Escape with an open guard — the focus trap is
  // Tab-only, and the overlay @keydown misses clicks on non-focusable
  // copy (the hint text). Every other overlay wires this.
  if (!props.open) return;
  if (e.key === "Escape") {
    e.preventDefault();
    emit("close");
  }
}
onMounted(() => window.addEventListener("keydown", onKey, true));
onUnmounted(() => window.removeEventListener("keydown", onKey, true));
</script>

<template>
  <Transition name="q-overlay">
  <div
    v-if="open"
    ref="overlayRef"
    class="overlay q-modal-scrim"
    data-testid="ext-connection-picker"
    @click.self="emit('close')"
  >
    <div
      class="dialog q-dialog-card"
      role="dialog"
      aria-modal="true"
      :aria-label="`Run ${commandTitle} — choose a connection`"
    >
      <h2 data-testid="picker-title">Run “{{ commandTitle }}”</h2>
      <p class="hint">
        Choose a {{ extensionName }} connection — {{ candidates.length }}
        live session{{ candidates.length === 1 ? "" : "s" }}.
      </p>
      <ul class="candidates">
        <li v-for="candidate in candidates" :key="candidate.connectionId">
          <QueryaButton
            variant="ghost"
            size="lg"
            :data-testid="`picker-${candidate.connectionId}`"
            @click="emit('pick', candidate.connectionId)"
          >
            {{ candidate.name }}
          </QueryaButton>
        </li>
      </ul>
      <footer>
        <QueryaButton variant="ghost" size="lg" type="button" @click="emit('close')">
          Cancel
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
  width: min(380px, 92vw);
  padding: 18px 18px 14px;
}

h2 {
  margin: 0 0 4px;
  font-size: 16px;
}

.hint {
  margin: 0 0 12px;
  font-size: 12px;
  opacity: 0.75;
}

.candidates {
  list-style: none;
  margin: 0 0 14px;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 40vh;
  overflow-y: auto;
}

.candidates button {
  width: 100%;
  justify-content: flex-start;
  text-align: left;
}

footer {
  display: flex;
  justify-content: flex-end;
}
</style>