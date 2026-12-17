<script setup lang="ts">
/**
 * The ERD editor's text dialogs (#2093): a group's name + note, a note's
 * text, a view's name — the showErdGroupDialog / showErdNoteDialog /
 * showErdViewNameDialog parity, one component behind a fields list. The
 * overlay pattern is NewFolderDialog's (scrim, focus trap, window-level
 * Escape, C127).
 */
import { nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useFocusTrap } from "../useFocusTrap";
import QueryaButton from "../QueryaButton.vue";

export type ErdPromptField = {
  key: string;
  label: string;
  placeholder?: string;
  multiline?: boolean;
  value?: string;
};

const props = defineProps<{
  open: boolean;
  title: string;
  action: string;
  hint?: string;
  fields: ErdPromptField[];
}>();

const emit = defineEmits<{
  close: [];
  submit: [values: Record<string, string>];
}>();

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef);

const values = ref<Record<string, string>>({});
const inputs = ref<Record<string, HTMLInputElement | HTMLTextAreaElement | null>>({});

watch(
  () => props.open,
  async (v) => {
    if (!v) return;
    const next: Record<string, string> = {};
    for (const f of props.fields) next[f.key] = f.value ?? "";
    values.value = next;
    await nextTick();
    inputs.value[props.fields[0]?.key ?? ""]?.focus();
  },
  { immediate: true },
);

/** The submit is disabled while the first field is blank — the group
 * dialog's `name.trim().isEmpty` gate, generalized. */
function canSubmit(): boolean {
  const first = props.fields[0];
  return first != null && (values.value[first.key] ?? "").trim().length > 0;
}

function submit() {
  if (!canSubmit()) return;
  emit("submit", { ...values.value });
  emit("close");
}

function onKey(e: KeyboardEvent) {
  if (!props.open || e.key !== "Escape") return;
  e.preventDefault();
  emit("close");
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
    data-testid="erd-prompt-dialog"
    @click.self="emit('close')"
  >
    <div class="dialog q-dialog-card" role="dialog" aria-modal="true" :aria-label="title">
      <form @submit.prevent="submit">
        <h2 class="q-dialog-title">{{ title }}</h2>
        <p v-if="hint" class="hint">{{ hint }}</p>
        <label v-for="f in fields" :key="f.key" class="field">
          <span>{{ f.label }}</span>
          <textarea
            v-if="f.multiline"
            :ref="(el) => (inputs[f.key] = el as HTMLTextAreaElement | null)"
            v-model="values[f.key]"
            :placeholder="f.placeholder"
            rows="4"
          />
          <input
            v-else
            :ref="(el) => (inputs[f.key] = el as HTMLInputElement | null)"
            v-model="values[f.key]"
            type="text"
            :placeholder="f.placeholder"
            maxlength="200"
          />
        </label>
        <footer>
          <QueryaButton type="button" @click="emit('close')">Cancel</QueryaButton>
          <QueryaButton
            variant="primary"
            type="submit"
            :disabled="!canSubmit()"
            :label="action"
            :data-testid="'erd-prompt-submit'"
            @click="submit"
          />
        </footer>
      </form>
    </div>
  </div>
  </Transition>
</template>

<style scoped>
/* The overlay chrome base (#2310): only the deltas here, like
   NewFolderDialog. */
.overlay {
  z-index: var(--q-z-dialog);
  place-items: center;
}

.dialog {
  width: min(440px, 92vw);
  max-height: calc(100vh - 96px);
  overflow: auto;
  padding: 18px 18px 14px;
}

form > h2 {
  margin: 0 0 4px;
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
  margin-bottom: 10px;
  font-size: 12px;
  color: var(--q-muted-foreground);
}

.field input,
.field textarea {
  font: inherit;
  font-size: 13px;
  color: var(--q-foreground);
  background: var(--q-sidebar-bg);
  border: 1px solid var(--q-border-strong);
  border-radius: var(--q-radius-control);
  padding: 6px 10px;
  resize: vertical;
}

.field input:focus,
.field textarea:focus {
  outline: none;
  border-color: var(--q-primary);
}

footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 8px;
}
</style>