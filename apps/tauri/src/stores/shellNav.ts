import { defineStore } from "pinia";
import { computed, reactive, ref } from "vue";
import type { SqlObjectKind } from "../api/connection";
// #2460: the result store owns its own invalidation on a connection
// switch — lazy use inside selectConnection, so the shellNav↔queryResult
// import cycle stays call-time (the gridStaging↔queryResult pattern).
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
  kind: RelationKind | PgDetailKind;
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

/** The single selectable predicate: relations, the detail kinds above and
 * the schema tool folders. */
export function isSelectableTreeNode(node: {
  kind: SqlObjectKind;
  name: string;
}): boolean {
  if (RELATION_KINDS.has(node.kind)) return true;
  if (SELECTABLE_DETAIL_KINDS.has(node.kind)) return true;
  return isPgSchemaToolFolder(node);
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
  /** Expanded SERVERS rows — Record avoids Set→array realloc on every toggle. */
  const expanded = reactive<Record<string, true>>({});

  const surface = computed<WorkspaceSurface>(() => {
    const obj = selectedObject.value;
    if (!obj) {
      return selectedConnectionId.value ? "connectionHome" : "empty";
    }
    return isPgDetailObjectKind(obj.kind) ? "pgObject" : "tableObject";
  });

  /** Snapshot of expanded ids for watchers (stable when membership unchanged). */
  const expandedConnectionIds = computed(() => Object.keys(expanded));

  function isExpanded(id: string): boolean {
    return expanded[id] === true;
  }

  function selectConnection(id: string | null) {
    if (selectedConnectionId.value !== id) {
      // #2460: a different connection is a different result source — the
      // old grid and its in-flight stream belong to the previous one.
      // reset() bumps the generation, so the stale run's feeds and
      // post-await status writes drop themselves (#2033). Guarded: a
      // re-select of the SAME connection must not wipe its result.
      useQueryResultStore().reset();
    }
    selectedConnectionId.value = id;
    selectedObject.value = null;
    homeTab.value = "overview";
  }

  function selectObject(obj: SelectedObject) {
    selectedConnectionId.value = obj.connectionId;
    selectedObject.value = obj;
    objectTab.value = "data";
  }

  function clearObject() {
    selectedObject.value = null;
    homeTab.value = "overview";
  }

  function toggleExpanded(id: string) {
    if (expanded[id]) delete expanded[id];
    else expanded[id] = true;
  }

  function setExpanded(id: string, on: boolean) {
    if (on) expanded[id] = true;
    else delete expanded[id];
  }

  function reset() {
    selectedConnectionId.value = null;
    selectedObject.value = null;
    homeTab.value = "overview";
    objectTab.value = "data";
    for (const k of Object.keys(expanded)) delete expanded[k];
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
