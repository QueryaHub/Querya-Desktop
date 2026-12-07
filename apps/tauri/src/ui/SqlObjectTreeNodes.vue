<script setup lang="ts">
import {
  isPgSchemaToolFolder,
  type SelectedObject,
} from "../stores/shellNav";
import type { TreeUiNode } from "../stores/objectTree";
import { QueryaIcon, iconForObjectNode } from "./icons";

defineProps<{
  nodes: TreeUiNode[];
  connectionId: string;
  selectedObject: SelectedObject | null;
  depth: number;
}>();

const emit = defineEmits<{
  toggle: [node: TreeUiNode, e: MouseEvent];
  selectRelation: [node: TreeUiNode];
}>();

function isRelation(
  kind: TreeUiNode["kind"],
): kind is "table" | "view" | "materialized_view" {
  return kind === "table" || kind === "view" || kind === "materialized_view";
}

function isSelectable(node: TreeUiNode): boolean {
  if (isRelation(node.kind)) return true;
  if (
    node.kind === "function" ||
    node.kind === "sequence" ||
    node.kind === "index" ||
    node.kind === "trigger" ||
    node.kind === "type"
  ) {
    return true;
  }
  return isPgSchemaToolFolder(node);
}

/** Every focusable row button inside the whole tree (root + nested) —
 * arrow navigation walks this DOM-order list from any depth (#2142). */
function treeFocusables(li: HTMLElement): HTMLElement[] {
  const tree = li.closest(".tree");
  if (!tree) return [];
  return Array.from(tree.querySelectorAll<HTMLElement>(".node-main:not([disabled])"));
}

function onNodeKey(e: KeyboardEvent, node: TreeUiNode) {
  const li = e.currentTarget as HTMLElement;
  // Keydown bubbles and every ancestor li carries this handler: the
  // deepest li owns the press, ancestors bail — otherwise one ArrowDown
  // walks the focus list twice (#2142 review).
  if (li.querySelector(".kids")?.contains(e.target as Node)) return;
  const focusables = treeFocusables(li);
  if (!focusables.length) return;
  const active = document.activeElement as HTMLElement | null;
  const idx = active ? focusables.indexOf(active) : -1;
  const chev = li.querySelector<HTMLElement>(".chev.sm");
  switch (e.key) {
    case "ArrowDown":
      e.preventDefault();
      focusables[Math.min(idx + 1, focusables.length - 1)]?.focus();
      break;
    case "ArrowUp":
      e.preventDefault();
      focusables[Math.max(idx - 1, 0)]?.focus();
      break;
    case "ArrowRight":
      if (!node.expandable) break;
      e.preventDefault();
      if (!node.expanded) {
        chev?.click();
      } else if (idx >= 0 && idx + 1 < focusables.length) {
        focusables[idx + 1]!.focus();
      }
      break;
    case "ArrowLeft":
      e.preventDefault();
      if (node.expandable && node.expanded) {
        chev?.click();
      } else if (idx > 0) {
        focusables[idx - 1]!.focus();
      }
      break;
    case "Home":
      e.preventDefault();
      focusables[0]?.focus();
      break;
    case "End":
      e.preventDefault();
      focusables[focusables.length - 1]?.focus();
      break;
  }
}

function isSelected(
  node: TreeUiNode,
  connectionId: string,
  selected: SelectedObject | null,
): boolean {
  if (!selected || selected.connectionId !== connectionId) return false;
  if (selected.objectId) return selected.objectId === node.id;
  return (
    isRelation(node.kind) &&
    selected.name === node.name &&
    selected.kind === node.kind
  );
}
</script>

<template>
  <li
    v-for="node in nodes"
    :key="node.id"
    class="node"
    role="treeitem"
    :aria-level="depth + 1"
    :aria-expanded="node.expandable ? node.expanded : undefined"
    :aria-selected="isSelected(node, connectionId, selectedObject) || undefined"
    :style="{ '--depth': depth }"
    @keydown="onNodeKey($event, node)"
  >
    <div
      class="node-row"
      :class="{
        selected: isSelected(node, connectionId, selectedObject),
        column: node.kind === 'column',
      }"
    >
      <button
        v-if="node.expandable"
        type="button"
        class="chev sm"
        :aria-expanded="node.expanded"
        :aria-label="`${node.expanded ? 'Collapse' : 'Expand'} ${node.name}`"
        @click="emit('toggle', node, $event)"
      >
        <QueryaIcon
          :name="node.expanded ? 'chevronDown' : 'chevronRight'"
          :size="12"
        />
      </button>
      <span v-else class="chev-spacer" />
      <button
        type="button"
        class="node-main"
        :disabled="!isSelectable(node)"
        @click="isSelectable(node) && emit('selectRelation', node)"
      >
        <QueryaIcon
          class="glyph"
          :name="iconForObjectNode(node.kind, node.name)"
          :size="13"
        />
        <span class="name">{{ node.name }}</span>
        <span class="kind">{{ node.kind }}</span>
      </button>
    </div>
    <ul v-if="node.expanded" class="kids" role="group">
      <li v-if="node.children.s === 'loading'" class="col muted">Loading…</li>
      <li v-else-if="node.children.s === 'error'" class="col err">
        {{ node.children.message }}
      </li>
      <SqlObjectTreeNodes
        v-else-if="node.children.s === 'loaded' && node.children.items.length"
        :nodes="node.children.items"
        :connection-id="connectionId"
        :selected-object="selectedObject"
        :depth="depth + 1"
        @toggle="(n, e) => emit('toggle', n, e)"
        @select-relation="(n) => emit('selectRelation', n)"
      />
      <li v-else-if="node.children.s === 'loaded'" class="col muted">
        Empty
      </li>
    </ul>
  </li>
</template>

<style scoped>
.node {
  list-style: none;
}

.node-row {
  display: flex;
  align-items: center;
  gap: 2px;
  padding-left: calc(var(--depth, 0) * 10px);
  border-radius: 4px;
}

.node-row.selected {
  background: color-mix(in srgb, var(--q-primary) 14%, transparent);
}

.node-row.column .name {
  font-weight: 400;
}

.chev,
.chev-spacer {
  width: 18px;
  height: 18px;
  flex: 0 0 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--q-muted-foreground);
  cursor: pointer;
  padding: 0;
}

.chev-spacer {
  cursor: default;
}

.node-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--q-foreground);
  font: inherit;
  font-size: 12px;
  text-align: left;
  padding: 4px 6px;
  border-radius: 4px;
  cursor: pointer;
}

.node-main:disabled {
  cursor: default;
}

.node-main:not(:disabled):hover {
  background: var(--q-accent);
}

.glyph {
  color: var(--q-muted-foreground);
}

.name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}

.kind {
  flex: 0 0 auto;
  font-size: 10px;
  color: var(--q-muted-foreground);
  text-transform: uppercase;
}

.kids {
  list-style: none;
  margin: 0;
  padding: 0;
}

.col {
  padding: 2px 8px 2px calc(var(--depth, 0) * 10px + 28px);
  font-size: 11px;
}

.muted {
  color: var(--q-muted-foreground);
}

.err {
  color: var(--q-destructive);
}
</style>
