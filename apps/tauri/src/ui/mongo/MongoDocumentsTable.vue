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

const props = defineProps<{ documents: Record<string, unknown>[] }>();
const emit = defineEmits<{
  edit: [doc: Record<string, unknown>];
  delete: [doc: Record<string, unknown>];
}>();

const selected = ref<number | null>(null);

const columns = computed(() => mongoColumns(props.documents));
const columnTypes = computed(() =>
  columns.value.map((column) =>
    mongoColumnTypeName(
      props.documents.map((doc) => doc[column]).filter((v) => v !== undefined),
    ),
  ),
);
const rows = computed(() =>
  props.documents.map((doc) =>
    columns.value.map((column) => mongoCellText(doc[column], column in doc)),
  ),
);

const selectedDoc = computed(() =>
  selected.value === null ? null : (props.documents[selected.value] ?? null),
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
        <button
          type="button"
          class="act"
          data-testid="mongo-table-edit"
          @click="emit('edit', selectedDoc)"
        >
          Edit
        </button>
        <button
          type="button"
          class="act destructive"
          data-testid="mongo-table-delete"
          @click="emit('delete', selectedDoc)"
        >
          Delete
        </button>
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
  border: 1px solid var(--q-border);
  border-radius: 8px;
  overflow: hidden;
}

.rowbar {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-height: 32px;
  padding: 0 0.75rem;
  font-size: 0.8rem;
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
  font-size: 0.78rem;
  padding: 0.2rem 0.6rem;
  border-radius: 6px;
  border: 1px solid var(--q-border);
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
  font-size: 0.78rem;
  width: max-content;
  min-width: 100%;
}

.grid th,
.grid td {
  text-align: left;
  padding: 0.3rem 0.6rem;
  border-bottom: 1px solid var(--q-border);
  white-space: nowrap;
  max-width: 32rem;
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
  outline: 2px solid var(--q-primary);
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