<script setup lang="ts">
//! Table view over find results — one row per document, `_id` first and the
//! rest sorted (Flutter `mongo_documents_table_view.dart` parity, #2090).
//! Cells go through `mongoCellText`, so a Binary, a regex and a Decimal read
//! the way the shell writes them instead of flattening to `[object Object]`.
import { computed, ref, watch } from "vue";
import {
  mongoCellText,
  mongoColumnTypeName,
  mongoColumns,
} from "./mongoValueDisplay";

const props = withDefaults(
  defineProps<{
    documents: Record<string, unknown>[];
    /** #2091: the MQL console's read-only grid hides the Edit/Delete row
     * actions — the explorer (#2090) keeps them. */
    actions?: boolean;
  }>(),
  { actions: true },
);

/** Own-key test: a parsed document carries Object.prototype in its chain. */
const has = (doc: Record<string, unknown>, key: string) =>
  Object.prototype.hasOwnProperty.call(doc, key);

/** Both actions carry the row INDEX: the shell owns the page, so it can
 * hand the editor the document's Extended-JSON text verbatim. */
const emit = defineEmits<{
  edit: [index: number];
  delete: [index: number];
}>();

const selected = ref<number | null>(null);

const columns = computed(() => mongoColumns(props.documents));
const columnTypes = computed(() =>
  columns.value.map((column) =>
    mongoColumnTypeName(
      props.documents
        .map((doc) => (has(doc, column) ? doc[column] : undefined))
        .filter((value) => value !== undefined),
    ),
  ),
);
const rows = computed(() =>
  props.documents.map((doc) =>
    columns.value.map((column) =>
      mongoCellText(has(doc, column) ? doc[column] : undefined, has(doc, column)),
    ),
  ),
);

const selectedDoc = computed(() =>
  selected.value === null ? null : (props.documents[selected.value] ?? null),
);
/** Edit/Delete key the document by `_id`; a document without one has no
 * key-addressed action (an empty filter would hit an arbitrary row). */
const keyed = computed(
  () => selectedDoc.value !== null && selectedDoc.value._id !== undefined,
);

/* A refresh (a new page, an edit) invalidates the selection when the row it
 * pointed at is gone — Flutter didUpdateWidget parity. */
watch(
  () => props.documents,
  (docs) => {
    if (selected.value !== null && selected.value >= docs.length) {
      selected.value = null;
    }
  },
);

function selectRow(index: number) {
  selected.value = selected.value === index ? null : index;
}
</script>

<template>
  <div class="table-pane" data-testid="mongo-table">
    <div class="rowbar" data-testid="mongo-table-rowbar">
      <template v-if="selectedDoc">
        <span class="sel" data-testid="mongo-table-selected">
          Row {{ (selected ?? 0) + 1 }} selected
          <span v-if="selectedDoc._id !== undefined" class="muted">
            ({{ mongoCellText(selectedDoc._id) }})
          </span>
        </span>
        <template v-if="actions && keyed">
          <button
            type="button"
            class="act"
            data-testid="mongo-table-edit"
            @click="emit('edit', selected ?? 0)"
          >
            Edit
          </button>
          <button
            type="button"
            class="act destructive"
            data-testid="mongo-table-delete"
            @click="emit('delete', selected ?? 0)"
          >
            Delete
          </button>
        </template>
        <span v-else-if="actions" class="muted">
          No `_id` — the document has no key
        </span>
      </template>
      <span v-else class="muted">
        {{ documents.length }} row{{ documents.length === 1 ? "" : "s" }} ·
        click a row to select it
      </span>
    </div>

    <div class="scroller">
      <table class="grid" data-testid="mongo-documents-table">
        <thead>
          <tr>
            <th
              v-for="(column, i) in columns"
              :key="column"
              :title="columnTypes[i] || undefined"
              :data-testid="`mongo-col-${column}`"
            >
              {{ column }}
            </th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="(row, rowIndex) in rows"
            :key="rowIndex"
            :class="{ selected: selected === rowIndex }"
            :data-testid="`mongo-row-${rowIndex}`"
            tabindex="0"
            :aria-selected="selected === rowIndex"
            @click="selectRow(rowIndex)"
            @keydown.enter.prevent="selectRow(rowIndex)"
            @keydown.space.prevent="selectRow(rowIndex)"
          >
            <td v-for="(cell, col) in row" :key="col">{{ cell }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.table-pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1;
  border: 1px solid var(--q-border-strong);
  border-radius: var(--q-radius-md);
  overflow: hidden;
}

.rowbar {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 32px;
  padding: 0 12px;
  font-size: 13px;
  border-bottom: 1px solid var(--q-border);
  background: color-mix(in srgb, var(--q-surface) 92%, var(--q-foreground) 8%);
}

.sel {
  margin-right: auto;
}

.act.destructive {
  color: var(--q-danger);
}

.act {
  font: inherit;
  font-size: 12px;
  padding: 3px 10px;
  border-radius: var(--q-radius-control);
  border: 1px solid var(--q-border-strong);
  background: var(--q-surface);
  color: var(--q-foreground);
  cursor: pointer;
}

.scroller {
  overflow: auto;
  min-height: 0;
}

.grid {
  border-collapse: collapse;
  font-family: var(--q-font-mono);
  font-size: 12px;
  width: max-content;
  min-width: 100%;
}

.grid th,
.grid td {
  text-align: left;
  padding: 5px 10px;
  /* Table rules ride the hairline step (#2635); zebra stays a fill. */
  border-bottom: 1px solid var(--q-border-hairline);
  white-space: nowrap;
  max-width: 512px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.grid th {
  position: sticky;
  top: 0;
  background: var(--q-surface);
  font-weight: 600;
  cursor: help;
}

.grid tbody tr {
  cursor: pointer;
}

.grid tbody tr:hover {
  background: var(--q-tree-row-hover);
}

.grid tbody tr:focus-visible {
  outline: var(--q-focus-ring);
  outline-offset: -2px;
}

.grid tbody tr.selected {
  background: var(--q-tree-row-selected);
  box-shadow: inset 2px 0 0 var(--q-tree-row-selected-border);
}

.muted {
  color: color-mix(in srgb, var(--q-foreground) 60%, transparent);
}
</style>