<script setup lang="ts">
//! #2092: the create-index dialog — field/direction rows (compound via
//! Add Field), unique/sparse flags, TTL seconds and an optional custom
//! name (Flutter `mongo_create_index_dialog.dart` parity). The keys JSON
//! is built in the rows' order: the compound index must index the fields
//! in the order the user added them.
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useFocusTrap } from "../useFocusTrap";
import QueryaButton from "../QueryaButton.vue";

const props = withDefaults(
  defineProps<{
    open: boolean;
    collection: string;
    /** A failed write, reported by the parent — the dialog stays open so
     * the typed rows survive. */
    error?: string | null;
  }>(),
  { error: null },
);

const emit = defineEmits<{
  close: [];
  submit: [payload: {
    keysJson: string;
    name: string | null;
    unique: boolean;
    sparse: boolean;
    expireAfterSeconds: number | null;
  }];
}>();

type Direction = "1" | "-1" | "text" | "2dsphere";
type FieldRow = { field: string; direction: Direction };

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef);

const rows = ref<FieldRow[]>([{ field: "", direction: "1" }]);
const unique = ref(false);
const sparse = ref(false);
const ttl = ref("");
const name = ref("");
const validationError = ref<string | null>(null);
const firstInput = ref<HTMLInputElement | null>(null);

const visibleError = computed(
  () => validationError.value ?? props.error,
);

/** The dialog's own preview of the computed index name — the server
 * derives `field_1_field2_1` when the name box stays empty. */
const computedName = computed(() => {
  const custom = name.value.trim();
  if (custom) return custom;
  const parts = rows.value
    .filter((r) => r.field.trim())
    .map((r) => `${r.field.trim()}_${r.direction}`);
  return parts.length ? parts.join("_") : "new_index";
});

watch(
  () => props.open,
  async (open) => {
    if (!open) return;
    rows.value = [{ field: "", direction: "1" }];
    unique.value = false;
    sparse.value = false;
    ttl.value = "";
    name.value = "";
    validationError.value = null;
    await nextTick();
    firstInput.value?.focus();
  },
);

function addField() {
  rows.value.push({ field: "", direction: "1" });
}

function removeField(index: number) {
  if (rows.value.length > 1) rows.value.splice(index, 1);
}

function submit() {
  const seen = new Set<string>();
  // The keys JSON is serialized from the ROWS, not through a plain
  // object: JS reorders integer-like keys ("2", "10") ahead of the rest,
  // and a compound index is order-sensitive.
  const parts: string[] = [];
  for (const row of rows.value) {
    const field = row.field.trim();
    if (!field) {
      validationError.value = "All field names must be specified";
      return;
    }
    if (seen.has(field)) {
      validationError.value = `Duplicate field: ${field}`;
      return;
    }
    seen.add(field);
    const direction =
      row.direction === "text" || row.direction === "2dsphere"
        ? JSON.stringify(row.direction)
        : row.direction; // "1" / "-1" — JSON number literals.
    parts.push(`${JSON.stringify(field)}:${direction}`);
  }
  const keysJson = `{${parts.join(",")}}`;
  let expireAfterSeconds: number | null = null;
  const ttlText = ttl.value.trim();
  if (ttlText) {
    const parsed = Number(ttlText);
    if (!Number.isInteger(parsed) || parsed < 0) {
      validationError.value = "TTL must be a positive integer in seconds";
      return;
    }
    expireAfterSeconds = parsed;
  }
  validationError.value = null;
  emit("submit", {
    keysJson,
    name: name.value.trim() || null,
    unique: unique.value,
    sparse: sparse.value,
    expireAfterSeconds,
  });
}

function onKey(e: KeyboardEvent) {
  // C127 pattern: window-level Escape while open.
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
    data-testid="mongo-create-index-dialog"
    @click.self="emit('close')"
  >
    <div
      class="dialog q-dialog-card"
      role="dialog"
      aria-modal="true"
      aria-label="Create Index"
    >
      <form @submit.prevent="submit">
        <h2>Create Index</h2>
        <p class="hint">Collection: {{ props.collection }}</p>

        <span class="section">Index keys</span>
        <div
          v-for="(row, index) in rows"
          :key="index"
          class="key-row"
          :data-testid="`mongo-index-key-row-${index}`"
        >
          <input
            :ref="index === 0 ? (el) => (firstInput = el as HTMLInputElement) : undefined"
            v-model="row.field"
            type="text"
            spellcheck="false"
            placeholder="Field name (e.g. email)"
            :data-testid="`mongo-index-field-${index}`"
          />
          <select v-model="row.direction" class="q-select" :data-testid="`mongo-index-direction-${index}`">
            <option value="1">1 (Asc)</option>
            <option value="-1">-1 (Desc)</option>
            <option value="text">text</option>
            <option value="2dsphere">2dsphere</option>
          </select>
          <button
            v-if="rows.length > 1"
            type="button"
            class="remove"
            :data-testid="`mongo-index-remove-${index}`"
            @click="removeField(index)"
          >
            ×
          </button>
        </div>
        <QueryaButton
          variant="ghost"
          size="sm"
          data-testid="mongo-index-add-field"
          @click="addField"
        >
          Add Field (Compound)
        </QueryaButton>

        <div class="options">
          <label>
            <input v-model="unique" type="checkbox" data-testid="mongo-index-unique" />
            Unique
          </label>
          <label>
            <input v-model="sparse" type="checkbox" data-testid="mongo-index-sparse" />
            Sparse
          </label>
        </div>

        <label class="field">
          <span>TTL: expire after seconds (optional)</span>
          <input
            v-model="ttl"
            type="number"
            min="0"
            data-testid="mongo-index-ttl"
            placeholder="e.g. 86400 (24 hours)"
          />
        </label>
        <label class="field">
          <span>Index name (optional)</span>
          <input
            v-model="name"
            type="text"
            spellcheck="false"
            data-testid="mongo-index-name"
            :placeholder="computedName"
          />
        </label>

        <p v-if="visibleError" class="err" data-testid="mongo-create-index-error">
          {{ visibleError }}
        </p>
        <footer>
          <QueryaButton variant="ghost" size="lg" @click="emit('close')">
            Cancel
          </QueryaButton>
          <QueryaButton variant="primary" size="lg" type="submit">
            Create Index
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
  width: min(540px, 92vw);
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

.section {
  display: block;
  margin-bottom: 6px;
  font-size: 12px;
  font-weight: 600;
}

.key-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}

.key-row input[type="text"] {
  flex: 1;
}

.key-row input {
  font: inherit;
  font-size: 13px;
  color: var(--q-foreground);
  background: var(--q-sidebar-bg);
  border: 1px solid var(--q-border-strong);
  border-radius: var(--q-radius-control);
  padding: 6px 8px;
}

/* Material (glass card + chevron) rides .q-select (#2660). */
.key-row select {
  font: inherit;
  font-size: 13px;
  padding: 6px 24px 6px 8px;
}

.remove {
  border: none;
  background: transparent;
  color: var(--q-muted-foreground);
  font-size: 16px;
  cursor: pointer;
  padding: 2px 6px;
}

.options {
  display: flex;
  gap: 16px;
  margin: 10px 0;
  font-size: 13px;
}

.options label {
  display: flex;
  align-items: center;
  gap: 6px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 10px;
  font-size: 12px;
}

.field input {
  font: inherit;
  font-size: 13px;
  color: var(--q-foreground);
  background: var(--q-sidebar-bg);
  border: 1px solid var(--q-border-strong);
  border-radius: var(--q-radius-control);
  padding: 6px 8px;
}

.err {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--q-destructive);
}

footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 12px;
}
</style>