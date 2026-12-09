<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { storeToRefs } from "pinia";
import { SIDEBAR_MAX, SIDEBAR_MIN, useShellStore } from "../stores/shell";
import {
  connTargetText,
  useConnectionsStore,
  type LiveConnection,
} from "../stores/connections";
import { useFoldersStore } from "../stores/folders";
import {
  isSelectableTreeNode,
  useShellNavStore,
} from "../stores/shellNav";
import { useObjectTreeStore, type TreeUiNode } from "../stores/objectTree";
import { useQueryaMotion } from "../motion";
import SplitHandle from "./SplitHandle.vue";
import QueryaContextMenu, { type CtxItem } from "./QueryaContextMenu.vue";
import SqlObjectTreeNodes from "./SqlObjectTreeNodes.vue";
import TreeSearchInput from "./TreeSearchInput.vue";
import { QueryaIcon, QueryaDriverIcon } from "./icons";
import {
  SIDEBAR_ICON_CONNECTION,
  SIDEBAR_ICON_EXPAND,
} from "./treeTokens";

const emit = defineEmits<{
  newConnection: [folderId?: string];
  newFolder: [];
}>();

const shell = useShellStore();
const connections = useConnectionsStore();
const foldersStore = useFoldersStore();
const nav = useShellNavStore();
const tree = useObjectTreeStore();
const { items } = storeToRefs(connections);
const { folders } = storeToRefs(foldersStore);
const { selectedConnectionId, selectedObject } = storeToRefs(nav);
const motion = useQueryaMotion();
/** Raw filter input — Flutter's `_searchController`: the search-icon tint
 * and the clear button react to it per keystroke (ValueListenableBuilder,
 * connections_panel.dart:1204-1219, 1240-1261) (#2063). */
const filter = ref("");
/** Debounced filter — Flutter's `_searchQuery`: the list, count pill,
 * border-active state and folder force-open read this (#2063). */
const appliedFilter = ref("");
const filterInput = ref<HTMLInputElement | null>(null);
const panelEl = ref<HTMLElement | null>(null);
let filterDebounce: ReturnType<typeof setTimeout> | null = null;
const dragging = ref(false);

/** Search icon goes primary while the raw input is non-empty
 * (connections_panel.dart:1213-1217) (#2063). */
const filterActive = computed(() => filter.value.trim().length > 0);
/** Border goes primary@0.5 while the DEBOUNCED query is non-empty
 * (connections_panel.dart:1205-1209 — `q.isNotEmpty`, q = _searchQuery). */
const filterApplied = computed(() => appliedFilter.value.trim().length > 0);

/** Clear button — cancels the pending debounce and resets both layers at
 * once (Flutter's GestureDetector: debouncer.cancel + controller.clear +
 * _searchQuery = '', connections_panel.dart:1246-1257) (#2063). */
function clearFilter() {
  if (filterDebounce !== null) {
    clearTimeout(filterDebounce);
    filterDebounce = null;
  }
  filter.value = "";
  appliedFilter.value = "";
}

/* 150ms idle before the list filter applies — kTreeFilterDebounce
 * (connections_panel.dart:182-183) + FilterDebouncer (:187-200) (#2063). */
watch(filter, (value) => {
  if (filterDebounce !== null) clearTimeout(filterDebounce);
  filterDebounce = setTimeout(() => {
    appliedFilter.value = value;
    filterDebounce = null;
  }, 150);
});

/** Connection meta line — Flutter renders `'${host}:${port ?? ''}'` only
 * when `host != null`, in the DEFAULT sans family, 11px mutedForeground
 * (connections_panel_sidebar.dart:162-171; connections_panel_postgres_
 * connection.dart:223-232). Hostless rows render nothing, so the Tauri-only
 * "demo" marker for mock connections survives there instead (#2063). */
function connMetaText(c: LiveConnection): string | null {
  if (c.driver === "sqlite") return c.mock ? "demo" : null;
  const target = `${c.host}:${c.port ?? ""}`;
  return c.mock ? `${target} · demo` : target;
}

type CtxTarget =
  | { type: "panel" }
  | { type: "folder"; folderId: string }
  | { type: "connection"; connectionId: string };

const ctx = ref<{ open: boolean; x: number; y: number; target: CtxTarget }>({
  open: false,
  x: 0,
  y: 0,
  target: { type: "panel" },
});

const filteredConnections = computed(() => {
  const q = appliedFilter.value.trim().toLowerCase();
  if (!q) return items.value;
  return items.value.filter((c) => {
    if (c.name.toLowerCase().includes(q)) return true;
    // Driver-aware target text (#2118): the LiveConnection union no
    // longer has a universal `path`/`host`/`database` to probe.
    if (connTargetText(c).toLowerCase().includes(q)) return true;
    return false;
  });
});

const rootConnections = computed(() =>
  filteredConnections.value.filter((c) => !c.folderId),
);

/** SERVERS count pill — `filtered/total` while the DEBOUNCED query is
 * non-empty (Flutter connections_panel.dart:1180-1183, #2063). */
const countLabel = computed(() =>
  filterApplied.value
    ? `${filteredConnections.value.length}/${items.value.length}`
    : `${items.value.length}`,
);

const folderRows = computed(() => {
  const q = appliedFilter.value.trim().toLowerCase();
  return folders.value
    .map((f) => {
      const children = filteredConnections.value.filter(
        (c) => c.folderId === f.id,
      );
      const nameHit = !q || f.name.toLowerCase().includes(q);
      if (!nameHit && !children.length) return null;
      // Flutter force-expands on ANY non-empty query —
      // `initiallyExpanded: q.isNotEmpty` (connections_panel.dart:1350-1351)
      // — no children.length requirement (#2063).
      return { folder: f, children, forceOpen: Boolean(q) };
    })
    .filter((row): row is NonNullable<typeof row> => row != null);
});

const ctxItems = computed<CtxItem[]>(() => {
  const t = ctx.value.target;
  if (t.type === "folder") {
    return [
      { id: "new-connection", label: "New Connection" },
      { id: "remove-folder", label: "Remove folder" },
    ];
  }
  if (t.type === "connection") {
    const moveKids: CtxItem[] = [
      { id: "move-root", label: "No folder" },
      ...folders.value.map((f) => ({
        id: `move:${f.id}`,
        label: f.name,
      })),
    ];
    return [
      nav.isExpanded(t.connectionId)
        ? { id: "collapse", label: "Collapse" }
        : { id: "expand", label: "Expand" },
      { id: "disconnect", label: "Disconnect" },
      { id: "remove", label: "Remove connection", divider: true },
      {
        id: "move",
        label: "Move to folder",
        children: moveKids,
      },
    ];
  }
  return [
    {
      id: "create",
      label: "Create",
      children: [
        { id: "new-connection", label: "New Connection" },
        { id: "new-folder", label: "New Folder" },
      ],
    },
  ];
});

/** Live drag/keyboard width — Flutter jumps the spring value mid-drag and
 * only persists at drag-end (`_schedulePersistAfterSettle`) or debounced
 * for keyboard steps (ConnectionsPanelWidthPersist, 300ms —
 * connections_panel_width_persist.dart:11-16, 27-40), so localStorage is
 * written once per gesture instead of on every pointermove (#2063). */
const liveWidth = ref<number | null>(null);

/** Effective sidebar width — the live gesture value when a drag/keyboard
 * resize is in flight, the persisted store value otherwise (#2063). */
const currentWidth = computed(
  () => liveWidth.value ?? shell.sidebarWidth,
);

const panelStyle = computed(() => ({
  width: shell.sidebarOpen ? `${currentWidth.value}px` : "0px",
  transitionProperty: dragging.value ? "none" : "width",
  transitionDuration: `${motion.duration("sidebarCubic")}ms`,
  // Flutter's springs-OFF cubic path uses QueryaMotion.enter
  // (main_content_split.dart:121-126 — cubicCurve: QueryaMotion.enter),
  // not the standard curve (#2063).
  transitionTimingFunction: motion.easing("enter"),
}));

function clampWidth(w: number): number {
  return Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, Math.round(w)));
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;

/** 300ms debounce that reads the LATEST width when it fires — Flutter
 * ConnectionsPanelWidthPersist.onDiscreteResize reads `currentWidth()` at
 * timer time so rapid steps persist the last value, not the first
 * (connections_panel_width_persist.dart:30-38, #2063). */
function schedulePersist() {
  if (persistTimer !== null) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    const w = liveWidth.value;
    if (w !== null) {
      liveWidth.value = null;
      shell.setSidebarWidth(w);
    }
  }, 300);
}

/* C98 companion: an unmount mid-drag used to leave the window listeners
   behind — the handler ref lets onUnmounted tear them down. */
let dragTeardown: (() => void) | null = null;

function onResizeStart(e: PointerEvent) {
  if (!shell.sidebarOpen) return;
  e.preventDefault();
  dragging.value = true;
  const startX = e.clientX;
  const startW = liveWidth.value ?? shell.sidebarWidth;
  liveWidth.value = startW;
  /* C16: the clamp hides how far left the pointer actually went — the
     raw overshoot past the floor is the honest collapse signal. */
  let pastMin = 0;
  const onMove = (ev: PointerEvent) => {
    const rawW = startW + (ev.clientX - startX);
    liveWidth.value = clampWidth(rawW);
    pastMin = Math.max(0, SIDEBAR_MIN - rawW);
  };
  const onUp = () => {
    dragging.value = false;
    const w = liveWidth.value;
    liveWidth.value = null;
    // Flutter's collapse-flick quirk (main_content_split.dart:360-366)
    // measured a raw width under 100; under the 180 clamp the raw
    // overshoot replaces it (#2253).
    if (pastMin >= 40) {
      shell.setSidebarOpen(false);
    } else if (w !== null) {
      shell.setSidebarWidth(w);
    }
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  dragTeardown = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
}

/** ArrowLeft/ArrowRight ±10px — Flutter QueryaSplitHandle keyboardStep=10
 * (querya_split_handle.dart:22, 53-76), on the same setSidebarWidth path,
 * persisted through the debounced writer (#2063). */
function onHandleKeydown(e: KeyboardEvent) {
  const delta = e.key === "ArrowRight" ? 10 : e.key === "ArrowLeft" ? -10 : 0;
  if (delta === 0) return;
  e.preventDefault();
  const base = liveWidth.value ?? shell.sidebarWidth;
  liveWidth.value = clampWidth(base + delta);
  schedulePersist();
}

function onConnClick(id: string) {
  connections.select(id);
}

function onConnExpand(id: string, e: MouseEvent) {
  e.stopPropagation();
  const willExpand = !nav.isExpanded(id);
  nav.toggleExpanded(id);
  if (willExpand) void tree.ensureLoaded(id);
}

function onFolderExpand(id: string, e: MouseEvent) {
  e.stopPropagation();
  foldersStore.toggleExpanded(id);
}

function onRelationClick(connectionId: string, node: TreeUiNode) {
  // C50: the shared predicate — no private copy of the kind set.
  const selectable = isSelectableTreeNode(node);
  if (!selectable) return;
  connections.select(connectionId);
  nav.selectObject({
    connectionId,
    name: node.name,
    kind: node.kind as
      | "table"
      | "view"
      | "materialized_view"
      | "function"
      | "sequence"
      | "index"
      | "trigger"
      | "type"
      | "folder",
    objectId: node.id,
    schema: node.schema,
  });
}

function onNodeChevron(connectionId: string, node: TreeUiNode, e: MouseEvent) {
  e.stopPropagation();
  void tree.toggleExpand(connectionId, node.id);
}

function openCtx(e: MouseEvent, target: CtxTarget) {
  e.preventDefault();
  e.stopPropagation();
  ctx.value = { open: true, x: e.clientX, y: e.clientY, target };
}

function onPanelContext(e: MouseEvent) {
  const t = e.target as HTMLElement | null;
  if (t?.closest(".conn-row, .folder-row, .node-row, .cols, input, button"))
    return;
  openCtx(e, { type: "panel" });
}

function onCtxSelect(id: string) {
  const t = ctx.value.target;
  // C18: the folder menu's new-connection keeps its folder scope.
  if (id === "new-connection")
    emit("newConnection", t.type === "folder" ? t.folderId : undefined);
  else if (id === "new-folder") emit("newFolder");
  else if (id === "remove-folder" && t.type === "folder") {
    connections.detachFolder(t.folderId);
    foldersStore.remove(t.folderId);
  } else if (id === "expand" && t.type === "connection") {
    nav.setExpanded(t.connectionId, true);
    void tree.ensureLoaded(t.connectionId);
  } else if (id === "collapse" && t.type === "connection") {
    nav.setExpanded(t.connectionId, false);
  } else if (id === "disconnect" && t.type === "connection") {
    void connections.disconnect(t.connectionId);
    nav.setExpanded(t.connectionId, false);
    tree.drop(t.connectionId);
  } else if (id === "remove" && t.type === "connection") {
    void connections.removeConnection(t.connectionId);
    tree.drop(t.connectionId);
  } else if (id === "move-root" && t.type === "connection") {
    connections.moveToFolder(t.connectionId, null);
  } else if (id.startsWith("move:") && t.type === "connection") {
    connections.moveToFolder(t.connectionId, id.slice(5));
  }
}

function treeState(connId: string) {
  return tree.stateOf(connId);
}

/** Ctrl/Cmd+F — Flutter binds it to the connection filter via CallbackShortcuts
 * (connections_panel.dart:1128-1135). Complementary with TreeSearchInput's
 * Ctrl+F (audit C52): an object-tree search wins while one of its inputs is
 * on screen (its own window listener then takes the key); otherwise the panel
 * filter takes it. Capture phase runs before TreeSearchInput's bubble-phase
 * listener regardless of mount order (#2063). */
function onFindHotkey(e: KeyboardEvent) {
  if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "f") return;
  if (e.defaultPrevented) return;
  // A text target owns the key: the SQL editor (CodeMirror contenteditable),
  // a grid cell or any input keeps its own find/copy semantics instead of
  // losing focus to the sidebar filter (#2063 review, mirrors audit C52).
  const target = e.target as HTMLElement | null;
  if (
    target &&
    (target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.isContentEditable)
  ) {
    return;
  }
  const treeSearches = panelEl.value
    ? Array.from(
        panelEl.value.querySelectorAll<HTMLElement>(
          '[data-testid="tree-search"]',
        ),
      )
    : [];
  const treeTakes =
    shell.sidebarOpen &&
    treeSearches.some((el) => el.getClientRects().length > 0);
  if (treeTakes) return; // TreeSearchInput's window listener focuses its input.
  e.preventDefault();
  e.stopPropagation();
  filterInput.value?.focus();
}

onMounted(() => window.addEventListener("keydown", onFindHotkey, true));

onUnmounted(() => {
  window.removeEventListener("keydown", onFindHotkey, true);
  dragTeardown?.();
  dragTeardown = null;
  if (filterDebounce !== null) clearTimeout(filterDebounce);
  // Flutter ConnectionsPanelWidthPersist.disposeFlush — write a pending
  // resize instead of dropping it (connections_panel_width_persist.dart:45-52).
  if (persistTimer !== null) clearTimeout(persistTimer);
  const w = liveWidth.value;
  liveWidth.value = null;
  if (w !== null) shell.setSidebarWidth(w);
  dragging.value = false;
});
</script>

<template>
  <aside
    ref="panelEl"
    class="connections"
    data-testid="connections-panel"
    :class="{ open: shell.sidebarOpen, dragging }"
    :style="panelStyle"
    :aria-hidden="!shell.sidebarOpen"
    :inert="!shell.sidebarOpen"
  >
    <div class="inner" @contextmenu="onPanelContext">
      <div class="servers-header" data-testid="connections-servers-header">
        <span class="servers-label">SERVERS</span>
        <span v-if="items.length" class="count">{{ countLabel }}</span>
      </div>
      <!-- Flutter connections_panel.dart:1195-1262 — outer Padding LTRB(16,0,
       * 16,10); height-28 container, padding symmetric(h8), muted@0.22 fill,
       * radius 6, 1px border border@0.25 idle / primary@0.5 while the
       * debounced query is non-empty; 14px search icon (primary when the raw
       * input is non-empty) + Gap(6) + 14px clear button (#2063). -->
      <div class="filter-row">
        <div class="filter-box" :class="{ active: filterApplied }">
          <QueryaIcon
            class="filter-search"
            :class="{ on: filterActive }"
            name="search"
            :size="14"
          />
          <input
            ref="filterInput"
            v-model="filter"
            class="filter"
            type="search"
            placeholder="Filter connections… (Ctrl+F)"
            aria-label="Filter connections"
            data-testid="connections-filter"
          />
          <button
            v-if="filterActive"
            type="button"
            class="filter-clear"
            aria-label="Clear filter"
            @click="clearFilter"
          >
            <!-- Flutter Icons.close_rounded @14 (connections_panel.dart:1252) —
             * rendered as a raw ligature; the subset font ships it and the
             * icon registry has no `close` key yet (#2063). -->
            <span
              class="filter-clear-glyph material-symbols-rounded"
              aria-hidden="true"
              >close</span
            >
          </button>
        </div>
      </div>

      <!-- Flutter connections_panel.dart:1263-1266 — QueryaDivider height 1,
       * colors.border@0.22 under the filter row (#2063). -->
      <div class="panel-divider" aria-hidden="true" />

      <div class="body">
        <!-- Flutter _EmptyState (connections_panel_sidebar.dart:32-67) — card:
         * Padding(h12,v14), muted@0.25 fill, radius 8, 1px border@0.20; Row of
         * 16px info_outline_rounded (mutedForeground) + Gap(10) + message at
         * .muted().small() = 14px; the empty slot carries Padding(top:8)
         * inside the h12/v12 list (connections_panel.dart:1334-1341) (#2063). -->
        <div
          v-if="!filteredConnections.length && !folderRows.length"
          class="empty-card"
        >
          <QueryaIcon class="empty-ico" name="info" :size="16" />
          <span class="empty-text">
            {{
              appliedFilter
                ? `No connections match "${appliedFilter}"`
                : "No connections yet"
            }}
          </span>
        </div>

        <ul v-else class="list" data-testid="connections-list">
          <!-- Folders -->
          <li
            v-for="row in folderRows"
            :key="row.folder.id"
            class="folder"
            :class="{ expanded: row.folder.expanded || row.forceOpen }"
          >
            <!-- Flutter _FolderTile (connections_panel_sidebar.dart:299-341) —
             * the WHOLE row is the InkWell tap target (MouseRegion click
             * cursor, tap anywhere toggles); content Padding(h8,v6), radius 6,
             * chev 16 muted + Gap(2) + folder icon 16 primary + Gap(8) + name
             * 13 foreground at default weight; no count badge. The tile's
             * Padding(bottom:4) lives on the li (.folder, #2063). -->
            <div
              class="folder-row"
              @click="onFolderExpand(row.folder.id, $event)"
              @contextmenu="openCtx($event, { type: 'folder', folderId: row.folder.id })"
            >
              <button
                type="button"
                class="chev"
                :disabled="row.forceOpen"
                :aria-expanded="row.folder.expanded || row.forceOpen"
                :aria-label="`${row.folder.expanded || row.forceOpen ? 'Collapse' : 'Expand'} ${row.folder.name}`"
                @click="onFolderExpand(row.folder.id, $event)"
              >
                <QueryaIcon
                  class="chev-glyph"
                  name="chevronRight"
                  :size="SIDEBAR_ICON_EXPAND"
                />
              </button>
              <QueryaIcon
                class="folder-ico"
                name="folder"
                :size="SIDEBAR_ICON_CONNECTION"
              />
              <span class="folder-name">{{ row.folder.name }}</span>
            </div>

            <ul
              v-if="row.folder.expanded || row.forceOpen"
              class="folder-kids"
            >
              <li
                v-for="c in row.children"
                :key="c.id"
                class="conn"
                :class="{
                  active: c.id === selectedConnectionId,
                  expanded: nav.isExpanded(c.id),
                }"
              >
                <div
                  class="conn-row"
                  @contextmenu="
                    openCtx($event, { type: 'connection', connectionId: c.id })
                  "
                >
                  <button
                    type="button"
                    class="chev"
                    :aria-expanded="nav.isExpanded(c.id)"
                    :aria-label="
                      nav.isExpanded(c.id)
                        ? `Collapse ${c.name}`
                        : `Expand ${c.name}`
                    "
                    @click="onConnExpand(c.id, $event)"
                  >
                    <QueryaIcon
                      class="chev-glyph"
                      name="chevronRight"
                      :size="SIDEBAR_ICON_EXPAND"
                    />
                  </button>
                  <button
                    type="button"
                    class="conn-main"
                    @click="onConnClick(c.id)"
                    @dblclick="onConnExpand(c.id, $event)"
                  >
                    <QueryaDriverIcon
                      class="glyph"
                      :driver="c.driver"
                      :mock="!!c.mock"
                      :size="SIDEBAR_ICON_CONNECTION"
                    />
                    <span class="conn-name">{{ c.name }}</span>
                    <span
                      v-if="connMetaText(c)"
                      class="conn-meta"
                      >{{ connMetaText(c) }}</span
                    >
                  </button>
                </div>

                <div
                  v-if="nav.isExpanded(c.id) && c.driver === 'redis'"
                  class="tree"
                  data-testid="redis-db-tree"
                >
                  <div class="tree-header">
                    <span class="tree-label">DATABASE</span>
                  </div>
                  <ul class="nodes">
                    <li class="redis-db">
                      db{{ c.database ?? "0" }}
                    </li>
                  </ul>
                </div>
                <div
                  v-else-if="nav.isExpanded(c.id) && c.driver === 'mongo'"
                  class="tree"
                  data-testid="mongo-db-tree"
                >
                  <div class="tree-header">
                    <span class="tree-label">DATABASE</span>
                  </div>
                  <ul class="nodes">
                    <li class="redis-db">
                      {{ c.database ?? "querya" }}
                    </li>
                  </ul>
                </div>
                <div
                  v-else-if="nav.isExpanded(c.id)"
                  class="tree"
                  data-testid="sqlite-object-tree"
                >
                  <div class="tree-header">
                    <span class="tree-label">OBJECTS</span>
                    <TreeSearchInput :connection-id="c.id" />
                    <button
                      type="button"
                      class="refresh"
                      aria-label="Refresh"
                      @click="tree.refresh(c.id)"
                    >
                      <QueryaIcon name="refresh" :size="12" />
                    </button>
                  </div>
                  <p v-if="treeState(c.id).loading" class="hint">Loading…</p>
                  <p v-else-if="treeState(c.id).error" class="hint err">
                    {{ treeState(c.id).error }}
                  </p>
                  <ul v-else class="nodes" role="tree" :aria-label="`Object tree for ${c.name}`">
                    <SqlObjectTreeNodes
                      :nodes="tree.filteredRootsFor(c.id)"
                      :connection-id="c.id"
                      :selected-object="selectedObject"
                      :depth="0"
                      @toggle="(n, e) => onNodeChevron(c.id, n, e)"
                      @select-relation="(n) => onRelationClick(c.id, n)"
                    />
                  </ul>
                </div>
              </li>
            </ul>
          </li>

          <!-- Root connections (no folder) -->
          <li
            v-for="c in rootConnections"
            :key="c.id"
            class="conn"
            :class="{
              active: c.id === selectedConnectionId,
              expanded: nav.isExpanded(c.id),
            }"
          >
            <div
              class="conn-row"
              @contextmenu="
                openCtx($event, { type: 'connection', connectionId: c.id })
              "
            >
              <button
                type="button"
                class="chev"
                :aria-expanded="nav.isExpanded(c.id)"
                :aria-label="
                  nav.isExpanded(c.id)
                    ? `Collapse ${c.name}`
                    : `Expand ${c.name}`
                "
                @click="onConnExpand(c.id, $event)"
              >
                <QueryaIcon
                  class="chev-glyph"
                  name="chevronRight"
                  :size="SIDEBAR_ICON_EXPAND"
                />
              </button>
              <button
                type="button"
                class="conn-main"
                @click="onConnClick(c.id)"
                @dblclick="onConnExpand(c.id, $event)"
              >
                <QueryaDriverIcon
                  class="glyph"
                  :driver="c.driver"
                  :mock="!!c.mock"
                  :size="SIDEBAR_ICON_CONNECTION"
                />
                <span class="conn-name">{{ c.name }}</span>
                <span v-if="connMetaText(c)" class="conn-meta">{{
                  connMetaText(c)
                }}</span>
              </button>
            </div>

            <div
              v-if="nav.isExpanded(c.id) && c.driver === 'redis'"
              class="tree"
              data-testid="redis-db-tree"
            >
              <div class="tree-header">
                <span class="tree-label">DATABASE</span>
              </div>
              <ul class="nodes">
                <li class="redis-db">
                  db{{ c.database ?? "0" }}
                </li>
              </ul>
            </div>
            <div
              v-else-if="nav.isExpanded(c.id) && c.driver === 'mongo'"
              class="tree"
              data-testid="mongo-db-tree"
            >
              <div class="tree-header">
                <span class="tree-label">DATABASE</span>
              </div>
              <ul class="nodes">
                <li class="redis-db">
                  {{ c.database ?? "querya" }}
                </li>
              </ul>
            </div>
            <div
              v-else-if="nav.isExpanded(c.id)"
              class="tree"
              data-testid="sqlite-object-tree"
            >
              <div class="tree-header">
                <span class="tree-label">OBJECTS</span>
                <TreeSearchInput :connection-id="c.id" />
                <button
                  type="button"
                  class="refresh"
                  aria-label="Refresh"
                  @click="tree.refresh(c.id)"
                >
                  <QueryaIcon name="refresh" :size="12" />
                </button>
              </div>
              <p v-if="treeState(c.id).loading" class="hint">Loading…</p>
              <p v-else-if="treeState(c.id).error" class="hint err">
                {{ treeState(c.id).error }}
              </p>
              <ul v-else class="nodes" role="tree" :aria-label="`Object tree for ${c.name}`">
                <SqlObjectTreeNodes
                  :nodes="tree.filteredRootsFor(c.id)"
                  :connection-id="c.id"
                  :selected-object="selectedObject"
                  :depth="0"
                  @toggle="(n, e) => onNodeChevron(c.id, n, e)"
                  @select-relation="(n) => onRelationClick(c.id, n)"
                />
              </ul>
            </div>
          </li>
        </ul>
      </div>
    </div>
    <!-- Keyboard resize + focus ring: tabindex/aria/listeners fall through to
     * the handle's root div; the visuals come from :deep() below. Flutter
     * QueryaSplitHandle: keyboardStep 10, arrows resize, focused → 2px ring
     * (querya_split_handle.dart:22, 53-76, 114-126, #2063). -->
    <SplitHandle
      v-if="shell.sidebarOpen"
      tabindex="0"
      :aria-valuenow="currentWidth"
      :aria-valuemin="shell.minSidebarWidth"
      :aria-valuemax="shell.maxSidebarWidth"
      @pointerdown="onResizeStart"
      @keydown="onHandleKeydown"
    />
    <QueryaContextMenu
      :open="ctx.open"
      :x="ctx.x"
      :y="ctx.y"
      :items="ctxItems"
      @close="ctx.open = false"
      @select="onCtxSelect"
    />
  </aside>
</template>

<style scoped>
.connections {
  position: relative;
  flex: 0 0 auto;
  height: 100%;
  min-width: 0;
  overflow: hidden;
  display: flex;
  flex-direction: row;
}

.inner {
  position: relative;
  flex: 1;
  min-width: var(--q-sidebar-min);
  height: 100%;
  display: flex;
  flex-direction: column;
  /* Flutter connections_panel.dart:1136-1145 — colors.background canvas
   * (#FAFAFA light / #000 dark) + right border colors.border@0.28 width 1
   * (#2063). --q-sidebar-bg (#f4f4f5) stays for other surfaces. */
  background: var(--q-background);
  border-right: 1px solid color-mix(in srgb, var(--q-border) 28%, transparent);
}

.servers-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  /* Flutter connections_panel header: LTRB(20, serversHeaderTop=12, 16, 12). */
  padding: 12px 16px 12px 20px;
}

/* Flutter SERVERS label: mono 11px w600, letter-spacing 0.85. */
.servers-label {
  font-family: var(--q-font-mono);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.85px;
  color: var(--q-muted-foreground);
}

.tree-label {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.06em;
  color: var(--q-muted-foreground);
}

/* Count pill — muted@0.28 fill on radius 8, 10px w600 (Flutter header
 * Container). `filtered/total` while a filter is active. */
.count {
  font-size: 10px;
  font-weight: 600;
  color: var(--q-muted-foreground);
  font-variant-numeric: tabular-nums;
  padding: 1px 6px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--q-muted) 28%, transparent);
}

/* Flutter connections_panel.dart:1195 — outer Padding LTRB(16, 0, 16, 10)
 * around the filter container (#2063). */
.filter-row {
  padding: 0 16px 10px;
}

/* Flutter connections_panel.dart:1196-1210 — height-28 container, padding
 * symmetric(horizontal: 8), muted@0.22 fill, radius 6, 1px border: border@0.25
 * idle / primary@0.5 when the debounced query is non-empty; search icon and
 * input separated by Gap(6) (#2063). */
.filter-box {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 8px;
  background: color-mix(in srgb, var(--q-muted) 22%, transparent);
  border: 1px solid color-mix(in srgb, var(--q-border) 25%, transparent);
  border-radius: 6px;
}

.filter-box.active {
  border-color: color-mix(in srgb, var(--q-primary) 50%, transparent);
}

/* Flutter connections_panel.dart:1204-1218 — search_rounded @14, primary
 * while the raw input is non-empty, mutedForeground idle (#2063). */
.filter-search {
  color: var(--q-muted-foreground);
}

.filter-search.on {
  color: var(--q-primary);
}

/* Flutter connections_panel.dart:1219-1231 — QueryaTextField framed:false,
 * fontSize 12, foreground; the box owns the visible chrome (#2063). */
.filter {
  flex: 1;
  min-width: 0;
  height: 100%;
  border: 0;
  background: transparent;
  color: var(--q-foreground);
  font: inherit;
  font-size: 12px;
  padding: 0;
  outline: none;
}

/* The custom clear button replaces WebKit's native search ✕ (#2063). */
.filter::-webkit-search-cancel-button,
.filter::-webkit-search-decoration {
  -webkit-appearance: none;
  appearance: none;
}

/* Flutter connections_panel.dart:1240-1261 — 14px close_rounded clear
 * button, mutedForeground (#2063). */
.filter-clear {
  appearance: none;
  border: 0;
  background: transparent;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--q-muted-foreground);
  cursor: pointer;
}

.filter-clear-glyph {
  font-size: 14px;
  width: 14px;
  height: 14px;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  font-variation-settings: "FILL" 0, "wght" 400, "GRAD" 0, "opsz" 24;
  user-select: none;
}

/* Flutter connections_panel.dart:1263-1266 — QueryaDivider height 1,
 * colors.border@0.22 (#2063). */
.panel-divider {
  flex: 0 0 1px;
  height: 1px;
  background: color-mix(in srgb, var(--q-border) 22%, transparent);
}

/* Flutter connections_panel.dart:1310-1313 — the list sits in a SliverPadding
 * EdgeInsets.symmetric(horizontal: 12, vertical: 12) (#2063). */
.body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 12px;
}

/* Flutter _EmptyState (connections_panel_sidebar.dart:38-67) — card with
 * Padding(h12, v14), muted@0.25 fill, radius 8, 1px border@0.20; the empty
 * slot adds Padding(top: 8) inside the h12/v12 list
 * (connections_panel.dart:1334-1337); message is Text(...).muted().small()
 * = 14px mutedForeground (querya_text.dart:20-21) (#2063). */
.empty-card {
  display: flex;
  align-items: center;
  gap: 10px; /* Flutter Gap(10), connections_panel_sidebar.dart:56. */
  margin-top: 8px;
  padding: 14px 12px;
  background: color-mix(in srgb, var(--q-muted) 25%, transparent);
  border: 1px solid color-mix(in srgb, var(--q-border) 20%, transparent);
  border-radius: 8px;
}

.empty-ico {
  color: var(--q-muted-foreground);
}

.empty-text {
  font-size: 14px;
  color: var(--q-muted-foreground);
}

.list,
.folder-kids,
.nodes {
  list-style: none;
  margin: 0;
  padding: 0;
}

/* Flutter tile spacers — every connection tile carries Padding(bottom: 2)
 * (connections_panel_sidebar.dart:135-137;
 * connections_panel_postgres_connection.dart:162-163) and _FolderTile wraps
 * its row + expanded kids in Padding(bottom: 4)
 * (connections_panel_sidebar.dart:299-302) (#2063). */
.conn {
  margin-bottom: 2px;
}

.folder {
  margin-bottom: 4px;
}

/* Flutter _FolderTile row — InkWell borderRadius 6 with content
 * Padding(h8, v6) (→ ~28px row); the WHOLE row is the tap target (MouseRegion
 * click cursor + InkWell onTap, connections_panel_sidebar.dart:305-341).
 * The tile's 4px bottom spacer lives on li.folder above (#2063). */
.folder-row {
  display: flex;
  align-items: center;
  gap: 2px; /* Flutter Gap(2), chevron → folder icon (:324). */
  padding: 6px 8px;
  border-radius: 6px;
  cursor: pointer;
}

/* Theme-default hoverColor — neutral 4% ink (black/white @0.04;
 * connections_panel_sidebar.dart:305-307 leaves hoverColor unset, so the
 * theme default paints) — NOT the object tree's primary@7% (#2063). */
.folder-row:hover {
  background: color-mix(in srgb, var(--q-foreground) 4%, transparent);
}

.conn-row {
  display: flex;
  align-items: center;
  gap: 2px;
}

/* Flutter folder glyph: sidebarConnectionIcon in primary, then Gap(8) before
 * the name (connections_panel_sidebar.dart:325-329) — the shared 2px flex
 * gap covers the first 2px, so 6px of margin completes the 8px (#2063). */
.folder-ico {
  color: var(--q-primary);
  margin-right: 6px;
}

/* Flutter folder name: 13px foreground at the DEFAULT weight (:330-337)
 * — the 600 was port drift (#2063). */
.folder-name {
  flex: 1;
  font-size: 13px;
  font-weight: 400;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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

/* Filter-forced folders cannot collapse while filtering (#2142 review). */
.chev:disabled {
  cursor: default;
}

/* AnimatedRotation parity (Flutter treeExpand, 200ms easeOutCubic): the
 * chevron glyph rotates 90° instead of swapping icons. Motion Reduced /
 * Off collapse the duration through the --q-motion-* vars. */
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
   * (connections_panel_sidebar.dart:153-155); the pg tile's h4 is a Flutter
   * tile-internal distinction with no Tauri counterpart (#2063). */
  padding: 6px 8px;
  /* Flutter _sidebarConnectionShell — InkWell ink AND container share
   * borderRadius 20; the unselected hover tint takes this shape too
   * (connections_panel_sidebar.dart:9-30) (#2063). */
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

/* Unselected hover — Flutter's theme-default NEUTRAL 4% ink (black/white
 * @0.04) on the radius-20 InkWell, not the object tree's primary@7%
 * (connections_panel_sidebar.dart:10-17; primary@0.07 belongs to
 * querya_connection_tree_row.dart:129 only) (#2063). */
.conn-main:hover {
  background: color-mix(in srgb, var(--q-foreground) 4%, transparent);
}

/* Keyboard-focus ink — Flutter focusColor primary@0.14
 * (querya_connection_tree_row.dart:130); --q-tree-row-focus is owned by the
 * sql-tree cluster in tokens.css (#2063). */
.conn-main:focus-visible {
  background: var(--q-tree-row-focus);
}

/* Selected-connection pill — Flutter _sidebarConnectionShell: the tile
 * (driver glyph + name + meta) wears fill primary@0.16 + 1px border
 * primary@0.26 on radius 20; the chevron stays outside it. Inset shadow
 * so the border never shifts the row. */
.conn.active > .conn-row .conn-main {
  background: var(--q-tree-pill-fill);
  box-shadow: inset 0 0 0 1px var(--q-tree-pill-border);
  border-radius: var(--q-tree-pill-radius);
}

/* Selected-row hover — Flutter paints the neutral 4% InkWell ink UNDER the
 * pill fill (InkWell wraps the Container, connections_panel_sidebar.dart:
 * 10-30); a gradient tint layered over the fill reproduces the composite
 * (#2063). */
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
  /* Flutter connection-tile name: 13px, foreground, DEFAULT weight
   * (connections_panel_sidebar.dart:153-161) — the 500 was port drift
   * (#2063). */
  font-weight: 400;
  font-size: 13px;
}

.conn-meta {
  display: block;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  /* Flutter connection-tile meta: 11px mutedForeground in the DEFAULT sans
   * family — the TextStyle carries NO fontFamily
   * (connections_panel_sidebar.dart:162-171; sweep-colors #2063 — the mono
   * face was port drift). Hidden when host is null (connMetaText). */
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

/* Indent guides — Flutter QueryaTreeIndentGuide: 1px lines on
 * borderSubtle @ guideAlpha (0.15), guideInset inside the band. The old
 * 45%/55% border-lefts read ~3× too dark (#2063). Folder children: one
 * guide at the _FolderTile step (24px). */
.folder-kids {
  /* The 4px bottom spacer moved to li.folder — Flutter's _FolderTile
   * Padding(bottom: 4) wraps the row AND its expanded kids
   * (connections_panel_sidebar.dart:299-302, #2063). */
  margin: 0;
  padding-left: var(--q-tree-folder-indent);
  background-image: linear-gradient(
    to right,
    var(--q-tree-guide) 0 1px,
    transparent 1px
  );
  background-position: var(--q-tree-guide-inset) 0;
  background-size: 1px 100%;
  background-repeat: no-repeat;
}

/* Expanded connection: the object tree sits one under-connection band
 * (20px) in, with the same 0.15 guide line at the band inset. */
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

.hint {
  margin: 6px 4px;
  font-size: 11px;
  color: var(--q-muted-foreground);
}

.hint.err {
  color: var(--q-destructive);
}

.nodes {
  margin: 4px 0 0;
}

.redis-db {
  list-style: none;
  padding: 4px 8px;
  font-size: 12px;
  font-family: var(--q-font-mono);
  color: var(--q-muted-foreground);
}

/* Resize handle — Flutter QueryaSplitHandle fills the whole 6px bar with
 * colors.border@0.15 and paints a 2px colors.ring border while focused
 * (querya_split_handle.dart:114-126). The SplitHandle hairline + primary
 * hover were Tauri additions; --q-ring is colors.ring (accentCyan,
 * querya_theme.dart:74/103). The keyboard resize + focusability come from
 * the panel via fall-through attrs/tabindex (#2063). The extra .connections
 * prefix out-specifies SplitHandle's own scoped rules. */
.connections :deep(.split-handle) {
  background: color-mix(in srgb, var(--q-border) 15%, transparent);
}

.connections :deep(.split-handle)::after {
  content: none;
}

.connections :deep(.split-handle:hover)::after,
.connections :deep(.split-handle:active)::after {
  content: none;
}

.connections :deep(.split-handle:focus-visible) {
  outline: none;
  box-shadow: inset 0 0 0 2px var(--q-ring);
}
</style>
