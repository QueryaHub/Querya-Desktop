import { defineStore } from "pinia";
import { computed, reactive, ref } from "vue";
import type { SqlObjectKind } from "../api/connection";
// #2460: the result store owns its own invalidation on a connection
// switch — lazy use inside setSelectedConnection, so the shellNav↔
// queryResult import cycle stays call-time (the gridStaging↔queryResult
// pattern).
import { useQueryResultStore } from "./queryResult";

/** Flutter MainScreen workspace selection — chrome routing, not DB. */
export type WorkspaceSurface =
  | "empty"
  | "connectionHome"
  | "tableObject"
  | "pgObject";

export type HomeStripTab = "overview" | "sql" | "erd";
export type ObjectStripTab = "data" | "relations";

export type RelationKind = "table" | "view" | "materialized_view";

/** Detail-surface kinds. "function"/"procedure" cover the MySQL routine
 * rows too — the surface is shared with Postgres (#2109), the name is
 * historical. "extension"/"foreign_data" are the PG database-level tool
 * rows (#2109 — Flutter pg_tree parity); "database" rows are NOT detail
 * kinds — they only expand/collapse. */
export type PgDetailKind =
  | "function"
  | "procedure"
  | "sequence"
  | "index"
  | "trigger"
  | "type"
  | "folder"
  | "extension"
  | "foreign_data";

export type SelectedObject = {
  connectionId: string;
  name: string;
  kind: RelationKind | PgDetailKind | "collection" | "key";
  /** Stable object id when known (`postgres:function:shop:fn`). */
  objectId?: string;
  schema?: string | null;
};

const RELATION_KINDS = new Set<string>(["table", "view", "materialized_view"]);
const PG_DETAIL_KINDS = new Set<string>([
  "function",
  "procedure",
  "sequence",
  "index",
  "trigger",
  "type",
  "folder",
  "extension",
  "foreign_data",
]);
const PG_SCHEMA_TOOL_FOLDERS = new Set(["Indexes", "Triggers", "Types"]);

export function isRelationObjectKind(kind: string): kind is RelationKind {
  return RELATION_KINDS.has(kind);
}

export function isPgDetailObjectKind(kind: string): kind is PgDetailKind {
  return PG_DETAIL_KINDS.has(kind);
}

/** Detail kinds a tree row can select (audit C50: one set, four callers).
 * The PG database-level tool rows are selectable (#2109 — they open the
 * Extensions / Foreign data detail); database rows are not. */
const SELECTABLE_DETAIL_KINDS = new Set<string>([
  "function",
  "procedure",
  "sequence",
  "index",
  "trigger",
  "type",
  "extension",
  "foreign_data",
]);

/* #2624 — the NoSQL leaves select through the SAME predicate: a
 * collection opens the documents pane, a key the value pane. */
const SELECTABLE_NOSQL_KINDS = new Set<string>(["collection", "key"]);

/** The single selectable predicate: relations, the detail kinds above and
 * the schema tool folders. */
export function isSelectableTreeNode(node: {
  kind: SqlObjectKind;
  name: string;
}): boolean {
  if (RELATION_KINDS.has(node.kind)) return true;
  if (SELECTABLE_DETAIL_KINDS.has(node.kind)) return true;
  if (SELECTABLE_NOSQL_KINDS.has(node.kind)) return true;
  return isPgSchemaToolFolder(node);
}

/* #2624 — the NoSQL leaves keep the workspace on ConnectionHome: the
 * browser view (documents / value editor) swaps its body, the surface
 * route never changes under it. */
export function isNosqlObjectKind(kind: string): boolean {
  return SELECTABLE_NOSQL_KINDS.has(kind);
}

/** Folders that open a schema listing pane (Flutter schema tool rows). */
export function isPgSchemaToolFolder(node: {
  kind: SqlObjectKind;
  name: string;
}): boolean {
  return node.kind === "folder" && PG_SCHEMA_TOOL_FOLDERS.has(node.name);
}

export const useShellNavStore = defineStore("shellNav", () => {
  const selectedConnectionId = ref<string | null>(null);
  const selectedObject = ref<SelectedObject | null>(null);
  const homeTab = ref<HomeStripTab>("overview");
  const objectTab = ref<ObjectStripTab>("data");
  /* #2709 — expanded SERVERS rows as a reactive Set: membership IS the
   * shape (the Record's `expanded[id] = true` writes went through the
   * proxy's key machinery for a plain yes/no). The old "avoids Set→array
   * realloc" rationale was void anyway — expandedConnectionIds rebuilds
   * the array per membership change either way. */
  const expanded = reactive(new Set<string>());

  const surface = computed<WorkspaceSurface>(() => {
    const obj = selectedObject.value;
    if (!obj) {
      return selectedConnectionId.value ? "connectionHome" : "empty";
    }
    if (isNosqlObjectKind(obj.kind)) return "connectionHome";
    return isPgDetailObjectKind(obj.kind) ? "pgObject" : "tableObject";
  });

  /** Snapshot of expanded ids for watchers (stable when membership unchanged). */
  const expandedConnectionIds = computed(() => [...expanded]);

  function isExpanded(id: string): boolean {
    return expanded.has(id);
  }

  /**
   * The ONE write path for the selected connection id. #2460: a
   * different connection is a different result source — the old grid and
   * its in-flight stream belong to the previous one, so any id change
   * (switch, object hand-off, reset-to-empty) resets the store; its
   * generation bump lets the existing guards drop the stale run's feeds
   * and post-await status writes (#2033). Guarded: a re-write of the
   * SAME id must not wipe its result.
   */
  function setSelectedConnection(id: string | null) {
    if (selectedConnectionId.value !== id) {
      useQueryResultStore().reset();
    }
    selectedConnectionId.value = id;
  }

  function selectConnection(id: string | null) {
    setSelectedConnection(id);
    selectedObject.value = null;
    homeTab.value = "overview";
  }

  function selectObject(obj: SelectedObject) {
    setSelectedConnection(obj.connectionId);
    selectedObject.value = obj;
    objectTab.value = "data";
  }

  function clearObject() {
    selectedObject.value = null;
    homeTab.value = "overview";
  }

  function toggleExpanded(id: string) {
    if (expanded.has(id)) expanded.delete(id);
    else expanded.add(id);
  }

  function setExpanded(id: string, on: boolean) {
    if (on) expanded.add(id);
    else expanded.delete(id);
  }

  function reset() {
    // #2460 review parity: reset-to-empty is an id change too (the
    // deleted/closed workspace's result must not outlive it).
    setSelectedConnection(null);
    selectedObject.value = null;
    homeTab.value = "overview";
    objectTab.value = "data";
    expanded.clear();
  }

  return {
    selectedConnectionId,
    selectedObject,
    homeTab,
    objectTab,
    expanded,
    expandedConnectionIds,
    isExpanded,
    surface,
    selectConnection,
    selectObject,
    clearObject,
    toggleExpanded,
    setExpanded,
    reset,
  };
});
