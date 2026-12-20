<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { storeToRefs } from "pinia";
import { SIDEBAR_MAX, SIDEBAR_MIN, useShellStore } from "../stores/shell";
import {
  connTargetText,
  useConnectionsStore,
  type LiveConnection,
} from "../stores/connections";
import { useFoldersStore } from "../stores/folders";
import { useShellStatusStore } from "../stores/shellStatus";
import {
  useShellNavStore,
} from "../stores/shellNav";
import { useObjectTreeStore } from "../stores/objectTree";
import { useQueryaMotion } from "../motion";
import SplitHandle from "./SplitHandle.vue";
import QueryaContextMenu, { type CtxItem } from "./QueryaContextMenu.vue";
import { QueryaIcon } from "./icons";
import ConnectionRow from "./ConnectionRow.vue";
import {
  SIDEBAR_ICON_CONNECTION,
  SIDEBAR_ICON_EXPAND,
} from "./treeTokens";

const emit = defineEmits<{
  newConnection: [folderId?: string];
  /// #2103: context-menu Edit — the app opens the shared dialog prefilled
  /// for the row (Flutter promptEditConnection).
  editConnection: [connectionId: string];
  /// #2101: the from-URL dialog — a folder's menu keeps the folder scope
  /// (the C18 rule the new-connection item follows).
  newConnectionFromUrl: [folderId?: string];
  newFolder: [];
}>();

const shell = useShellStore();
const connections = useConnectionsStore();
const foldersStore = useFoldersStore();
const nav = useShellNavStore();
const tree = useObjectTreeStore();
const { items } = storeToRefs(connections);
const { folders } = storeToRefs(foldersStore);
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

/* #2075 drag & drop — the panel is the DragTarget owner (Flutter
 * _buildConnectionTile Draggable + _FolderTile DragTarget,
 * connections_panel.dart:904-945, connections_panel_sidebar.dart:257-277):
 * ConnectionRow emits dragstart/dragend, the folder rows and the labelled
 * drop-out slot accept the drop. */
const draggedId = ref<string | null>(null);
const dragOverFolder = ref<string | null>(null);
const dragOverOut = ref(false);

/** #2075 folder rename — inline edit in the folder row, wired from the
 * folder context menu (folders.rename(), connections_panel parity). */
const renamingId = ref<string | null>(null);
const renameDraft = ref("");

const status = useShellStatusStore();

/** Flutter _acceptsDrop (connections_panel.dart:954-960): dropping only
 * highlights/fires when the move changes something — a foldered row does
 * not accept its own folder, a root row does not accept "no folder". */
function acceptsDrop(folderId: string | null): boolean {
  const id = draggedId.value;
  if (id === null) return false;
  const conn = connections.byId.get(id);
  if (!conn) return false;
  return conn.folderId !== folderId;
}

/** dragenter/leave flicker guard — a leave whose relatedTarget is still
 * inside the row must not clear the highlight. */
function stillInside(e: DragEvent, el: EventTarget | null): boolean {
  return (
    el instanceof Node &&
    e.relatedTarget instanceof Node &&
    el.contains(e.relatedTarget)
  );
}

function onRowDragStart(id: string) {
  draggedId.value = id;
}

function clearDrag() {
  draggedId.value = null;
  dragOverFolder.value = null;
  dragOverOut.value = false;
}

function onFolderDragOver(folderId: string) {
  if (acceptsDrop(folderId)) dragOverFolder.value = folderId;
}

function onFolderDragLeave(folderId: string, e: DragEvent) {
  if (stillInside(e, e.currentTarget)) return;
  if (dragOverFolder.value === folderId) dragOverFolder.value = null;
}

function onFolderDrop(folderId: string) {
  if (acceptsDrop(folderId)) {
    connections.moveToFolder(draggedId.value as string, folderId);
    // Flutter _dropConnection expands the folder so the drop is visible
    // (connections_panel.dart:962-972).
    foldersStore.setExpanded(folderId, true);
  }
  clearDrag();
}

function onOutDragOver() {
  if (acceptsDrop(null)) dragOverOut.value = true;
}

function onOutDragLeave(e: DragEvent) {
  if (stillInside(e, e.currentTarget)) return;
  dragOverOut.value = false;
}

function onOutDrop() {
  if (acceptsDrop(null)) connections.moveToFolder(draggedId.value as string, null);
  clearDrag();
}

/** The list itself is a drop target for "no folder" (Flutter's scroll-view
 * DragTarget, connections_panel.dart:1305-1307) — the slot is the labelled
 * affordance for the same action. */
function onListDrop() {
  if (acceptsDrop(null)) connections.moveToFolder(draggedId.value as string, null);
  clearDrag();
}

const dropOutVisible = computed(
  () => draggedId.value !== null && acceptsDrop(null),
);

function startRename(folderId: string) {
  const f = folders.value.find((x) => x.id === folderId);
  if (!f) return;
  renamingId.value = folderId;
  renameDraft.value = f.name;
  void nextTick(() => {
    const input = panelEl.value?.querySelector<HTMLInputElement>(
      ".folder-rename-input",
    );
    input?.focus();
    input?.select();
  });
}

/** The rename draft's Enter/Escape — an IME confirming or cancelling
 * composition fires keydown too; `isComposing` keeps those out of the
 * commit/cancel decision. */
function onRenameKey(e: KeyboardEvent) {
  if (e.isComposing) return;
  if (e.key === "Enter") {
    e.preventDefault();
    commitRename();
  } else if (e.key === "Escape") {
    e.preventDefault();
    cancelRename();
  }
}

/** #2075: rename() throws on a duplicate name — the status bar carries
 * the same error path the store's persist failures use; an empty draft
 * is the store's silent no-op, the row just closes. */
function commitRename() {
  const id = renamingId.value;
  if (id === null) return;
  renamingId.value = null;
  try {
    foldersStore.rename(id, renameDraft.value);
  } catch (err) {
    status.setError(
      err instanceof Error ? err.message : `Rename failed — ${String(err)}`,
    );
  }
}

function cancelRename() {
  renamingId.value = null;
}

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
  /* #2709 — one pass over the connections groups them by folder (the
   * per-folder .filter was O(folders × connections)); connections whose
   * folderId is null land in the root list, which already filtered them. */
  const byFolder = new Map<string, LiveConnection[]>();
  for (const c of filteredConnections.value) {
    if (c.folderId == null) continue;
    const list = byFolder.get(c.folderId);
    if (list) list.push(c);
    else byFolder.set(c.folderId, [c]);
  }
  return folders.value
    .map((f) => {
      const children = byFolder.get(f.id) ?? [];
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
      { id: "new-connection-url", label: "New Connection from URL" },
      // #2075: folders.rename() existed without a UI caller — this is it.
      { id: "rename-folder", label: "Rename folder" },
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
      // #2103: Flutter's connection menus carry "Edit connection…" — the
      // prefilled form on the same dialog the create flow uses.
      { id: "edit", label: "Edit connection…" },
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
        { id: "new-connection-url", label: "New Connection from URL" },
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
  /* #2288 H7: coalesce pointer writes into one per frame — a raw
     pointermove fires faster than the display refreshes, and every write
     re-ran the panel style computed. The pending values land on the
     frame, and onUp flushes whatever the last frame had not. */
  let moveRaf = 0;
  let pendingW = startW;
  let pendingPast = 0;
  const flush = () => {
    moveRaf = 0;
    liveWidth.value = pendingW;
    pastMin = pendingPast;
  };
  const onMove = (ev: PointerEvent) => {
    const rawW = startW + (ev.clientX - startX);
    pendingW = clampWidth(rawW);
    pendingPast = Math.max(0, SIDEBAR_MIN - rawW);
    if (moveRaf === 0) moveRaf = requestAnimationFrame(flush);
  };
  const onUp = () => {
    if (moveRaf !== 0) {
      cancelAnimationFrame(moveRaf);
      moveRaf = 0;
    }
    liveWidth.value = pendingW;
    pastMin = pendingPast;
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
    if (moveRaf !== 0) {
      cancelAnimationFrame(moveRaf);
      moveRaf = 0;
    }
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

function onFolderExpand(id: string, e: MouseEvent) {
  e.stopPropagation();
  foldersStore.toggleExpanded(id);
}

/* ── #2729: tree arrow navigation — the SqlObjectTreeNodes pattern
   (#2142) on the panel's own rows. Focus targets are one per row: the
   folder row (a div — the whole row is the tap target) or the
   connection tile button; the chev buttons stay Tab-reachable but out of
   the arrow walk. Nested object-tree rows bail the walk (.tree guard) —
   their own roving handler owns the press, or one ArrowDown would walk
   two lists. */
function onListKey(e: KeyboardEvent) {
  const list = e.currentTarget as HTMLElement;
  const targets = Array.from(
    list.querySelectorAll<HTMLElement>(
      ".folder-row, .conn-row .conn-main:not([disabled])",
    ),
  );
  if (!targets.length) return;
  const active = document.activeElement as HTMLElement | null;
  // The rename draft's inputs keep their arrows (IME caret, not walk).
  if (active && active.matches("input, textarea")) return;
  // The nested object tree owns its own roving walk (#2142) — a press
  // inside it must not also move the panel's row focus.
  if (active && active.closest(".tree")) return;
  let idx = active ? targets.indexOf(active) : -1;
  const li = active?.closest("li");
  /* #2778 — a focused chevron (Tab-reachable, not a walk target) left
     idx === -1, so ArrowDown/ArrowUp both jumped to row 1. Anchor the
     walk on the focused element's own row before the fallback. */
  if (idx === -1 && li) idx = targets.findIndex((t) => li.contains(t));
  const chev = li?.querySelector<HTMLElement>(".chev");
  switch (e.key) {
    case "ArrowDown":
      e.preventDefault();
      targets[Math.min(idx + 1, targets.length - 1)]?.focus();
      break;
    case "ArrowUp":
      e.preventDefault();
      targets[Math.max(idx - 1, 0)]?.focus();
      break;
    case "ArrowRight":
      if (!li) break;
      e.preventDefault();
      if (!li.classList.contains("expanded")) chev?.click();
      else if (idx >= 0 && idx + 1 < targets.length)
        targets[idx + 1]!.focus();
      break;
    case "ArrowLeft":
      if (!li) break;
      e.preventDefault();
      if (li.classList.contains("expanded")) chev?.click();
      else if (idx > 0) targets[idx - 1]!.focus();
      break;
    case "Enter":
    case " ":
      // The folder row is a div (the whole row is the tap target) —
      // Enter/Space route through its chevron like the pointer does.
      if (active?.classList.contains("folder-row")) {
        e.preventDefault();
        chev?.click();
      }
      break;
    case "Home":
      e.preventDefault();
      targets[0]?.focus();
      break;
    case "End":
      e.preventDefault();
      targets[targets.length - 1]?.focus();
      break;
  }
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
  else if (id === "edit" && t.type === "connection")
    emit("editConnection", t.connectionId);
  else if (id === "new-connection-url")
    emit("newConnectionFromUrl", t.type === "folder" ? t.folderId : undefined);
  else if (id === "new-folder") emit("newFolder");
  else if (id === "rename-folder" && t.type === "folder")
    startRename(t.folderId);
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
  } else if (id === "remove" && t.type === "connection") {
    // #2685: no tree.drop here — connections.disconnect()/removeConnection()
    // tails drop the cache themselves (one contract, not two).
    void connections.removeConnection(t.connectionId);
  } else if (id === "move-root" && t.type === "connection") {
    connections.moveToFolder(t.connectionId, null);
  } else if (id.startsWith("move:") && t.type === "connection") {
    connections.moveToFolder(t.connectionId, id.slice(5));
  }
}

/** Ctrl/Cmd+F — Flutter binds it to the connection filter via CallbackShortcuts
 * (connections_panel.dart:1128-1135). The object-tree search was removed
 * (#2619 re-scope) — this panel filter is the only Ctrl+F owner left. */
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
    aria-labelledby="connections-servers-heading"
  >
    <div class="inner q-glass-bar" @contextmenu="onPanelContext">
      <div class="servers-header" data-testid="connections-servers-header">
        <!-- #2729: the landmark's label IS the heading (aria-labelledby
             target) — a span named nothing. -->
        <h2 id="connections-servers-heading" class="servers-label">SERVERS</h2>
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

      <!-- #2075 Flutter drop slot (connections_panel.dart:1268-1303): a
       * labelled target while a foldered connection is dragged — the
       * fixed slot survives the drop because inserting a child into the
       * list would rebuild the very tile being dragged. -->
      <div
        v-if="dropOutVisible"
        class="drop-out"
        :class="{ over: dragOverOut }"
        data-testid="drop-out-slot"
        @dragover.prevent="onOutDragOver"
        @dragleave="onOutDragLeave"
        @drop.stop.prevent="onOutDrop"
      >
        Drop here to take it out of the folder
      </div>

      <!-- HTML5 drops only fire where the dragover was canceled — the
       * prevent on .body is what makes the list itself a drop target. -->
      <div class="body" @dragover.prevent @drop.prevent="onListDrop">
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

        <!-- #2729: the panel is the primary navigation surface — tree
             semantics + arrow navigation, mirroring SqlObjectTreeNodes
             (#2142). -->
        <ul
          v-else
          class="list"
          role="tree"
          aria-label="Connections"
          data-testid="connections-list"
          @keydown="onListKey"
        >
          <!-- Folders -->
          <li
            v-for="row in folderRows"
            :key="row.folder.id"
            class="folder"
            :class="{
              expanded: row.folder.expanded || row.forceOpen,
              'drop-target': dragOverFolder === row.folder.id,
            }"
            role="treeitem"
            :aria-level="1"
            :aria-expanded="row.folder.expanded || row.forceOpen"
            data-testid="folder-tile"
            @dragover.prevent="onFolderDragOver(row.folder.id)"
            @dragleave="onFolderDragLeave(row.folder.id, $event)"
            @drop.stop.prevent="onFolderDrop(row.folder.id)"
          >
            <!-- Flutter _FolderTile (connections_panel_sidebar.dart:299-341) —
             * the WHOLE row is the InkWell tap target (MouseRegion click
             * cursor, tap anywhere toggles); content Padding(h8,v6), radius 6,
             * chev 16 muted + Gap(2) + folder icon 16 primary + Gap(8) + name
             * 13 foreground at default weight; no count badge. The tile's
             * Padding(bottom:4) lives on the li (.folder, #2063). -->
            <div
              class="folder-row"
              tabindex="0"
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
              <!-- #2075: inline rename — the context menu's Rename item
               * swaps the name for a draft input (Enter/blur commits,
               * Escape cancels); folders.rename() does the write. -->
              <input
                v-if="renamingId === row.folder.id"
                v-model="renameDraft"
                class="folder-rename-input"
                data-testid="folder-rename-input"
                aria-label="Folder name"
                maxlength="64"
                @keydown="onRenameKey"
                @blur="commitRename"
                @click.stop
              />
              <span v-else class="folder-name">{{ row.folder.name }}</span>
            </div>

            <ul
              v-if="row.folder.expanded || row.forceOpen"
              class="folder-kids"
              role="group"
            >
                <!-- #2630 — row-level memo: drag-hover / rename re-renders
                     of the panel re-patch only the row whose conn object
                     or drag state actually changed. -->
                <!-- Nested v-for: the rule latches the outer folder loop and
                     false-positives this element's own v-for+v-memo (Vue
                     memoizes it per iteration). -->
                <!-- eslint-disable vue/valid-v-memo -->
                <ConnectionRow
                  v-for="c in row.children"
                  :key="c.id"
                  v-memo="[c, draggedId === c.id]"
                  :conn="c"
                  :dragging="draggedId === c.id"
                  :tree-level="2"
                  @dragstart="onRowDragStart"
                  @dragend="clearDrag"
                  @contextmenu="(e) => openCtx(e, { type: 'connection', connectionId: c.id })"
                />
                <!-- eslint-enable vue/valid-v-memo -->
            </ul>
          </li>

          <!-- Root connections (no folder) -->
            <ConnectionRow
              v-for="c in rootConnections"
              :key="c.id"
              v-memo="[c, draggedId === c.id]"
              :conn="c"
              :dragging="draggedId === c.id"
              @dragstart="onRowDragStart"
              @dragend="clearDrag"
              @contextmenu="(e) => openCtx(e, { type: 'connection', connectionId: c.id })"
            />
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
  /* Glass chrome (#2612 wave 1): the panel material is `.q-glass-bar`
   * (--q-glass-* tokens); the right border keeps the Flutter
   * colors.border@0.28 width 1 (#2063). */
  border-inline-end: 1px solid var(--q-border-hairline);
}

.servers-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  /* Flutter connections_panel header: LTRB(20, serversHeaderTop=12, 16, 12). */
  padding-block: var(--q-space-3);
  padding-inline: var(--q-space-5) var(--q-space-4);
}

/* Flutter SERVERS label: mono 11px w600, letter-spacing 0.85.
   #2729: it is the panel landmark's heading now — the h2 default margin
   resets to the span's box. */
.servers-label {
  margin: 0;
  font-family: var(--q-font-mono);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.85px;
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
  border-radius: var(--q-radius-md);
  background: color-mix(in srgb, var(--q-muted) 28%, transparent);
}

/* Flutter connections_panel.dart:1195 — outer Padding LTRB(16, 0, 16, 10)
 * around the filter container (#2063). */
.filter-row {
  padding: 0 var(--q-space-4) 10px;
}

/* Flutter connections_panel.dart:1196-1210 — height-28 container, padding
 * symmetric(horizontal: 8), muted@0.22 fill, radius 6, 1px border: border@0.25
 * idle / primary@0.5 when the debounced query is non-empty; search icon and
 * input separated by Gap(6) (#2063). */
.filter-box {
  display: flex;
  align-items: center;
  gap: 6px;
  height: var(--q-control-h-sm);
  padding: 0 var(--q-space-2);
  background: color-mix(in srgb, var(--q-muted) 22%, transparent);
  border: 1px solid var(--q-border-hairline);
  border-radius: var(--q-radius-control);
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
  background: var(--q-border-hairline);
}

/* Flutter connections_panel.dart:1310-1313 — the list sits in a SliverPadding
 * EdgeInsets.symmetric(horizontal: 12, vertical: 12) (#2063). */
.body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: var(--q-space-3);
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
  margin-top: var(--q-space-2);
  padding: 14px var(--q-space-3);
  background: color-mix(in srgb, var(--q-muted) 25%, transparent);
  border: 1px solid var(--q-border-hairline);
  border-radius: var(--q-radius-md);
}

.empty-ico {
  color: var(--q-muted-foreground);
}

.empty-text {
  font-size: 14px;
  color: var(--q-muted-foreground);
}

/* #2598: the tree lists are not bullet lists — the reset the #2265
 * ConnectionRow split dropped (the selectors lost their body to .folder
 * below) put back the UA disc markers AND the UA 40px padding-inline-start
 * on .list, which is what truncated names to 4–5 chars at the default
 * width. */
.list,
.folder-kids {
  list-style: none;
  margin: 0;
  padding: 0;
}

/* Flutter tile spacers — every connection tile carries Padding(bottom: 2)
 * (connections_panel_sidebar.dart:135-137;
 * connections_panel_postgres_connection.dart:162-163) and _FolderTile wraps
 * its row + expanded kids in Padding(bottom: 4)
 * (connections_panel_sidebar.dart:299-302) (#2063). */

.folder {
  margin-bottom: var(--q-space-1);
}

/* Flutter _FolderTile row — InkWell borderRadius 6 with content
 * Padding(h8, v6) (→ ~28px row); the WHOLE row is the tap target (MouseRegion
 * click cursor + InkWell onTap, connections_panel_sidebar.dart:305-341).
 * The tile's 4px bottom spacer lives on li.folder above (#2063). */
.folder-row {
  display: flex;
  align-items: center;
  gap: 2px; /* Flutter Gap(2), chevron → folder icon (:324). */
  padding: 6px var(--q-space-2);
  border-radius: var(--q-radius-control);
  cursor: pointer;
}

/* Theme-default hoverColor — neutral 4% ink (black/white @0.04;
 * connections_panel_sidebar.dart:305-307 leaves hoverColor unset, so the
 * theme default paints) — NOT the object tree's primary@7% (#2063). */
.folder-row:hover {
  background: color-mix(in srgb, var(--q-foreground) 4%, transparent);
}


/* #2075 folder drop target — Flutter _FolderTile DragTarget: 1.5px primary
 * border on radius 6 around the tile while a candidate hovers
 * (connections_panel_sidebar.dart:257-277). An inset shadow so the border
 * never shifts the rows. */
.folder.drop-target {
  border-radius: var(--q-radius-control);
  box-shadow: inset 0 0 0 1.5px var(--q-primary);
}

/* #2075 inline rename draft — the row's own chrome, primary underline as
 * the edit affordance. */
.folder-rename-input {
  flex: 1;
  min-width: 0;
  font: inherit;
  font-size: 13px;
  color: var(--q-foreground);
  background: var(--q-background);
  border: 0;
  border-bottom: 1px solid var(--q-primary);
  border-radius: 0;
  outline: none;
  padding: 0;
}

/* #2075 drop slot — Flutter connections_panel.dart:1274-1303: primary@0.06
 * fill + 1.5px primary@0.4 border idle, @0.18 fill + solid primary border
 * while the candidate is over it; centered 12px primary label. */
.drop-out {
  margin: var(--q-space-2) var(--q-space-3) 0;
  padding: 10px 0;
  border-radius: var(--q-radius-md);
  border: 1.5px solid color-mix(in srgb, var(--q-primary) 40%, transparent);
  background: color-mix(in srgb, var(--q-primary) 6%, transparent);
  color: var(--q-primary);
  font-size: 12px;
  text-align: center;
}

.drop-out.over {
  border-color: var(--q-primary);
  background: color-mix(in srgb, var(--q-primary) 18%, transparent);
}

/* Flutter folder glyph: sidebarConnectionIcon in primary, then Gap(8) before
 * the name (connections_panel_sidebar.dart:325-329) — the shared 2px flex
 * gap covers the first 2px, so 6px of margin completes the 8px (#2063). */
.folder-ico {
  color: var(--q-primary);
  margin-inline-end: 6px;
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





/* Unselected hover — Flutter's theme-default NEUTRAL 4% ink (black/white
 * @0.04) on the radius-20 InkWell, not the object tree's primary@7%
 * (connections_panel_sidebar.dart:10-17; primary@0.07 belongs to
 * querya_connection_tree_row.dart:129 only) (#2063). */

/* Keyboard-focus ink — Flutter focusColor primary@0.14
 * (querya_connection_tree_row.dart:130); --q-tree-row-focus is owned by the
 * sql-tree cluster in tokens.css (#2063). */

/* Selected-connection pill — Flutter _sidebarConnectionShell: the tile
 * (driver glyph + name + meta) wears fill primary@0.16 + 1px border
 * primary@0.26 on radius 20; the chevron stays outside it. Inset shadow
 * so the border never shifts the row. */

/* Selected-row hover — Flutter paints the neutral 4% InkWell ink UNDER the
 * pill fill (InkWell wraps the Container, connections_panel_sidebar.dart:
 * 10-30); a gradient tint layered over the fill reproduces the composite
 * (#2063). */





/* Indent guides — Flutter QueryaTreeIndentGuide: 1px lines on
 * borderSubtle @ guideAlpha (0.15), guideInset inside the band. The old
 * 45%/55% border-lefts read ~3× too dark (#2063). Folder children: one
 * guide at the _FolderTile step (24px). */
.folder-kids {
  /* The 4px bottom spacer moved to li.folder — Flutter's _FolderTile
   * Padding(bottom: 4) wraps the row AND its expanded kids
   * (connections_panel_sidebar.dart:299-302, #2063). */
  margin: 0;
  padding-inline-start: var(--q-tree-folder-indent);
  background-image: linear-gradient(
    to right,
    var(--q-tree-guide) 0 1px,
    transparent 1px
  );
  background-position: var(--q-tree-guide-inset) 0;
  background-size: 1px 100%;
  background-repeat: no-repeat;
}

/* #2754: RTL mirror of the guide (see SqlObjectTreeNodes .kids) —
   anchors to the inline end. Dormant until dir=rtl lands. */
[dir="rtl"] .folder-kids {
  background-image: linear-gradient(
    to left,
    var(--q-tree-guide) 0 1px,
    transparent 1px
  );
  background-position: right var(--q-tree-guide-inset) top;
}

/* Expanded connection: the object tree sits one under-connection band
 * (20px) in, with the same 0.15 guide line at the band inset. */




.nodes {
  margin: var(--q-space-1) 0 0;
}


/* Resize handle — Flutter QueryaSplitHandle fills the whole 6px bar with
 * colors.border@0.15 and paints a 2px colors.ring border while focused
 * (querya_split_handle.dart:114-126). The SplitHandle hairline + primary
 * hover were Tauri additions; --q-ring is colors.ring (accentCyan,
 * querya_theme.dart:74/103). The keyboard resize + focusability come from
 * the panel via fall-through attrs/tabindex (#2063). The extra .connections
 * prefix out-specifies SplitHandle's own scoped rules. */
.connections :deep(.split-handle) {
  background: var(--q-border-guide);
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
