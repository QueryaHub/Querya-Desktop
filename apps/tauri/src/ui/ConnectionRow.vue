<script setup lang="ts">
/**
 * One saved/live connection row in the sidebar (audit C19): the chevron +
 * connection tile and the three expanded trees used to exist twice — once
 * under a folder, once at SERVERS root — and every parity change landed in
 * both copies. This component is the single copy; the panel renders it
 * inside each list.
 */
import { computed } from "vue";
import {
  connTargetText,
  useConnectionsStore,
  type LiveConnection,
} from "../stores/connections";
import {
  isSelectableTreeNode,
  useShellNavStore,
} from "../stores/shellNav";
import {
  EMPTY_NODES,
  EMPTY_TREE_STATE,
  useObjectTreeStore,
  type TreeUiNode,
} from "../stores/objectTree";
import QueryaButton from "./QueryaButton.vue";
import SqlObjectTreeNodes from "./SqlObjectTreeNodes.vue";
import { QueryaIcon, QueryaDriverIcon } from "./icons";
import { SIDEBAR_ICON_CONNECTION, SIDEBAR_ICON_EXPAND } from "./treeTokens";

const props = withDefaults(
  defineProps<{
    conn: LiveConnection;
    /** #2075: this row is the drag source — the panel dims it while the
     * pointer carries it (Flutter childWhenDragging opacity 0.4). */
    dragging?: boolean;
    /** #2729: the row's depth in the panel's role=tree — 1 at the SERVERS
     * root, 2 inside a folder (the tree semantics walk the level). */
    treeLevel?: number;
  }>(),
  { dragging: false, treeLevel: 1 },
);

const emit = defineEmits<{
  /** The panel owns the context menu; it supplies the target itself. */
  contextmenu: [e: MouseEvent];
  /** #2075: drag & drop — the panel tracks the dragged id and answers
   * the folder drop targets (Flutter Draggable.onDragStarted). */
  dragstart: [id: string];
  dragend: [];
}>();

const connections = useConnectionsStore();
const nav = useShellNavStore();
const tree = useObjectTreeStore();

const active = computed(() => props.conn.id === nav.selectedConnectionId);
const expanded = computed(() => nav.isExpanded(props.conn.id));

/* #2624 — the section label is driver DATA (the NoSQL roots are
 * databases, the SQL roots are objects), owned by the tree store. */
const treeLabel = computed(() => tree.treeSectionLabel(props.conn.id));

/* Flutter connection-tile meta (connections_panel_sidebar.dart:223-232).
 * Hostless rows render nothing, so the Tauri-only "demo" marker for mock
 * connections survives there instead (#2063). */
function connMetaText(c: LiveConnection): string | null {
  if (c.driver === "sqlite") return c.mock ? "demo" : null;
  const target = connTargetText(c);
  return c.mock ? `${target} · demo` : target;
}

function onConnClick() {
  connections.select(props.conn.id);
}

/** #2075: HTML5 drag — the panel's folder rows and the drop-out slot are
 * the DragTargets (connections_panel.dart:904-945 parity). */
function onRowDragStart(e: DragEvent) {
  e.dataTransfer?.setData("text/plain", props.conn.id);
  if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
  emit("dragstart", props.conn.id);
}

function onConnExpand(e: MouseEvent) {
  e.stopPropagation();
  // #2293 S13: no direct ensureLoaded — the store's expanded-ids watcher
  // covers it (and peeks loaded ones), so the toggle paid the call twice.
  nav.toggleExpanded(props.conn.id);
}

function onNodeChevron(node: TreeUiNode, e: MouseEvent) {
  e.stopPropagation();
  void tree.toggleExpand(props.conn.id, node.id);
}

async function onRelationClick(node: TreeUiNode) {
  // C50: the shared predicate — no private copy of the kind set.
  if (!isSelectableTreeNode(node)) return;
  /* #2109 review: select() suspends on ensureConnected for a
   * DISCONNECTED connection, and its tail runs nav.selectConnection —
   * which CLEARS selectedObject. selectObject must land AFTER select()
   * settles, or the first tree click snapped the workspace back to
   * ConnectionHome. The store-level generation token inside select()
   * (#2109 review, security round) makes the verdict authoritative
   * across components: a newer click supersedes this run, a connection
   * deleted mid-connect resolves false — both bail before writing, and
   * the token covers rows of DIFFERENT ConnectionRow instances too.
   * select() itself never rejects (its ensureConnected catch selects
   * the connection anyway) — the object opens on a failed connect. */
  const settled = await connections.select(props.conn.id);
  if (!settled) return;
  nav.selectObject({
    connectionId: props.conn.id,
    name: node.name,
    kind: node.kind as
      | "table"
      | "view"
      | "materialized_view"
      | "function"
      | "procedure"
      | "sequence"
      | "index"
      | "trigger"
      | "type"
      | "folder"
      | "extension"
      | "foreign_data"
      | "collection"
      | "key",
    objectId: node.id,
    schema: node.schema,
  });
}

/* #2711 F6 — peek + frozen fallback: `stateOf` WRITES a map key during
   render (a missing slot created a key mid-render), and the `?? []` in
   the template allocated a fresh array per render. Both read the shared
   frozen constants instead — the store's expanded-ids watcher owns the
   state creation (#2293 S13). */
function treeState(connId: string) {
  return tree.peek(connId) ?? EMPTY_TREE_STATE;
}
</script>

<template>
  <li
    class="conn"
    :class="{ active, expanded: expanded, 'drag-src': dragging }"
    role="treeitem"
    :aria-level="treeLevel"
    :aria-expanded="expanded"
    :aria-selected="active || undefined"
    data-testid="connection-row"
  >
    <div
      class="conn-row"
      draggable="true"
      @dragstart="onRowDragStart"
      @dragend="emit('dragend')"
      @contextmenu="emit('contextmenu', $event)"
    >
      <button
        type="button"
        class="chev"
        :aria-expanded="expanded"
        :aria-label="`${expanded ? 'Collapse' : 'Expand'} ${conn.name}`"
        @click="onConnExpand($event)"
      >
        <QueryaIcon
          class="chev-glyph"
          name="chevronRight"
          :size="SIDEBAR_ICON_EXPAND"
        />
      </button>
      <button type="button" class="conn-main" @click="onConnClick" @dblclick="onConnExpand($event)">
        <QueryaDriverIcon
          class="glyph"
          :driver="conn.driver"
          :mock="!!conn.mock"
          :size="SIDEBAR_ICON_CONNECTION"
        />
        <span class="conn-name">{{ conn.name }}</span>
        <span v-if="connMetaText(conn)" class="conn-meta">{{
          connMetaText(conn)
        }}</span>
      </button>
    </div>

    <!-- #2624: ONE tree for every driver — the universal node model
         (databases / schemas / collections / keys / tables) renders
         through SqlObjectTreeNodes; the per-driver branches and the
         browser-view asides that used to shadow it are gone, and the
         center column is content, not a second list. -->
    <div v-if="expanded" class="tree" data-testid="object-tree">
      <div class="tree-header">
        <span class="tree-label">{{ treeLabel }}</span>
        <QueryaButton
          variant="ghost"
          size="sm"
          icon
          class="tree-refresh"
          aria-label="Refresh"
          title="Refresh"
          @click="tree.refresh(conn.id)"
        >
          <QueryaIcon name="refresh" :size="12" />
        </QueryaButton>
      </div>
      <p v-if="treeState(conn.id).loading" class="hint">Loading…</p>
      <p v-else-if="treeState(conn.id).error" class="hint err">
        {{ treeState(conn.id).error }}
      </p>
      <ul
        v-else
        class="nodes"
        role="tree"
        :aria-label="`Object tree for ${conn.name}`"
      >
        <SqlObjectTreeNodes
          :nodes="tree.peek(conn.id)?.roots ?? EMPTY_NODES"
          :connection-id="conn.id"
          :selected-object="nav.selectedObject"
          :depth="0"
          @toggle="(n, e) => onNodeChevron(n, e)"
          @select-relation="(n) => onRelationClick(n)"
        />
      </ul>
    </div>
  </li>
</template>

<style scoped>
.conn {
  margin-bottom: 2px;
}

.conn-row {
  display: flex;
  align-items: center;
  gap: 2px;
}

/* #2075: the dragged tile dims in place — Flutter childWhenDragging
 * Opacity(0.4) (connections_panel.dart:938). */
.conn.drag-src > .conn-row {
  opacity: 0.4;
}

.chev {
  /* 24px minimum hit target (#2143, #2725) — the 18px box was below the
     desktop floor; the 16px glyph keeps its size inside the larger box. */
  width: 24px;
  height: 24px;
  flex: 0 0 24px;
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

.chev-glyph {
  transition: transform var(--q-motion-standard) var(--q-motion-ease-enter);
}

.chev[aria-expanded="true"] .chev-glyph {
  transform: rotate(90deg);
}

.conn-main {
  flex: 1;
  min-width: 0;
  display: grid;
  grid-template-columns: auto 1fr;
  grid-template-rows: auto auto;
  column-gap: 8px; /* Flutter Gap(8) glyph → text column (:157). */
  row-gap: 1px;
  align-items: center;
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--q-foreground);
  font: inherit;
  text-align: start;
  /* Flutter shell content Padding(h8, v6) — root tile
   * (connections_panel_sidebar.dart:153-155). */
  padding: 6px 8px;
  /* Flutter _sidebarConnectionShell — InkWell ink AND container share
   * borderRadius 20 (connections_panel_sidebar.dart:9-30) (#2063). */
  border-radius: var(--q-tree-pill-radius);
  cursor: pointer;
}

.conn-main .glyph {
  grid-row: 1 / span 2;
}

.conn-main .conn-name {
  grid-column: 2;
  grid-row: 1;
}

.conn-main .conn-meta {
  grid-column: 2;
  grid-row: 2;
}

/* Unselected hover — Flutter's theme-default NEUTRAL 4% ink (#2063). */
.conn-main:hover {
  background: color-mix(in srgb, var(--q-foreground) 4%, transparent);
}

.conn-main:focus-visible {
  background: var(--q-tree-row-focus);
}

/* Selected-connection pill — Flutter _sidebarConnectionShell (#2063). */
.conn.active > .conn-row .conn-main {
  background: var(--q-tree-pill-fill);
  box-shadow: inset 0 0 0 1px var(--q-tree-pill-border);
  border-radius: var(--q-tree-pill-radius);
}

/* Selected-row hover — neutral 4% ink UNDER the pill fill (#2063). */
.conn.active > .conn-row .conn-main:hover {
  background-image: linear-gradient(
    color-mix(in srgb, var(--q-foreground) 4%, transparent),
    color-mix(in srgb, var(--q-foreground) 4%, transparent)
  );
}

.conn-name {
  display: block;
  width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 400;
  font-size: 13px;
}

.conn-meta {
  display: block;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  color: var(--q-muted-foreground);
}

/* Kit ghost icon (#2725) — the class only keeps the tree-refresh icon at
   the compact 24px (#2143 floor) and the quiet muted colour the tree
   chrome uses; material/focus/hover language is the kit's. */
.tree-refresh.q-btn {
  width: 24px;
  height: 24px;
  color: var(--q-muted-foreground);
}

.tree-refresh.q-btn:hover {
  color: var(--q-foreground);
}

/* Expanded connection: one under-connection band with the guide line
 * (QueryaTreeIndentGuide parity, #2063). */
.tree {
  margin: 2px 0 8px;
  padding-block: 6px 4px;
  padding-inline: var(--q-tree-under-connection) 0;
  background-image: linear-gradient(
    to right,
    var(--q-tree-guide) 0 1px,
    transparent 1px
  );
  background-position: var(--q-tree-guide-inset) 0;
  background-size: 1px 100%;
  background-repeat: no-repeat;
}

/* #2754: RTL mirror of the guide (SqlObjectTreeNodes .kids /
   ConnectionsPanel .folder-kids) — dormant until dir=rtl lands. */
[dir="rtl"] .tree {
  background-image: linear-gradient(
    to left,
    var(--q-tree-guide) 0 1px,
    transparent 1px
  );
  background-position: right var(--q-tree-guide-inset) top;
}

.tree-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 4px;
}

.tree-label {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.06em;
  color: var(--q-muted-foreground);
}

.hint {
  margin: 6px 4px;
  font-size: 11px;
  color: var(--q-muted-foreground);
}

.hint.err {
  color: var(--q-destructive);
}

/* #2598: same lost-reset family as ConnectionsPanel .list — without
 * list-style/padding here the redis-db and mongo li rows carry UA discs and
 * the whole object tree sits 40px in. */
.nodes {
  list-style: none;
  margin: 4px 0 0;
  padding: 0;
}

</style>