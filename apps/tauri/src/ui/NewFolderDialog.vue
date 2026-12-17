<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useFocusTrap } from "./useFocusTrap";
import QueryaButton from "./QueryaButton.vue";

const props = defineProps<{ open: boolean }>();

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef);
const emit = defineEmits<{
  close: [];
  create: [name: string];
}>();

const name = ref("");
const error = ref<string | null>(null);
const input = ref<HTMLInputElement | null>(null);

watch(
  () => props.open,
  async (v) => {
    if (!v) return;
    name.value = "";
    error.value = null;
    await nextTick();
    input.value?.focus();
  },
);

function submit() {
  const trimmed = name.value.trim();
  if (!trimmed) {
    error.value = "Enter a folder name";
    return;
  }
  emit("create", trimmed);
  emit("close");
}

function onKey(e: KeyboardEvent) {
  // C127: window-level Escape with an open guard — an overlay @keydown
  // misses clicks that land on non-focusable copy (the hint text).
  if (!props.open) return;
  // Escape only — Enter belongs to the form: input Enter submits it, a
  // focused Create button clicks it, and the overlay keydown no longer
  // fires a second submit on top (#2140).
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
    data-testid="new-folder-dialog"
    @click.self="emit('close')"
  >
    <div class="dialog q-dialog-card" role="dialog" aria-modal="true" aria-label="New folder">
      <form @submit.prevent="submit">
        <h2>New folder</h2>
        <p class="hint">Group connections in the SERVERS tree.</p>
        <label class="field">
          <span>Name</span>
          <input
            ref="input"
            v-model="name"
            type="text"
            placeholder="e.g. Production"
            maxlength="64"
          />
        </label>
        <p v-if="error" class="err">{{ error }}</p>
        <footer>
          <QueryaButton
            variant="ghost"
            size="lg"
            type="button"
            @click="emit('close')"
          >
            Cancel
          </QueryaButton>
          <QueryaButton variant="primary" size="lg" type="submit">
            Create
          </QueryaButton>
        </footer>
      </form>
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
  width: min(360px, 92vw);
  padding: 18px 18px 14px;
}

h2 {
  margin: 0 0 4px;
  font-size: 16px;
  font-weight: 600;
}

.hint {
  margin: 0 0 14px;
  font-size: 12px;
  color: var(--q-muted-foreground);
}

.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
}

.field input {
  height: 32px;
  border-radius: var(--q-radius-control);
  border: 1px solid var(--q-border-strong);
  background: var(--q-sidebar-bg);
  color: var(--q-foreground);
  padding: 0 10px;
  font: inherit;
}

.err {
  margin: 8px 0 0;
  font-size: 12px;
  color: var(--q-destructive);
}

footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}

</style>
