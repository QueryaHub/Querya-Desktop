<script setup lang="ts">
import { computed, ref, watch, onMounted, onUnmounted } from "vue";
import { useFocusTrap } from "./useFocusTrap";
import QueryaButton from "./QueryaButton.vue";
import { useShellStatusStore } from "../stores/shellStatus";
import { cellText } from "./glide/gridCalc";
import {
  byteLength,
  detectCellKind,
  formatXml,
  hexBytePreview,
  minifyJson,
  prettyJson,
  type CellKind,
} from "./glide/cellInspector";

/**
 * #2086: the per-cell inspector — Flutter
 * `grid_cell_popover_inspector.dart` parity. Opens on a cell (Glide cell
 * activation: Space / Enter / double click) and shows a rich view of the
 * value instead of the grid's inline `JSON.stringify` fallback: formatted
 * JSON (with a Minify/Pretty toggle), indented XML, or a hex byte preview
 * for binary cells. Read-only here — the editable staging path is #2087's
 * `DmlPreviewDialog` territory.
 */
const props = defineProps<{
  open: boolean;
  columnName: string;
  rowIndex: number | null;
  value: unknown;
}>();

const emit = defineEmits<{ close: [] }>();

const overlayRef = ref<HTMLElement | null>(null);
useFocusTrap(() => props.open, overlayRef);

const text = computed(() => cellText(props.value));
const kind = computed(() => detectCellKind(text.value));

/** The JSON minify/pretty toggle — resets whenever a different cell opens. */
const minified = ref(false);
watch(
  () => [props.open, props.columnName, props.rowIndex, props.value],
  () => {
    minified.value = false;
    copied.value = false;
  },
);

const displayed = computed(() => {
  const t = text.value;
  switch (kind.value) {
    case "json":
      return minified.value ? minifyJson(t) : prettyJson(t);
    case "xml":
      return formatXml(t);
    case "binary":
      return hexBytePreview(t);
    default:
      return t;
  }
});

const stats = computed(() => {
  const t = displayed.value;
  const lines = t.length === 0 ? 0 : t.split("\n").length;
  return `${lines} ${lines === 1 ? "line" : "lines"} · ${t.length} chars · ${byteLength(t)} B`;
});

/* The Copy affordance (Flutter inspector footer) — the "Copied" indicator
   reverts after 2s, the ConfirmDialog pattern. */
const copied = ref(false);
let copyTimer: number | undefined;
async function onCopy() {
  try {
    await navigator.clipboard.writeText(displayed.value);
  } catch {
    // Denied permission (or a missing API) — the same voice
    // ConfirmDialog/DdlDialog use (#2471/#2533/#2565), instead of an
    // unhandled rejection (#2573); the reject does not light "Copied".
    useShellStatusStore().setError("Clipboard unavailable");
    return;
  }
  copied.value = true;
  window.clearTimeout(copyTimer);
  copyTimer = window.setTimeout(() => (copied.value = false), 2000);
}

function onKey(e: KeyboardEvent) {
  if (props.open && e.key === "Escape") {
    e.preventDefault();
    emit("close");
  }
}
onMounted(() => window.addEventListener("keydown", onKey, true));
onUnmounted(() => {
  window.removeEventListener("keydown", onKey, true);
  window.clearTimeout(copyTimer);
});

const KIND_LABEL: Record<CellKind, string> = {
  json: "JSON",
  xml: "XML",
  binary: "Binary",
  text: "Text",
};
</script>

<template>
  <Transition name="q-overlay">
  <div
    v-if="open"
    ref="overlayRef"
    class="overlay q-modal-scrim"
    data-testid="cell-inspector"
    @click.self="emit('close')"
  >
    <div
      class="dialog q-dialog-card"
      role="dialog"
      aria-modal="true"
      :aria-label="`Inspect ${columnName}`"
    >
      <header class="head">
        <h2 data-testid="inspector-title">
          Inspect {{ columnName
          }}<span v-if="rowIndex !== null"> (Row {{ rowIndex + 1 }})</span>
        </h2>
        <span class="kind" data-testid="inspector-kind">{{
          KIND_LABEL[kind]
        }}</span>
      </header>

      <pre class="body" data-testid="inspector-body">{{ displayed }}</pre>

      <footer>
        <span class="stats" data-testid="inspector-stats">{{ stats }}</span>
        <QueryaButton
          v-if="kind === 'json'"
          variant="ghost"
          size="sm"
          data-testid="inspector-minify"
          @click="minified = !minified"
        >
          {{ minified ? "Pretty" : "Minify" }}
        </QueryaButton>
        <QueryaButton
          variant="ghost"
          size="sm"
          :aria-label="copied ? 'Copied' : 'Copy value'"
          data-testid="inspector-copy"
          @click="onCopy"
        >
          {{ copied ? "Copied" : "Copy" }}
        </QueryaButton>
        <QueryaButton
          variant="secondary"
          size="sm"
          data-testid="inspector-close"
          @click="emit('close')"
        >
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
  width: min(560px, 92vw);
  max-height: 80vh;
  display: flex;
  flex-direction: column;
  padding: 18px 18px 14px;
}

.head {
  display: flex;
  align-items: center;
  gap: 8px;
}

h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.kind {
  flex: none;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--q-border);
  font-size: 10px;
  font-weight: 650;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  color: var(--q-muted-foreground);
}

.body {
  margin: 12px 0;
  padding: 10px 12px;
  flex: 1;
  min-height: 80px;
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
  align-items: center;
  gap: 8px;
}

.stats {
  flex: 1;
  font-size: 11px;
  color: var(--q-muted-foreground);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>