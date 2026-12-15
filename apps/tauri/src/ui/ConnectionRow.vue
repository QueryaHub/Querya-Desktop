<script setup lang="ts">
/**
 * One saved/live connection row in the sidebar (audit C19): the chevron +
 * connection tile and the three expanded trees used to exist twice — once
 * under a folder, once at SERVERS root — and every parity change landed in
 * both copies. This component is the single copy; the panel renders it
 * inside each list.
 */
import { computed, ref, watch } from "vue";
import { redisKeyspace, type RedisDbKeyspace } from "../api/redis";
import {
  connTargetText,
  useConnectionsStore,
  type LiveConnection,
} from "../stores/connections";
import {
  isSelectableTreeNode,
  useShellNavStore,
} from "../stores/shellNav";
import { useObjectTreeStore, type TreeUiNode } from "../stores/objectTree";
import { useRedisDbStore } from "../stores/redisDb";
import SqlObjectTreeNodes from "./SqlObjectTreeNodes.vue";
import TreeSearchInput from "./TreeSearchInput.vue";
import { QueryaIcon, QueryaDriverIcon } from "./icons";
import { SIDEBAR_ICON_CONNECTION, SIDEBAR_ICON_EXPAND } from "./treeTokens";

const props = defineProps<{
  conn: LiveConnection;
  /** #2075: this row is the drag source — the panel dims it while the
   * pointer carries it (Flutter childWhenDragging opacity 0.4). */
  dragging?: boolean;
}>();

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
const redisDb = useRedisDbStore();

const active = computed(() => props.conn.id === nav.selectedConnectionId);
const expanded = computed(() => nav.isExpanded(props.conn.id));

/* #2270: the sidebar's redis branch is the db picker — Flutter's
 * connections_panel_redis tile parity (Databases (N) + per-db key
 * counts). Loaded lazily on first expand; a denied CONFIG falls back
 * server-side (16), so the only failure worth showing is a dead server. */
const redisKeyspaces = ref<RedisDbKeyspace[] | null>(null);
const redisKeyspacesLoading = ref(false);
const redisKeyspacesError = ref<string | null>(null);

async function loadRedisKeyspaces() {
  if (redisKeyspaces.value || redisKeyspacesLoading.value) return;
  redisKeyspacesLoading.value = true;
  redisKeyspacesError.value = null;
  try {
    redisKeyspaces.value = await redisKeyspace(props.conn.id);
  } catch (err) {
    // #2587: a dead tunnel un-marks the row and replaces the driver error.
    redisKeyspacesError.value = await connections.surfaceDriverError(
      err,
      props.conn.id,
    );
  } finally {
    redisKeyspacesLoading.value = false;
  }
}

watch(
  expanded,
  (v) => {
    if (v && props.conn.driver === "redis") void loadRedisKeyspaces();
  },
  { immediate: true },
);

/** The profile's own db — the fallback highlight target (#2270). The
 * sqlite variant carries a path, no database; only the redis branch of
 * the tree calls this. */
function profileDb(conn: LiveConnection): number {
  // `"path" in conn` ⇔ the sqlite variant — the extension variant's open
  // driver id defeats the literal comparison's narrowing (#2448).
  return "path" in conn ? 0 : Number(conn.database) || 0;
}

function isRedisDbSelected(db: number): boolean {
  return redisDb.selectedDb(props.conn.id, profileDb(props.conn)) === db;
}

function onRedisDbClick(db: number) {
  redisDb.select(props.conn.id, db);
  connections.select(props.conn.id);
}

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
      | "foreign_data",
    objectId: node.id,
    schema: node.schema,
  });
}

function treeState(connId: string) {
  return tree.stateOf(connId);
}
</script>

<template>
  <li
    class="conn"
    :class="{ active, expanded: expanded, 'drag-src': dragging }"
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

    <div
      v-if="expanded && conn.driver === 'redis'"
      class="tree"
      data-testid="redis-db-tree"
    >
      <div class="tree-header">
        <span class="tree-label"
          >DATABASES{{
            redisKeyspaces ? ` (${redisKeyspaces.length})` : ""
          }}</span
        >
      </div>
      <p v-if="redisKeyspacesLoading" class="hint">Loading…</p>
      <p v-else-if="redisKeyspacesError" class="hint err">
        {{ redisKeyspacesError }}
      </p>
      <ul
        v-else-if="redisKeyspaces"
        class="nodes"
        role="tree"
        :aria-label="`Redis databases for ${conn.name}`"
      >
        <li
          v-for="db in redisKeyspaces"
          :key="db.db"
          class="redis-db"
          :class="{ 'db-selected': isRedisDbSelected(db.db) }"
        >
          <button
            type="button"
            class="db-btn"
            :aria-current="isRedisDbSelected(db.db) ? 'true' : undefined"
            @click="onRedisDbClick(db.db)"
          >
            db{{ db.db }}
            <span class="db-count"
              >{{ db.keys }} {{ db.keys === 1 ? "key" : "keys" }}</span
            >
          </button>
        </li>
      </ul>
    </div>
    <div
      v-else-if="expanded && conn.driver === 'mongo'"
      class="tree"
      data-testid="mongo-db-tree"
    >
      <div class="tree-header">
        <span class="tree-label">DATABASE</span>
      </div>
      <ul class="nodes">
        <!-- "database" in conn ⇔ not the sqlite variant — the extension
             variant's open driver id defeats the driver comparison's
             narrowing (#2448). -->
        <li class="redis-db">{{
          "database" in conn ? conn.database : "querya"
        }}</li>
      </ul>
    </div>
    <div v-else-if="expanded" class="tree" data-testid="sqlite-object-tree">
      <div class="tree-header">
        <span class="tree-label">OBJECTS</span>
        <TreeSearchInput :connection-id="conn.id" />
        <button
          type="button"
          class="refresh"
          aria-label="Refresh"
          @click="tree.refresh(conn.id)"
        >
          <QueryaIcon name="refresh" :size="12" />
        </button>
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
          :nodes="tree.filteredRootsFor(conn.id)"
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
  text-align: left;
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

.refresh {
  appearance: none;
  border: 0;
  background: transparent;
  width: 1.5rem;
  height: 1.5rem;
  border-radius: var(--q-radius-sm);
  color: var(--q-muted-foreground);
  cursor: pointer;
}

.refresh:hover {
  background: var(--q-accent);
  color: var(--q-foreground);
}

/* Expanded connection: one under-connection band with the guide line
 * (QueryaTreeIndentGuide parity, #2063). */
.tree {
  margin: 2px 0 8px;
  padding: 6px 0 4px var(--q-tree-under-connection);
  background-image: linear-gradient(
    to right,
    var(--q-tree-guide) 0 1px,
    transparent 1px
  );
  background-position: var(--q-tree-guide-inset) 0;
  background-size: 1px 100%;
  background-repeat: no-repeat;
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

/* #2270: the redis db rows — tree-row chrome with the count badge
 * trailing (Flutter _RedisDatabaseNode's trailing badge parity). The
 * selected row carries the tree pill; the mongo branch's bare `li` has
 * no button and is untouched by these selectors. */
.redis-db .db-btn {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--q-foreground);
  font: inherit;
  font-size: 12px;
  text-align: left;
  padding: 4px 8px;
  border-radius: var(--q-tree-pill-radius);
  cursor: pointer;
}

.redis-db .db-btn:hover {
  background: color-mix(in srgb, var(--q-foreground) 4%, transparent);
}

.redis-db .db-count {
  font-size: 11px;
  color: var(--q-muted-foreground);
}

.redis-db.db-selected .db-btn {
  background: var(--q-tree-pill-fill);
  box-shadow: inset 0 0 0 1px var(--q-tree-pill-border);
}
</style>