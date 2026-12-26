<script setup lang="ts">
/**
 * The ERD canvas (#2093): the Vue Flow surface plus the editing layer the
 * Flutter canvas has — table groups (Shift/Ctrl/Cmd+click marks, frames),
 * sticky notes, saved views, the find-a-table panel, the density menu and
 * the layout persistence (positions per connection/db/schema, the
 * `erd_layouts` payload). The flow itself stays what #2070 built: dagre
 * cards + the custom relation edge; everything here is editor state the
 * rebuild turns back into nodes.
 */
import {
  computed,
  markRaw,
  nextTick,
  onMounted,
  onUnmounted,
  ref,
  shallowRef,
  watch,
  type CSSProperties,
} from "vue";
import { VueFlow, useVueFlow } from "@vue-flow/core";
import { Controls } from "@vue-flow/controls";
import { toCanvas } from "html-to-image";
import type { Edge, EdgeTypesObject, Node } from "@vue-flow/core";
import "@vue-flow/core/dist/style.css";
import "@vue-flow/core/dist/theme-default.css";
import "@vue-flow/controls/dist/style.css";
import type { ErdSchema } from "../../api/connection";
import {
  createNote,
  decodeLayout,
  emptyLayout,
  encodeLayout,
  HEADER_SLOTS,
  keepOnly,
  matchTables,
  nearestTable,
  NOTE_MIN_HEIGHT,
  NOTE_MIN_WIDTH,
  visibleOf,
  type ErdDetail,
  type ErdGroupDoc,
  type ErdNoteDoc,
  type ErdPoint,
  type ErdSavedLayoutDoc,
} from "./erdModel";
import { ErdEditor } from "./erdEditor";
import {
  frameCoversOthers,
  frameOf,
  gather,
  groupFrameNode,
  noteNode,
  schemaToFlow,
  type ErdGroupNodeData,
  type ErdNoteNodeData,
} from "./layout";
import { erdLayoutRead, erdLayoutWrite } from "../../api/erdLayout";
import { useShellStatusStore } from "../../stores/shellStatus";
import { useQueryaMotion } from "../../motion";
import QueryaContextMenu, { type CtxItem } from "../QueryaContextMenu.vue";
import ErdEdge from "./ErdEdge.vue";
import ErdGroupFrame from "./ErdGroupFrame.vue";
import ErdNoteNode from "./ErdNoteNode.vue";
import ErdTableNode from "./ErdTableNode.vue";
import ErdToolbar from "./ErdToolbar.vue";
import ErdSearchPanel from "./ErdSearchPanel.vue";
import ErdPromptDialog, { type ErdPromptField } from "./ErdPromptDialog.vue";
import { createErdActions } from "./erdActions";
import { readToken } from "./erdExport";

const props = defineProps<{
  schema: ErdSchema | null;
  loading?: boolean;
  error?: string | null;
  /** Where the layout persists (#2093): null where the diagram does not
   * (the demo connection, a neighbourhood view) — Flutter `_persists`. */
  layoutKey?: { connectionId: string; scope: string } | null;
  /** `<database>-erd` — the export save dialog's default name (#2094). */
  fileStem?: string;
}>();

const FLOW_ID = "erd-canvas";
// #2287 G6: shallow — Vue Flow mutates node.position per drag frame; a
// deep ref turned every frame into proxy churn over the whole catalog.
// The flow store drives the transform; these refs carry the data.
const nodes = shallowRef<Node[]>([]);
const edges = shallowRef<Edge[]>([]);
const nodeTypes = {
  erdTable: markRaw(ErdTableNode),
  erdGroupFrame: markRaw(ErdGroupFrame),
  erdNote: markRaw(ErdNoteNode),
};
/* The relation edge is a custom component: the Flutter relation painter's
   route, crow's feet and cardinality labels (#2070). */
const edgeTypes: EdgeTypesObject = { erdEdge: markRaw(ErdEdge) };

// String id, not `{ id }` — the object form is the deprecated `options`
// parameter and logs a Vue Flow warning on every mount (#2864).
const flow = useVueFlow(FLOW_ID);
const {
  fitView,
  setViewport,
  getViewport,
  setCenter,
  screenToFlowCoordinate,
} = flow;
// The fitView pan duration follows the motion level: 200 full / 100
// reduced / 0 off — a hard-coded 200 ignored the preference (#2147).
const motion = useQueryaMotion();

// ---- Editor state -----------------------------------------------------------

const editor = new ErdEditor();
/** Card sizes of the visible schema — the frames, the gather and the
 * note attach read it; rebuilt with every rebuild. */
let sizes: Record<string, ErdPoint> = {};
/** Re-render tick: the editor is a plain port (#1690), so the reactive
 * props the toolbar reads go through this. */
const version = ref(0);
function bump() {
  version.value++;
}

const detail = computed<ErdDetail>(() => {
  void version.value;
  return editor.detail;
});
const markedCount = computed(() => {
  void version.value;
  return editor.marked.size;
});
const hiddenCount = computed(() => {
  void version.value;
  return editor.hidden.size;
});
const views = computed(() => {
  void version.value;
  return editor.views;
});
const activeViewId = computed(() => {
  void version.value;
  return editor.activeView;
});

// ---- Search ------------------------------------------------------------------

const searchOpen = ref(false);
const query = ref("");
const panel = ref<InstanceType<typeof ErdSearchPanel> | null>(null);

/* #2723 — the visible-schema build (map all tables, filter columns, Set
   rebuilds) ran per search keystroke; it changes only with the catalog or
   the editor's hide/collapse/detail state, and every one of those bumps
   `version`. Cache it on (schema identity, version). */
let visibleCache: {
  schema: ErdSchema;
  version: number;
  visible: ErdSchema;
} | null = null;
function visibleSchema(): ErdSchema | null {
  const schema = props.schema;
  if (schema == null) return null;
  if (
    visibleCache?.schema === schema &&
    visibleCache.version === version.value
  ) {
    return visibleCache.visible;
  }
  const visible = visibleOf(schema, {
    hidden: editor.hidden,
    collapsed: editor.collapsed,
    detail: editor.detail,
  });
  visibleCache = { schema, version: version.value, visible };
  return visible;
}

const matches = computed(() => {
  void version.value;
  const q = query.value.trim();
  if (props.schema == null || q === "") return [];
  const visible = visibleSchema();
  if (visible == null) return [];
  return matchTables(visible, q);
});

function openSearch() {
  searchOpen.value = true;
  void nextTick(() => panel.value?.focus());
}

function closeSearch() {
  searchOpen.value = false;
  query.value = "";
}

/** Picks a table from the search: centres it, closes the search and keeps
 * the pick highlighted. */
function pickFromSearch(name: string) {
  const gn = flow.nodes.value.find(
    (n) => n.type === "erdTable" && n.id === name,
  );
  if (gn != null) {
    const w = gn.dimensions?.width ?? sizes[name]?.x ?? 220;
    const h = gn.dimensions?.height ?? sizes[name]?.y ?? 100;
    void setCenter(gn.position.x + w / 2, gn.position.y + h / 2, {
      duration: motion.duration("standard"),
    });
    for (const n of flow.nodes.value) {
      if (n.type === "erdTable") n.selected = n.id === name;
    }
  }
  closeSearch();
}

// ---- The flow rebuild ----------------------------------------------------------

function tableNames(): string[] {
  return (props.schema?.tables ?? []).map((t) => t.name);
}

/** The live positions of every table card (the store is the source during
 * drags — #2287).
 * #2705: the record AND its point objects are mutated in place — a drag
 * frame used to allocate a fresh Record + one {x,y} per table per event
 * (100 tables × frames). Consumers copy before keeping (#2704's snapshot
 * spread, withSavedPositions, the export's {...p}), so the shared record
 * never escapes a synchronous read.
 * shortcut: stale ids linger after a table is removed from the diagram;
 * upgrade to a clear-on-rebuild pass if id churn ever shows up. */
const livePositions: Record<string, ErdPoint> = {};
function collectPositions(): Record<string, ErdPoint> {
  for (const n of flow.nodes.value) {
    if (n.type !== "erdTable") continue;
    const p = livePositions[n.id];
    if (p === undefined) {
      livePositions[n.id] = { x: n.position.x, y: n.position.y };
    } else {
      p.x = n.position.x;
      p.y = n.position.y;
    }
  }
  return livePositions;
}

/** Note documents carry their position in the node — copy it back before a
 * save or a rebuild. */
function syncNotesFromNodes() {
  // #2723: one id→node pass instead of a find per note (O(notes×nodes)).
  const byId = new Map(flow.nodes.value.map((n) => [n.id, n]));
  for (const n of editor.notes) {
    const gn = byId.get(`note-${n.id}`);
    if (gn != null && gn.type === "erdNote") {
      n.x = gn.position.x;
      n.y = gn.position.y;
    }
  }
}

function rebuild(saved: Record<string, ErdPoint> | null) {
  const schema = props.schema;
  if (schema == null) {
    nodes.value = [];
    edges.value = [];
    sizes = {};
    return;
  }
  const visible = visibleOf(schema, {
    hidden: editor.hidden,
    collapsed: editor.collapsed,
    detail: editor.detail,
  });
  const mapped = schemaToFlow(visible, {
    saved,
    headerColors: Object.fromEntries(editor.headerColors),
    collapsed: editor.collapsed,
    marked: editor.marked,
  });
  sizes = mapped.sizes;
  const positions: Record<string, ErdPoint> = {};
  for (const n of mapped.nodes) {
    positions[n.id] = { x: n.position.x, y: n.position.y };
  }
  const groupNodes: Node[] = [];
  for (const g of editor.allGroups(schema)) {
    const node = groupFrameNode(g, positions, sizes, frameHandlers(g));
    if (node != null) groupNodes.push(node);
  }
  const noteNodes: Node[] = editor.notes.map((n) =>
    noteNode(n, noteHandlers(n)),
  );
  // Frames render behind the cards (zIndex), the notes above them.
  nodes.value = [...groupNodes, ...mapped.nodes, ...noteNodes];
  edges.value = mapped.edges;
  bump();
}

// ---- Persistence ----------------------------------------------------------------

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let restoring = false;

/** #2704 M3/m15: a pending save fires against the CURRENT editor + nodes,
 * so cancel it when the scope switches (watch below) or the canvas unmounts. */
function cancelSave() {
  if (saveTimer != null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
}

function currentSnapshot(): ErdSavedLayoutDoc {
  syncNotesFromNodes();
  const vp = getViewport();
  return editor.snapshot(
    collectPositions(),
    vp.zoom,
    { x: vp.x, y: vp.y },
  );
}

/** Saves the layout once the changes pause (the 600 ms debounce of
 * erd_view.dart). A failed write is not an error the user can act on. */
function scheduleSave() {
  if (props.layoutKey == null || restoring || props.schema == null) return;
  if (saveTimer != null) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void saveNow(), 600);
}

async function saveNow() {
  const key = props.layoutKey;
  if (key == null || props.schema == null) return;
  const current = currentSnapshot();
  editor.capture(current, tableNames());
  try {
    await erdLayoutWrite(
      key.connectionId,
      key.scope,
      encodeLayout(editor.toStore()),
    );
  } catch {
    /* Keeping the layout is a convenience. */
  }
}

// ---- Viewport restore -----------------------------------------------------------

// #2287 G12: one fitView per schema load — fitOnce dedupes the racing
// timings (onNodesInitialized vs the schema watch).
let fittedFor: ErdSchema | null = null;
function fitOnce(schema: ErdSchema | null) {
  if (!schema || fittedFor === schema) return;
  fittedFor = schema;
  void fitView({ padding: 0.15, duration: motion.duration("standard") });
}

function applyViewport(s: { scale: number | null; translation: ErdPoint | null }) {
  if (s.scale != null && s.translation != null) {
    restoring = true;
    const done = () => {
      restoring = false;
    };
    void setViewport({ x: s.translation.x, y: s.translation.y, zoom: s.scale }).then(
      done,
      done,
    );
  } else {
    fitOnce(props.schema);
  }
}

// ---- Schema load -----------------------------------------------------------------

const empty = computed(
  () => !props.loading && !props.error && (props.schema?.tables.length ?? 0) === 0,
);

/** C44 pattern (ErdView's loadGen): the stored-document read races when the
 * schema switches fast — one token, the newest run applies, stragglers drop. */
let loadGen = 0;

watch(
  () => props.schema,
  async (schema) => {
    if (!schema) {
      nodes.value = [];
      edges.value = [];
      return;
    }
    const gen = ++loadGen;
    // #2704 M3: the debounced save from the PREVIOUS scope must not fire
    // against the new editor mid-switch.
    cancelSave();
    // The stored document, pruned to the catalog that just loaded: a broken
    // saved layout must not keep the diagram away.
    let restored: ErdSavedLayoutDoc | null = null;
    const key = props.layoutKey;
    if (key != null) {
      try {
        const text = await erdLayoutRead(key.connectionId, key.scope);
        if (gen !== loadGen) return;
        const doc = text == null ? null : decodeLayout(text);
        if (doc != null) {
          restored = editor.load(
            keepOnly(doc, new Set(tableNames())),
            tableNames(),
          );
        }
      } catch {
        restored = null;
      }
    }
    // A fresh editor state; the loaded document (or a view of it) applies.
    editor.marked.clear();
    editor.headerColors.clear();
    if (restored == null) {
      editor.views = [];
      editor.activeView = null;
      editor.base = emptyLayout();
      editor.applyState(emptyLayout(), true);
    } else {
      editor.applyState(restored, true);
    }
    rebuild(restored?.positions ?? null);
    await nextTick();
    applyViewport(restored ?? { scale: null, translation: null });
  },
  { immediate: true },
);

flow.onNodesInitialized(() => {
  fitOnce(props.schema);
});

// ---- Node interactions ---------------------------------------------------------------

/** The dragged table's position at the last drag event — the note follow
 * and the frame updates move by the delta between events. */
const dragLast = new Map<string, ErdPoint>();

function paintMarks() {
  for (const n of flow.nodes.value) {
    if (n.type !== "erdTable") continue;
    n.class = editor.marked.has(n.id) ? "marked" : undefined;
  }
}

/** A click on a card: with Shift, Ctrl or Cmd it marks or unmarks the table
 * for a group, otherwise it picks it. */
function onNodeClick(e: {
  event: MouseEvent | TouchEvent;
  node: { id: string; type?: string };
}) {
  if (e.node.type !== "erdTable") return;
  const ev = e.event as MouseEvent;
  if (ev.shiftKey || ev.ctrlKey || ev.metaKey) {
    editor.toggleMarked(e.node.id);
    paintMarks();
    bump();
    return;
  }
  if (editor.marked.size > 0) {
    editor.marked.clear();
    paintMarks();
    bump();
  }
}

function onNodeContextMenu(e: {
  event: MouseEvent | TouchEvent;
  node: { id: string; type?: string; data?: unknown };
}) {
  const ev = e.event as MouseEvent;
  if (e.node.type === "erdTable") {
    openTableMenu(e.node.id, ev.clientX, ev.clientY);
  } else if (e.node.type === "erdNote") {
    const data = e.node.data as ErdNoteNodeData | undefined;
    if (data != null) openNoteMenu(data.note, ev.clientX, ev.clientY);
  }
}

/* #2723 — drag-start snapshot held through the drag: the id→node index,
   the notes attached to the dragged table and the groups containing it.
   Per mousemove used to re-scan the whole catalog (collectPositions +
   allGroups + a find per member); now the per-frame work is O(affected
   nodes). Built once in onNodeDragStart; null outside a table drag, and
   the callers keep their old full-scan path as the fallback. */
let dragIndex: {
  byId: Map<string, Node>;
  notes: Node[];
  groups: ErdGroupDoc[];
} | null = null;

function updateFramesFor(tableId: string) {
  const schema = props.schema;
  if (schema == null) return;
  const idx = dragIndex;
  const groups =
    idx != null
      ? idx.groups
      : editor.allGroups(schema).filter((g) => g.tables.includes(tableId));
  let positions: Record<string, ErdPoint>;
  if (idx != null) {
    positions = {};
    for (const g of groups) {
      for (const t of g.tables) {
        const n = idx.byId.get(t);
        if (n != null) positions[t] = { x: n.position.x, y: n.position.y };
      }
    }
  } else {
    positions = collectPositions();
  }
  for (const g of groups) {
    const gn =
      idx?.byId.get(`frame-${g.id}`) ??
      flow.nodes.value.find((n) => n.id === `frame-${g.id}`);
    if (gn == null) continue;
    const frame = frameOf(g.tables, positions, sizes);
    if (frame == null) continue;
    gn.position.x = frame.x;
    gn.position.y = frame.y;
    const style = gn.style as CSSProperties | undefined;
    if (style != null) {
      style.width = `${frame.width}px`;
      style.height = `${frame.height}px`;
    }
  }
}

function onNodeDragStart(e: { node: { id: string; type?: string; position: ErdPoint } }) {
  if (e.node.type !== "erdTable") return;
  dragLast.set(e.node.id, { ...e.node.position });
  const byId = new Map<string, Node>();
  const notes: Node[] = [];
  for (const n of flow.nodes.value) {
    byId.set(n.id, n);
    if (n.type === "erdNote") {
      const data = n.data as ErdNoteNodeData | undefined;
      if (data?.note.attachedTo === e.node.id) notes.push(n);
    }
  }
  dragIndex = {
    byId,
    notes,
    groups:
      props.schema == null
        ? []
        : editor
            .allGroups(props.schema)
            .filter((g) => g.tables.includes(e.node.id)),
  };
}

function onNodeDrag(e: { node: { id: string; type?: string; position: ErdPoint } }) {
  if (e.node.type !== "erdTable") return;
  const last = dragLast.get(e.node.id);
  if (last == null) return;
  const dx = e.node.position.x - last.x;
  const dy = e.node.position.y - last.y;
  // #2705: mutate the drag-start copy in place — one fewer point per event.
  last.x = e.node.position.x;
  last.y = e.node.position.y;
  // The notes attached to the table move with it (followTables parity).
  const idx = dragIndex;
  if (idx != null) {
    for (const n of idx.notes) {
      n.position.x += dx;
      n.position.y += dy;
    }
  } else {
    for (const n of flow.nodes.value) {
      if (n.type !== "erdNote") continue;
      const data = n.data as ErdNoteNodeData | undefined;
      if (data?.note.attachedTo === e.node.id) {
        n.position.x += dx;
        n.position.y += dy;
      }
    }
  }
  updateFramesFor(e.node.id);
}

function onNodeDragStop(e: { node: { id: string; type?: string; position: ErdPoint; data?: unknown } }) {
  if (e.node.type === "erdTable") {
    dragLast.delete(e.node.id);
    updateFramesFor(e.node.id);
    dragIndex = null;
    scheduleSave();
    return;
  }
  if (e.node.type === "erdNote") {
    const data = e.node.data as ErdNoteNodeData | undefined;
    if (data != null) {
      data.note.x = e.node.position.x;
      data.note.y = e.node.position.y;
    }
    scheduleSave();
  }
}

function onPaneClick() {
  if (editor.marked.size === 0) return;
  editor.marked.clear();
  paintMarks();
  bump();
}

/** Escape: one step per press — close the search, else drop the marks,
 * else the pick. */
function onKey(e: KeyboardEvent) {
  if (e.defaultPrevented) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
    e.preventDefault();
    openSearch();
    return;
  }
  if (e.key !== "Escape") return;
  if (searchOpen.value) {
    e.preventDefault();
    closeSearch();
    return;
  }
  if (editor.marked.size > 0) {
    editor.marked.clear();
    paintMarks();
    bump();
    return;
  }
  for (const n of flow.nodes.value) {
    if (n.type === "erdTable") n.selected = false;
  }
}
onMounted(() => window.addEventListener("keydown", onKey));
onUnmounted(() => {
  window.removeEventListener("keydown", onKey);
  cancelSave(); // #2704 m15: the timer must not fire after the unmount
});

// ---- Group frame handlers (the title's gestures) ------------------------------------

let frameDrag: {
  members: Record<string, ErdPoint>;
  frame: ErdPoint;
  /** #2723: id→node index built at drag start — the per-frame member and
   * frame-node lookups used to find through the whole node list. */
  byId: Map<string, Node>;
} | null = null;

function frameHandlers(group: ErdGroupDoc): Partial<ErdGroupNodeData> {
  const isSchema = group.id.startsWith("schema:");
  return {
    onTitleDragStart() {
      if (isSchema) return;
      const members: Record<string, ErdPoint> = {};
      const byId = new Map<string, Node>();
      for (const n of flow.nodes.value) byId.set(n.id, n);
      for (const t of group.tables) {
        const gn = byId.get(t);
        if (gn != null && gn.type === "erdTable") {
          members[t] = { x: gn.position.x, y: gn.position.y };
        }
      }
      const frameNode = byId.get(`frame-${group.id}`);
      frameDrag = {
        members,
        frame:
          frameNode != null
            ? { x: frameNode.position.x, y: frameNode.position.y }
            : { x: 0, y: 0 },
        byId,
      };
    },
    onTitleDrag(dx: number, dy: number) {
      const drag = frameDrag;
      if (drag == null) return;
      const zoom = getViewport().zoom;
      const k = zoom === 0 ? 1 : zoom;
      for (const [t, start] of Object.entries(drag.members)) {
        const gn = drag.byId.get(t);
        if (gn == null) continue;
        gn.position.x = start.x + dx / k;
        gn.position.y = start.y + dy / k;
      }
      const frameNode = drag.byId.get(`frame-${group.id}`);
      if (frameNode != null) {
        frameNode.position.x = drag.frame.x + dx / k;
        frameNode.position.y = drag.frame.y + dy / k;
      }
    },
    onTitleDragEnd() {
      if (frameDrag == null) return;
      frameDrag = null;
      scheduleSave();
    },
    onTitleMenu(clientX: number, clientY: number) {
      openGroupMenu(group, clientX, clientY);
    },
  };
}

/** The notes attached to a table move with it — the resize handler keeps
 * the note document (the editor's own object) in step. */
function noteHandlers(note: ErdNoteDoc): Partial<ErdNoteNodeData> {
  return {
    onResize(dx: number, dy: number) {
      const zoom = getViewport().zoom;
      const k = zoom === 0 ? 1 : zoom;
      note.width = Math.max(NOTE_MIN_WIDTH, note.width + dx / k);
      note.height = Math.max(NOTE_MIN_HEIGHT, note.height + dy / k);
      const gn = flow.nodes.value.find((n) => n.id === `note-${note.id}`);
      const style = gn?.style as CSSProperties | undefined;
      if (style != null) {
        style.width = `${note.width}px`;
        style.height = `${note.height}px`;
      }
    },
    onResizeEnd() {
      scheduleSave();
    },
    onMenu(clientX: number, clientY: number) {
      openNoteMenu(note, clientX, clientY);
    },
  };
}

// ---- The context menus ----------------------------------------------------------------

type MenuTarget =
  | { kind: "table"; table: string }
  | { kind: "group"; group: ErdGroupDoc }
  | { kind: "note"; note: ErdNoteDoc };

const menu = ref<{ open: boolean; x: number; y: number; items: CtxItem[] }>({
  open: false,
  x: 0,
  y: 0,
  items: [],
});
let menuTarget: MenuTarget | null = null;

/** The "Colour" submenu: an optional clearing entry (its id carries an empty
 * slot) and the five palette slots. A group's menu passes null — a group
 * always has a colour (erd_group_frame.dart parity), and an empty slot would
 * round-trip away the group. */
function colorChildren(prefix: string, clearLabel: string | null): CtxItem[] {
  const items: CtxItem[] =
    clearLabel == null ? [] : [{ id: `${prefix}:`, label: clearLabel }];
  HEADER_SLOTS.forEach((slot, i) => {
    items.push({ id: `${prefix}:${slot}`, label: `Colour ${i + 1}` });
  });
  return items;
}

function openTableMenu(table: string, x: number, y: number) {
  const current = editor.groupOf(table);
  const markedTables = new Set([...editor.marked, table]);
  const others = editor.groups.filter((g) => g.id !== current?.id);
  const items: CtxItem[] = [
    { id: "copy", label: "Copy name" },
    {
      id: "collapse",
      label: editor.collapsed.has(table) ? "Expand" : "Collapse",
    },
    { id: "hide", label: "Hide from diagram" },
    {
      id: "group-new",
      label:
        markedTables.size === 1
          ? "New group…"
          : `Group ${markedTables.size} tables…`,
    },
  ];
  if (others.length > 0) {
    items.push({
      id: "group-add",
      label: "Add to group",
      children: others.map((g) => ({ id: `group-add:${g.id}`, label: g.name })),
    });
  }
  if (current != null) {
    items.push({ id: "group-remove", label: `Remove from ${current.name}` });
  }
  items.push({
    id: "color",
    label: "Header colour",
    children: colorChildren("color", "Default"),
  });
  menuTarget = { kind: "table", table };
  openMenu(items, x, y);
}

function openGroupMenu(group: ErdGroupDoc, x: number, y: number) {
  menuTarget = { kind: "group", group };
  openMenu(
    [
      { id: "group-edit", label: "Rename / note…" },
      // A group always has a colour (erd_group_frame.dart parity): five
      // slots, no None — an empty slot would round-trip away the group.
      {
        id: "group-color",
        label: "Colour",
        children: HEADER_SLOTS.map((slot, i) => ({
          id: `group-color:${slot}`,
          label: `Colour ${i + 1}`,
        })),
      },
      { id: "group-ungroup", label: "Ungroup" },
    ],
    x,
    y,
  );
}

function openNoteMenu(note: ErdNoteDoc, x: number, y: number) {
  menuTarget = { kind: "note", note };
  const attach: CtxItem =
    note.attachedTo == null
      ? { id: "note-attach", label: "Attach to nearest table" }
      : { id: "note-detach", label: `Detach from ${note.attachedTo}` };
  openMenu(
    [
      { id: "note-edit", label: "Edit note…" },
      { id: "note-color", label: "Colour", children: colorChildren("note-color", "None") },
      attach,
      { id: "note-delete", label: "Delete note" },
    ],
    x,
    y,
  );
}

function openMenu(items: CtxItem[], x: number, y: number) {
  menu.value = { open: true, x, y, items };
}

function onMenuSelect(id: string) {
  const target = menuTarget;
  if (target == null) return;
  switch (target.kind) {
    case "table":
      onTableMenuSelect(id, target.table);
      break;
    case "group":
      onGroupMenuSelect(id, target.group);
      break;
    case "note":
      onNoteMenuSelect(id, target.note);
      break;
  }
}

function onTableMenuSelect(id: string, table: string) {
  if (id === "copy") {
    // Denied permission (or a missing API) — the same voice
    // ConfirmDialog/DdlDialog use (#2471/#2533/#2565), instead of an
    // unhandled rejection (#2573).
    void navigator.clipboard
      ?.writeText(table)
      .catch(() => useShellStatusStore().setError("Clipboard unavailable"));
    return;
  }
  if (id === "collapse") {
    editor.toggleCollapsed(table);
    rebuild(collectPositions());
    scheduleSave();
    return;
  }
  if (id === "hide") {
    editor.hide(table);
    rebuild(collectPositions());
    scheduleSave();
    return;
  }
  if (id === "group-new") {
    const tables = [...editor.marked, table];
    dialog.value = { kind: "group-new", tables };
    return;
  }
  if (id.startsWith("group-add:")) {
    const gid = id.slice("group-add:".length);
    editor.addToGroup(gid, new Set([...editor.marked, table]));
    rebuild(collectPositions());
    scheduleSave();
    return;
  }
  if (id === "group-remove") {
    editor.removeFromGroup(table);
    rebuild(collectPositions());
    scheduleSave();
    return;
  }
  if (id.startsWith("color:")) {
    const slot = id.slice("color:".length);
    editor.setHeaderColor(table, slot === "" ? null : slot);
    rebuild(collectPositions());
    scheduleSave();
  }
}

function onGroupMenuSelect(id: string, group: ErdGroupDoc) {
  if (id === "group-edit") {
    dialog.value = { kind: "group-edit", id: group.id };
    return;
  }
  if (id.startsWith("group-color:")) {
    const slot = id.slice("group-color:".length);
    editor.updateGroup(group.id, (g) => ({ ...g, color: slot }));
    rebuild(collectPositions());
    scheduleSave();
    return;
  }
  if (id === "group-ungroup") {
    editor.ungroup(group.id);
    rebuild(collectPositions());
    scheduleSave();
  }
}

function onNoteMenuSelect(id: string, note: ErdNoteDoc) {
  if (id === "note-edit") {
    dialog.value = { kind: "note-edit", id: note.id };
    return;
  }
  if (id.startsWith("note-color:")) {
    const slot = id.slice("note-color:".length);
    editor.updateNote(note.id, (n) => ({ ...n, color: slot === "" ? null : slot }));
    rebuild(collectPositions());
    scheduleSave();
    return;
  }
  if (id === "note-attach") {
    const t = nearestTable(
      note,
      collectPositions(),
      sizes,
      visibleOf(props.schema ?? { tables: [], relations: [] }, {
        hidden: editor.hidden,
        collapsed: editor.collapsed,
        detail: editor.detail,
      }).tables,
    );
    if (t != null) {
      editor.updateNote(note.id, (n) => ({ ...n, attachedTo: t }));
      scheduleSave();
    }
    return;
  }
  if (id === "note-detach") {
    editor.updateNote(note.id, (n) => ({ ...n, attachedTo: null }));
    scheduleSave();
    return;
  }
  if (id === "note-delete") {
    editor.deleteNote(note.id);
    rebuild(collectPositions());
    scheduleSave();
  }
}

// ---- The dialogs ------------------------------------------------------------------------

type DialogState =
  | { kind: "group-new"; tables: string[] }
  | { kind: "group-edit"; id: string }
  | { kind: "note-new" }
  | { kind: "note-edit"; id: string }
  | { kind: "view-new" }
  | { kind: "view-rename"; id: string };

const dialog = ref<DialogState | null>(null);

const GROUP_HINT =
  "A frame around the tables on the diagram. Kept in Querya, not in the database.";
const NOTE_HINT =
  '**bold** and lines starting with "- " work. Kept in Querya, not in the database.';

const dialogView = computed<{
  title: string;
  action: string;
  hint?: string;
  fields: ErdPromptField[];
  // The switch below is exhaustive over DialogState (all six kinds return);
  // the rule cannot see union exhaustiveness.
  // eslint-disable-next-line vue/return-in-computed-property
} | null>(() => {
  void version.value;
  const d = dialog.value;
  if (d == null) return null;
  switch (d.kind) {
    case "group-new":
      return {
        title: "New group",
        action: "Create",
        hint: GROUP_HINT,
        fields: [
          { key: "name", label: "Group name", placeholder: "Group name", value: editor.nextGroupName() },
          { key: "note", label: "Note (optional)", placeholder: "Note (optional)" },
        ],
      };
    case "group-edit": {
      const g = editor.groups.find((x) => x.id === d.id);
      return {
        title: "Edit group",
        action: "Save",
        hint: GROUP_HINT,
        fields: [
          { key: "name", label: "Group name", value: g?.name ?? "" },
          { key: "note", label: "Note (optional)", value: g?.note ?? "" },
        ],
      };
    }
    case "note-new":
      return {
        title: "New note",
        action: "Add",
        hint: NOTE_HINT,
        fields: [{ key: "text", label: "Note", placeholder: "Note", multiline: true }],
      };
    case "note-edit": {
      const n = editor.notes.find((x) => x.id === d.id);
      return {
        title: "Edit note",
        action: "Save",
        hint: NOTE_HINT,
        fields: [{ key: "text", label: "Note", value: n?.text ?? "", multiline: true }],
      };
    }
    case "view-new":
      return {
        title: "New view",
        action: "Save",
        fields: [
          { key: "name", label: "View name", value: `View ${editor.views.length + 1}` },
        ],
      };
    case "view-rename": {
      const v = editor.views.find((x) => x.id === d.id);
      return {
        title: "Rename view",
        action: "Rename",
        fields: [{ key: "name", label: "View name", value: v?.name ?? "" }],
      };
    }
  }
});

/** The viewport centre in flow coordinates — a new note lands there. */
function canvasCentre(): ErdPoint {
  const el = flow.viewportRef.value;
  if (el == null) return { x: 0, y: 0 };
  const r = el.getBoundingClientRect();
  return screenToFlowCoordinate({ x: r.width / 2, y: r.height / 2 });
}

/** A group frame that would cover other cards: the group's tables are
 * packed into one block, the other cards stay (#1282 parity). */
function gatherIfCovering(id: string) {
  const g = editor.groups.find((x) => x.id === id);
  if (g == null) return;
  const positions = collectPositions();
  if (!frameCoversOthers(g.tables, positions, sizes)) return;
  const moved = gather(g.tables, positions, sizes);
  if (moved == null) return;
  syncNotesFromNodes();
  rebuild({ ...positions, ...moved });
}

function onDialogSubmit(values: Record<string, string>) {
  const d = dialog.value;
  if (d == null) return;
  switch (d.kind) {
    case "group-new": {
      const name = (values.name ?? "").trim();
      const note = (values.note ?? "").trim();
      editor.createGroup(
        new Set(d.tables),
        tableNames(),
        name,
        note === "" ? null : note,
      );
      const id = editor.groups[editor.groups.length - 1]?.id;
      if (id != null) gatherIfCovering(id);
      rebuild(collectPositions());
      scheduleSave();
      return;
    }
    case "group-edit": {
      const name = (values.name ?? "").trim();
      const note = (values.note ?? "").trim();
      editor.updateGroup(d.id, (g) => ({
        ...g,
        name,
        note: note === "" ? null : note,
      }));
      rebuild(collectPositions());
      scheduleSave();
      return;
    }
    case "note-new": {
      editor.addNote(
        createNote(editor.notes, values.text ?? "", canvasCentre()),
      );
      rebuild(collectPositions());
      scheduleSave();
      return;
    }
    case "note-edit": {
      editor.updateNote(d.id, (n) => ({ ...n, text: values.text ?? "" }));
      rebuild(collectPositions());
      scheduleSave();
      return;
    }
    case "view-new": {
      const name = (values.name ?? "").trim();
      if (name === "") return;
      const current = currentSnapshot();
      editor.capture(current, tableNames());
      editor.addViewFromCurrent(name, current, tableNames());
      bump();
      scheduleSave();
      return;
    }
    case "view-rename": {
      const name = (values.name ?? "").trim();
      if (name !== "") editor.renameView(d.id, name);
      bump();
      scheduleSave();
      return;
    }
  }
}

// ---- The views and the toolbar --------------------------------------------------------

function switchView(id: string | null) {
  if (props.schema == null || id === editor.activeView) return;
  const current = currentSnapshot();
  editor.capture(current, tableNames());
  const target = editor.stateOfView(id, tableNames());
  if (target == null) return;
  editor.applyState(target, false);
  editor.marked.clear();
  rebuild(target.positions);
  applyViewport(target);
  scheduleSave();
}

function deleteView() {
  const id = editor.activeView;
  if (id == null) return;
  editor.removeView(id);
  editor.activeView = null;
  editor.applyState(editor.base, false);
  editor.marked.clear();
  rebuild(editor.base.positions);
  applyViewport(editor.base);
  scheduleSave();
}

function onDetail(d: ErdDetail) {
  if (d === editor.detail) return;
  editor.detail = d;
  rebuild(collectPositions());
  scheduleSave();
}

function onShowHidden() {
  editor.hidden.clear();
  rebuild(collectPositions());
  scheduleSave();
}

function onGroupMarked() {
  if (editor.marked.size === 0) return;
  dialog.value = { kind: "group-new", tables: [...editor.marked] };
}

const ready = computed(
  () =>
    !props.loading &&
    props.error == null &&
    (props.schema?.tables.length ?? 0) > 0,
);
const canManageViews = computed(() => ready.value && props.layoutKey != null);

/* ── #2094: export + auto-layout wiring ─────────────────────────────── */

const flowHost = ref<HTMLElement | null>(null);

const actions = createErdActions({
  getSchema: () => props.schema,
  getPositions: () =>
    new Map(
      Object.entries(collectPositions()).map(([id, p]) => [id, { ...p }]),
    ),
  getGroups: () => editor.groups,
  getFrameGroups: () => editor.allGroups(props.schema),
  getNotes: () => editor.notes,
  getHeaderColors: () => Object.fromEntries(editor.headerColors),
  // #2704 M2: the SVG writer draws what the canvas draws.
  visibleSchema: () =>
    props.schema == null
      ? null
      : visibleOf(props.schema, {
          hidden: editor.hidden,
          collapsed: editor.collapsed,
          detail: editor.detail,
        }),
  captureCanvas: async () => {
    const el = flowHost.value;
    if (el == null) return null;
    const before = getViewport();
    // Fit first: only-render-visible-elements keeps off-screen nodes out
    // of the DOM, and the export is the WHOLE diagram, not the view.
    await fitView({ padding: 0.15, duration: 0 });
    await nextTick();
    await new Promise((r) =>
      requestAnimationFrame(() => requestAnimationFrame(r)),
    );
    try {
      return await toCanvas(el, {
        backgroundColor: readToken("--q-canvas", "#ffffff"),
        // The zoom Controls and the search overlay are screen chrome, not
        // diagram content.
        filter: (node) =>
          !(
            node instanceof Element &&
            (node.classList.contains("vue-flow__controls") ||
              node.classList.contains("search-overlay"))
          ),
      });
    } finally {
      setViewport(before);
    }
  },
  relayout: (mappedNodes) => {
    // The auto-layout re-run (#2094) lands a fresh table flow; the frames
    // and notes re-derive from the new positions (#2093 rebuild).
    const positions: Record<string, ErdPoint> = {};
    for (const n of mappedNodes) {
      positions[n.id] = { x: n.position.x, y: n.position.y };
    }
    rebuild(positions);
  },
  refit: () => {
    void fitView({
      padding: 0.15,
      duration: motion.duration("standard"),
    });
  },
  fileStem: () => props.fileStem ?? "erd",
});
</script>

<template>
  <div class="erd-editor" data-testid="erd-editor">
    <ErdToolbar
      :ready="ready"
      :detail="detail"
      :marked-count="markedCount"
      :hidden-count="hiddenCount"
      :views="views"
      :active-view-id="activeViewId"
      :can-manage-views="canManageViews"
      @detail="onDetail"
      @show-all="switchView(null)"
      @switch-view="switchView"
      @new-view="dialog = { kind: 'view-new' }"
      @rename-view="
        dialog = activeViewId != null ? { kind: 'view-rename', id: activeViewId } : null
      "
      @delete-view="deleteView"
      @add-note="dialog = { kind: 'note-new' }"
      @group-marked="onGroupMarked"
      @show-hidden="onShowHidden"
      @open-search="openSearch"
      @auto-layout="actions.autoLayout()"
      @export-action="actions.run($event)"
    />
    <div ref="flowHost" class="erd-canvas" data-testid="erd-canvas">
      <div v-if="loading" class="banner q-glass-card">Loading schema…</div>
      <div v-else-if="error" class="banner err q-glass-card">{{ error }}</div>
      <div v-else-if="empty" class="banner q-glass-card">
        No tables to diagram.
      </div>
      <VueFlow
        :id="FLOW_ID"
        v-model:nodes="nodes"
        v-model:edges="edges"
        :node-types="nodeTypes"
        :edge-types="edgeTypes"
        :nodes-draggable="true"
        :nodes-connectable="false"
        :elements-selectable="true"
        :min-zoom="0.2"
        :max-zoom="2"
        :only-render-visible-elements="true"
        class="flow"
        @node-click="onNodeClick"
        @node-context-menu="onNodeContextMenu"
        @node-drag-start="onNodeDragStart"
        @node-drag="onNodeDrag"
        @node-drag-stop="onNodeDragStop"
        @pane-click="onPaneClick"
        @move-end="scheduleSave"
      >
        <!-- No dot grid: the Flutter canvas is a plain surface (#2070 — the
             Tauri-only Background pattern had no counterpart). -->
        <Controls position="bottom-left" />
      </VueFlow>
      <div v-if="searchOpen" class="search-overlay">
        <ErdSearchPanel
          ref="panel"
          :matches="matches"
          :has-query="query.trim() !== ''"
          @change="query = $event"
          @pick="pickFromSearch"
          @close="closeSearch"
        />
      </div>
    </div>
    <QueryaContextMenu
      :open="menu.open"
      :x="menu.x"
      :y="menu.y"
      :items="menu.items"
      @close="menu.open = false"
      @select="onMenuSelect"
    />
    <ErdPromptDialog
      :open="dialog != null"
      :title="dialogView?.title ?? ''"
      :action="dialogView?.action ?? ''"
      :hint="dialogView?.hint"
      :fields="dialogView?.fields ?? []"
      @close="dialog = null"
      @submit="onDialogSubmit"
    />
  </div>
</template>

<style scoped>
.erd-editor {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.erd-canvas {
  position: relative;
  flex: 1;
  min-height: 0;
  background: var(--q-canvas);
}

.flow {
  width: 100%;
  height: 100%;
}

.search-overlay {
  position: absolute;
  /* Component-local; same layer as .banner by intent — the two float over
     the canvas without overlapping (top-left vs top-centre). */
  z-index: 5;
  top: 12px;
  inset-inline-start: 12px;
}

.banner {
  position: absolute;
  z-index: 5;
  top: 12px;
  /* RTL-safe centring (App.vue .toast-host): auto inline margins. */
  inset-inline: 0;
  margin-inline: auto;
  width: max-content;
  padding: 6px 12px;
  border-radius: var(--q-radius-sm);
  /* #2869: canvas-overlay card — the glass recipe (#2864 find-card
     precedent), not the #2635 hairline: q-glass-card carries the fill +
     blur, the box rides --q-glass-border + --q-shadow-md. */
  border: 1px solid var(--q-glass-border);
  box-shadow: var(--q-shadow-md);
  color: var(--q-muted-foreground);
  font-size: var(--q-text-sm);
  pointer-events: none;
}

.banner.err {
  color: var(--q-destructive);
}

/* #2869: canvas-overlay panel — glass-border + shadow-md like the banner
   and the find-card. The buttons keep their opaque --q-surface fill and
   hairline dividers: inner controls, not the panel's own box. */
:deep(.vue-flow__controls) {
  box-shadow: var(--q-shadow-md);
  border-radius: var(--q-radius-sm);
  overflow: hidden;
  border: 1px solid var(--q-glass-border);
}

:deep(.vue-flow__controls-button) {
  background: var(--q-surface);
  border: 0;
  border-bottom: 1px solid var(--q-border-hairline);
  fill: var(--q-foreground);
}

:deep(.vue-flow__edge-path) {
  stroke: var(--q-primary);
}

:deep(.vue-flow__edge-textbg) {
  fill: var(--q-canvas);
}

/* A table marked for a group (Shift/Ctrl/Cmd + click). */
:deep(.vue-flow__node.marked .erd-table) {
  border-color: var(--q-primary);
  box-shadow: 0 0 0 2px
    color-mix(in srgb, var(--q-primary) 45%, transparent);
}
</style>