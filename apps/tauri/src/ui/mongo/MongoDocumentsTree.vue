<script setup lang="ts">
//! Tree view over find results — one foldable outline of every document,
//! each leaf carrying its BSON type chip (Flutter
//! `mongo_document_tree_view.dart` parity, #2090). The rows come from
//! `mongoTreeRows`, so folding is a Set of ids and the component owns no
//! recursion.
import { computed, ref, watch } from "vue";
import { mongoTreeRows, type MongoTreeRow } from "./mongoTreeRows";

const props = defineProps<{ documents: Record<string, unknown>[] }>();
/** Both actions carry the document INDEX — the shell owns the page and
 * hands the editor the document's Extended-JSON text verbatim. */
const emit = defineEmits<{
  edit: [index: number];
  delete: [index: number];
}>();

/** Every root document starts expanded (Flutter `doc_$i`). */
const expanded = ref<Set<string>>(new Set());
const selected = ref<string | null>(null);

function syncRoots() {
  expanded.value = new Set(
    props.documents.map((_doc, i) => `doc_${i}`),
  );
}
syncRoots();
watch(() => props.documents, syncRoots);

const rows = computed(() => mongoTreeRows(props.documents, expanded.value));

function toggle(row: MongoTreeRow) {
  const next = new Set(expanded.value);
  if (next.has(row.id)) next.delete(row.id);
  else next.add(row.id);
  expanded.value = next;
  selected.value = row.id;
}

/** Edit/Delete key the document by `_id`; without one there is no
 * key-addressed action (an empty filter would hit an arbitrary document). */
function keyed(docIndex: number): boolean {
  return props.documents[docIndex]?._id !== undefined;
}
</script>

<template>
  <div class="tree-pane" data-testid="mongo-tree">
    <ul class="tree">
      <li v-for="row in rows" :key="row.id" :data-testid="`mongo-tree-${row.id}`">
        <button
          type="button"
          class="node"
          :class="{ selected: selected === row.id }"
          :style="{ paddingLeft: `${0.5 + row.depth * 1.1}rem` }"
          @click="toggle(row)"
        >
          <span v-if="row.branch" class="twisty" aria-hidden="true">
            {{ expanded.has(row.id) ? "▾" : "▸" }}
          </span>
          <span v-else class="twisty leaf" aria-hidden="true">·</span>
          <span class="key">{{ row.label }}</span>
          <template v-if="!row.branch">
            <span class="sep">:</span>
            <span class="value">{{ row.text }}</span>
            <span class="chip">{{ row.chip }}</span>
          </template>
        </button>
        <template v-if="row.branch && row.depth === 0 && keyed(row.docIndex)">
          <button
            type="button"
            class="edit"
            :data-testid="`mongo-tree-edit-${row.docIndex}`"
            @click="emit('edit', row.docIndex)"
          >
            Edit
          </button>
          <button
            type="button"
            class="edit destructive"
            :data-testid="`mongo-tree-delete-${row.docIndex}`"
            @click="emit('delete', row.docIndex)"
          >
            Delete
          </button>
        </template>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.tree-pane {
  flex: 1;
  min-height: 0;
  overflow: auto;
  border: 1px solid var(--q-border);
  border-radius: var(--q-radius-md);
  padding: 6px 0;
}

.tree {
  list-style: none;
  margin: 0;
  padding: 0;
}

li {
  display: flex;
  align-items: center;
  gap: 4px;
}

.node {
  flex: 1;
  display: flex;
  align-items: baseline;
  gap: 6px;
  width: 100%;
  text-align: left;
  border: none;
  background: transparent;
  color: var(--q-foreground);
  font: inherit;
  font-family: var(--q-font-mono);
  font-size: 12px;
  padding: 2px 8px;
  cursor: pointer;
}

.node:hover {
  background: var(--q-tree-row-hover);
}

.node.selected {
  background: var(--q-tree-row-selected);
}

.twisty {
  width: 13px;
  color: color-mix(in srgb, var(--q-foreground) 55%, transparent);
}

.key {
  font-weight: 600;
}

.sep {
  color: color-mix(in srgb, var(--q-foreground) 55%, transparent);
}

.value {
  word-break: break-all;
}

.chip {
  font-size: 10px;
  padding: 0 5px;
  border-radius: 999px;
  border: 1px solid var(--q-border);
  color: color-mix(in srgb, var(--q-foreground) 70%, transparent);
}

.edit.destructive {
  color: var(--q-danger);
}

.edit {
  font: inherit;
  font-size: 12px;
  padding: 2px 8px;
  margin-right: 8px;
  border-radius: var(--q-radius-control);
  /* Kit secondary glass recipe (#2726) — flat-outline retired. */
  border: 1px solid var(--q-border-hairline);
  background: var(--q-glass-bg);
  box-shadow: var(--q-vibrancy-edge);
  color: var(--q-foreground);
  cursor: pointer;
}

.edit:hover {
  background: var(--q-glass-bg-strong);
}
</style>