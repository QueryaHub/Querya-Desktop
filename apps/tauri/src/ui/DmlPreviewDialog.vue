<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from "vue";
import { useFocusTrap } from "./useFocusTrap";
import QueryaButton from "./QueryaButton.vue";
import { QueryaIcon } from "./icons";
import type { StagingPreview } from "../api/staging";
import { useShellStatusStore } from "../stores/shellStatus";

/**
 * The DML preview dialog (#2087) — the Flutter dml_preview_dialog.dart
 * parity: target/dialect badges, the UPDATE/INSERT/DELETE breakdown, the
 * no-PK warning, the transaction script and the atomic-apply notice.
 *
 * The one deliberate divergence: Flutter's script block is a
 * SelectableText — here it is an EDITABLE textarea, and Apply applies the
 * edited statements (the done-when's «editable/confirmable»).
 */
const props = defineProps<{
  open: boolean;
  plan: StagingPreview | null;
  /** The last apply's failure — the dialog stays open with it. */
  error: string | null;
  applying: boolean;
}>();

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef);
const emit = defineEmits<{
  apply: [script: string];
  cancel: [];
}>();

const script = ref("");
// A fresh request re-arms the editor with the generated script.
watch(
  () => props.plan,
  (plan) => {
    if (plan) script.value = plan.transactionSql;
  },
  { immediate: true },
);

const dialectName = computed(() => {
  switch (props.plan?.dialect) {
    case "postgres":
      return "PostgreSQL";
    case "mysql":
      return "MySQL";
    case "sqlite":
      return "SQLite";
    default:
      return "";
  }
});

const tableLabel = computed(() => {
  const p = props.plan;
  if (!p) return "";
  return p.schema ? `${p.schema}.${p.tableName}` : p.tableName;
});

function count(type: "update" | "insert" | "delete"): number {
  return props.plan?.statements.filter((s) => s.mutationType === type).length ?? 0;
}

const updateCount = computed(() => count("update"));
const insertCount = computed(() => count("insert"));
const deleteCount = computed(() => count("delete"));

/* Flutter's banner: a plan without a PK whose statements UPDATE/DELETE
   compares all columns in its WHERE clauses. */
const noPkWarning = computed(
  () =>
    props.plan != null &&
    !props.plan.hasPrimaryKey &&
    (updateCount.value > 0 || deleteCount.value > 0),
);

/* The Copy-SQL affordance (Flutter parity) — the "Copied" indicator
   reverts after 2s (ConfirmDialog/DdlDialog pattern). */
const copied = ref(false);
let copyTimer: number | undefined;

async function onCopy() {
  try {
    await navigator.clipboard.writeText(script.value);
  } catch {
    // Denied permission — the same voice ConfirmDialog/DdlDialog use
    // (#2471/#2533), instead of an unhandled rejection (#2552).
    useShellStatusStore().setError("Clipboard unavailable");
    return;
  }
  copied.value = true;
  window.clearTimeout(copyTimer);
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

/** #2538: no-op while an apply is in flight — cancelling mid-apply would
 * detach the dialog from the running continuation. */
function onCancel() {
  if (props.applying) return;
  emit("cancel");
}

function onKey(e: KeyboardEvent) {
  if (!props.open) return;
  if (e.key === "Escape") {
    e.preventDefault();
    onCancel();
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
    v-if="open && plan"
    ref="overlayRef"
    class="overlay q-modal-scrim"
    data-testid="dml-preview-dialog"
    @click.self="onCancel"
  >
    <div
      class="dialog q-dialog-card"
      role="dialog"
      aria-modal="true"
      aria-label="Confirm Data Changes"
    >
      <header class="head">
        <QueryaIcon name="save" :size="20" class="head-icon" />
        <div>
          <h2>Confirm Data Changes</h2>
          <p class="sub">
            Review pending SQL mutations before applying them to the database.
          </p>
        </div>
      </header>

      <div class="badges">
        <span class="badge table" data-testid="dml-preview-table-badge">
          <QueryaIcon name="tableChartOutlined" :size="14" />
          {{ tableLabel }}
        </span>
        <span class="badge dialect">{{ dialectName }}</span>
        <span v-if="updateCount" class="pill update">{{ updateCount }} UPDATE</span>
        <span v-if="insertCount" class="pill insert">{{ insertCount }} INSERT</span>
        <span v-if="deleteCount" class="pill delete">{{ deleteCount }} DELETE</span>
      </div>

      <div v-if="noPkWarning" class="pk-warning" role="note">
        No Primary Key detected. WHERE clauses compare all columns (identical
        duplicate rows will be modified together).
      </div>

      <div class="script-head">
        <span class="eyebrow">Transaction script</span>
        <QueryaButton
          variant="ghost"
          size="sm"
          :aria-label="copied ? 'Copied' : 'Copy SQL'"
          :title="copied ? 'Copied' : 'Copy SQL'"
          data-testid="dml-preview-copy"
          @click="onCopy"
        >
          {{ copied ? "Copied" : "Copy SQL" }}
        </QueryaButton>
      </div>

      <!-- The divergence from Flutter: editable. Apply ships the EDITED
           statements; an apply failure lands in .error and keeps the
           dialog open (the buffer keeps its edits). -->
      <textarea
        v-model="script"
        class="script"
        rows="12"
        spellcheck="false"
        aria-label="Transaction script"
        data-testid="dml-preview-sql"
      />

      <p v-if="error" class="error" role="alert" data-testid="dml-preview-error">
        {{ error }}
      </p>

      <p class="atomic">
        <QueryaIcon name="info" :size="15" />
        All mutations will be executed atomically in a single transaction.
      </p>

      <footer>
        <QueryaButton
          variant="ghost"
          size="lg"
          type="button"
          data-testid="dml-preview-cancel"
          @click="onCancel"
        >
          Cancel
        </QueryaButton>
        <QueryaButton
          variant="primary"
          size="lg"
          type="button"
          :loading="applying"
          data-testid="dml-preview-apply"
          @click="emit('apply', script)"
        >
          Apply Changes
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

.head {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-bottom: 12px;
}

.head-icon {
  color: var(--q-primary);
  flex-shrink: 0;
  margin-top: 1px;
}

h2 {
  margin: 0 0 2px;
  font-size: 16px;
  font-weight: 600;
}

.sub {
  margin: 0;
  font-size: 12px;
  color: var(--q-muted-foreground);
}

.badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
}

.badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: var(--q-radius-control);
  font-size: 12px;
  font-weight: 600;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.badge.table {
  background: color-mix(in srgb, var(--q-foreground) 8%, transparent);
  color: var(--q-foreground);
}

.badge.dialect {
  background: color-mix(in srgb, var(--q-primary) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--q-primary) 30%, transparent);
  color: var(--q-primary);
}

.pill {
  padding: 3px 8px;
  border-radius: var(--q-radius-control);
  font-size: 11px;
  font-weight: 600;
}

.pill.update {
  background: color-mix(in srgb, var(--q-warning) 15%, transparent);
  border: 1px solid color-mix(in srgb, var(--q-warning) 40%, transparent);
  color: var(--q-warning);
}

.pill.insert {
  background: color-mix(in srgb, var(--q-success) 15%, transparent);
  border: 1px solid color-mix(in srgb, var(--q-success) 40%, transparent);
  color: var(--q-success);
}

.pill.delete {
  background: color-mix(in srgb, var(--q-danger) 15%, transparent);
  border: 1px solid color-mix(in srgb, var(--q-danger) 40%, transparent);
  color: var(--q-danger);
}

.pk-warning {
  padding: 6px 10px;
  border-radius: var(--q-radius-control);
  background: color-mix(in srgb, var(--q-warning) 10%, transparent);
  border: 1px solid color-mix(in srgb, var(--q-warning) 40%, transparent);
  color: var(--q-muted-foreground);
  font-size: 11px;
  line-height: 1.45;
  margin-bottom: 10px;
}

.script-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.eyebrow {
  font-size: 10px;
  font-weight: 650;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--q-muted-foreground);
}

.script {
  width: 100%;
  box-sizing: border-box;
  padding: 12px;
  border-radius: var(--q-radius-md);
  border: 1px solid var(--q-border-strong);
  background: var(--q-canvas);
  color: var(--q-foreground);
  font-family: var(--q-font-mono);
  font-size: 12.5px;
  line-height: 1.45;
  resize: vertical;
}

.script:focus-visible {
  outline: var(--q-focus-ring);
  outline-offset: -1px;
}

.error {
  margin: 8px 0 0;
  font-size: 12px;
  color: var(--q-danger);
}

.atomic {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 12px 0 0;
  padding: 8px 10px;
  border-radius: var(--q-radius-control);
  background: color-mix(in srgb, var(--q-foreground) 4%, transparent);
  color: var(--q-muted-foreground);
  font-size: 11.5px;
}

footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}
</style>