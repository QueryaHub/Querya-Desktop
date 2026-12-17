<script setup lang="ts">
//! The insert/edit dialog — a document as Extended JSON, validated on save
//! (Flutter `mongo_add_document_dialog.dart` parity, #2090). The same form
//! serves both: the editor pre-fills it with the document's own EJSON, and
//! `$oid` / `$date` / `$binary` tags round-trip through
//! `Bson::try_from` on the Rust side.
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useFocusTrap } from "../useFocusTrap";
import QueryaButton from "../QueryaButton.vue";

const props = withDefaults(
  defineProps<{
    open: boolean;
    title: string;
    hint: string;
    initialText: string;
    submitLabel: string;
    /** A failed write, reported by the parent — the dialog stays open so
     * the typed text survives, so the error belongs here, not behind it. */
    error?: string | null;
  }>(),
  { error: null },
);

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef);
const emit = defineEmits<{ close: []; submit: [text: string] }>();

const text = ref("");
/** Inline validation error — the parent's write error rides `props.error`. */
const validationError = ref<string | null>(null);
/** Whichever error is live: the dialog's own validation wins while typing,
 * the parent's write error shows once it lands. */
const visibleError = computed(() => validationError.value ?? props.error);
const area = ref<HTMLTextAreaElement | null>(null);

/* Flutter `_onTextChanged` parity (#2090): a stale validation error clears
 * as soon as the text moves, so it cannot mask the parent's write error. */
watch(text, () => {
  if (validationError.value !== null) validationError.value = null;
});

watch(
  () => props.open,
  async (open) => {
    if (!open) return;
    text.value = props.initialText;
    validationError.value = null;
    await nextTick();
    area.value?.focus();
  },
);

function submit() {
  const trimmed = text.value.trim();
  if (!trimmed) {
    validationError.value = "Document cannot be empty";
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (e) {
    validationError.value = `Invalid EJSON syntax: ${e instanceof Error ? e.message : String(e)}`;
    return;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    validationError.value = "Document JSON must be an object";
    return;
  }
  validationError.value = null;
  emit("submit", trimmed);
}

function onKey(e: KeyboardEvent) {
  // C127 pattern: window-level Escape while open — an overlay keydown
  // misses clicks that land on non-focusable copy.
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
    data-testid="mongo-document-dialog"
    @click.self="emit('close')"
  >
    <div
      class="dialog q-dialog-card"
      role="dialog"
      aria-modal="true"
      :aria-label="props.title"
    >
      <form @submit.prevent="submit">
        <h2>{{ props.title }}</h2>
        <p class="hint">{{ props.hint }}</p>
        <label class="field">
          <span>Document (Extended JSON)</span>
          <textarea
            ref="area"
            v-model="text"
            rows="12"
            spellcheck="false"
            data-testid="mongo-document-text"
          />
        </label>
        <p v-if="visibleError" class="err" data-testid="mongo-document-error">
          {{ visibleError }}
        </p>
        <footer>
          <QueryaButton variant="ghost" size="lg" @click="emit('close')">
            Cancel
          </QueryaButton>
          <QueryaButton variant="primary" size="lg" type="submit">
            {{ props.submitLabel }}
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
  width: min(640px, 92vw);
  padding: 18px 18px 14px;
  /* Content-sized (#2629/ToSDialog pattern, #2636): the card hugs the
     form; a long document scrolls INSIDE this band instead of pushing
     the frame past a short window. */
  max-height: min(640px, 92vh);
  display: flex;
  flex-direction: column;
}

.dialog form {
  min-height: 0;
  overflow-y: auto;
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

.field textarea {
  min-height: 200px;
  resize: vertical;
  border-radius: var(--q-radius-control);
  border: 1px solid var(--q-border-strong);
  background: var(--q-sidebar-bg);
  color: var(--q-foreground);
  padding: 10px;
  font-family: var(--q-font-mono);
  font-size: 13px;
  line-height: 1.45;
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