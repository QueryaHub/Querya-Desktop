import { defineStore } from "pinia";
import { computed, reactive, watch, type ComputedRef } from "vue";
import {
  dbListChildren,
  formatConnectionError,
  type SqlObjectNode,
} from "../api/connection";
import { demoListChildren } from "../mock/demoCatalog";
import { useConnectionsStore } from "./connections";
import { isRelationObjectKind, useShellNavStore } from "./shellNav";

export type TreeUiNode = SqlObjectNode & {
  expanded: boolean;
  /**
   * One field, four states (#2117): the old `loading` + `children: T[]|null`
   * + `error` pile made loading∧error, expanded∧¬children and the null-vs-[]
   * convention representable at once.
   */
  children:
    | { s: "idle" }
    | { s: "loading" }
    | { s: "loaded"; items: TreeUiNode[] }
    | { s: "error"; message: string };
};

type ConnTreeState = {
  roots: TreeUiNode[];
  loading: boolean;
  error: string | null;
  filter: string;
  loaded: boolean;
};

function emptyState(): ConnTreeState {
  return {
    roots: [],
    loading: false,
    error: null,
    filter: "",
    loaded: false,
  };
}

function toUi(nodes: SqlObjectNode[]): TreeUiNode[] {
  return nodes.map((n) => ({
    ...n,
    expanded: false,
    children: n.expandable ? ({ s: "idle" } as const) : { s: "loaded" as const, items: [] },
  }));
}

function findNode(nodes: TreeUiNode[], id: string): TreeUiNode | null {
  for (const n of nodes) {
    if (n.id === id) return n;
    if (n.children.s === "loaded") {
      const hit = findNode(n.children.items, id);
      if (hit) return hit;
    }
  }
  return null;
}

/** Keep nodes that match `q` or have a matching descendant. */
export function filterTree(nodes: TreeUiNode[], q: string): TreeUiNode[] {
  if (!q) return nodes;
  const out: TreeUiNode[] = [];
  for (const n of nodes) {
    const nameHit = n.name.toLowerCase().includes(q);
    const kids =
      n.children.s === "loaded"
        ? filterTree(n.children.items, q)
        : null;
    const kidHit = (kids?.length ?? 0) > 0;
    if (nameHit || kidHit) {
      // #2286 S10: reuse the node when the projection is identical. A
      // leaf carries no caret, so the forced `expanded` is a no-op there
      // and a matching leaf goes out by reference — the spread clone per
      // surviving node per keystroke was the cost the per-connection
      // memo could not amortize.
      const leaf = !n.expandable;
      const expanded = leaf ? n.expanded : nameHit || kidHit || n.expanded;
      const children =
        !leaf && kids ? { s: "loaded" as const, items: kids } : n.children;
      if (expanded === n.expanded && children === n.children) {
        out.push(n);
      } else {
        out.push({ ...n, expanded, children });
      }
    }
  }
  return out;
}

/* C50: the relation-kind set lives in shellNav — one spelling. */
const isRelationKind = isRelationObjectKind;

/** Collect tables/views wherever they hang — under schemas, folder groups
 * or (PG #2109) database → schema branches. The walk follows loaded
 * children, so the extra database level needs no special case. */
function relationsOf(roots: TreeUiNode[]): TreeUiNode[] {
  const out: TreeUiNode[] = [];
  function walk(nodes: TreeUiNode[]) {
    for (const n of nodes) {
      if (isRelationKind(n.kind)) out.push(n);
      if (n.children.s === "loaded") walk(n.children.items);
    }
  }
  walk(roots);
  return out;
}

/**
 * Per-connection object tree cache so multiple SERVERS rows can stay expanded
 * (Flutter `_expandedConnections` behavior).
 */
export const useObjectTreeStore = defineStore("objectTree", () => {
  const byConnection = reactive<Record<string, ConnTreeState>>({});

  function stateOf(connId: string): ConnTreeState {
    if (!byConnection[connId]) byConnection[connId] = emptyState();
    return byConnection[connId]!;
  }

  /** #2286 S9: read-only lookup for computeds — `stateOf` writes a key
   * during evaluation, which made every computed that touched it a
   * side-effecting computed. */
  function peek(connId: string): ConnTreeState | undefined {
    return byConnection[connId];
  }

  function isMock(id: string): boolean {
    return Boolean(useConnectionsStore().byId.get(id)?.mock);
  }

  function isRedis(id: string): boolean {
    return useConnectionsStore().byId.get(id)?.driver === "redis";
  }

  function isMongo(id: string): boolean {
    return useConnectionsStore().byId.get(id)?.driver === "mongo";
  }

  /**
   * #2109 review: does this connection's tree expose MORE THAN ONE root
   * branch — PG databases (roots of kind "database") or MySQL schemas
   * (roots of kind "schema")? relationsOf spans every branch, so on a
   * multi-root server same-named relations are ambiguous — the
   * ConnectionHome chips and the QuickSwitcher rows append the node's
   * database/schema as a qualifier. Cheap: a roots-kind count, and a
   * plain read (no stateOf write, #2286 S9).
   */
  function hasMultipleRootBranches(connId: string): boolean {
    const st = byConnection[connId];
    if (!st) return false;
    return st.roots.filter(
      (r) => r.kind === "database" || r.kind === "schema",
    ).length > 1;
  }

  function isNosqlBrowser(id: string): boolean {
    return isRedis(id) || isMongo(id);
  }

  async function fetchChildren(
    connId: string,
    parentId: string | null,
  ): Promise<SqlObjectNode[]> {
    if (isMock(connId)) return demoListChildren(parentId);
    if (isNosqlBrowser(connId)) return [];
    return dbListChildren(connId, parentId);
  }

  async function expandNode(connId: string, node: TreeUiNode) {
    node.expanded = true;
    // Only the idle state fetches — loaded and error views are stable, the
    // Refresh button re-runs the whole tree.
    if (node.children.s !== "idle") return;
    node.children = { s: "loading" };
    try {
      node.children = {
        s: "loaded",
        items: toUi(await fetchChildren(connId, node.id)),
      };
    } catch (err) {
      node.children = { s: "error", message: formatConnectionError(err) };
    }
  }

  /** In-flight runs per connection — the selection and expansion watchers
   * can race the same load; they share one run instead of doubling the
   * fetches (#2234 review). */
  const inflight = new Map<string, Promise<void>>();

  async function ensureLoaded(connId: string, force = false) {
    const st = stateOf(connId);
    if (st.loaded && !force) return;
    const running = inflight.get(connId);
    if (running && !force) return running;
    const job = loadRoots(connId);
    inflight.set(connId, job);
    try {
      await job;
    } finally {
      // Compare-and-delete: a force load started mid-flight owns the entry
      // now, and the settled job must not drop it (#2234 review).
      if (inflight.get(connId) === job) inflight.delete(connId);
    }
  }

  /** Expand a loaded subtree depth-first so relations of every schema —
   * and of folder groups — are reachable without manual expansion
   * (C14 / C118). Leaves are not expandable, so recursion terminates. */
  async function loadSubtree(connId: string, nodes: TreeUiNode[]) {
    await Promise.all(
      nodes
        // Relation nodes stop the recursion: consumers need the table
        // list, not its column list — clicking a row expands columns
        // on demand (#2234 review).
        .filter((n) => n.expandable && !isRelationKind(n.kind))
        .map(async (n) => {
          await expandNode(connId, n);
          if (n.children.s === "loaded") {
            await loadSubtree(connId, n.children.items);
          }
        }),
    );
  }

  async function loadRoots(connId: string) {
    const st = stateOf(connId);
    st.loading = true;
    st.error = null;
    try {
      await useConnectionsStore().ensureConnected(connId);
      // Redis/Mongo use dedicated browser panes — no SQL object tree.
      if (isNosqlBrowser(connId)) {
        st.roots = [];
        st.loaded = true;
        return;
      }
      st.roots = toUi(await fetchChildren(connId, null));
      // C14 / C118: relations and the switcher read *loaded* tree nodes, so
      // the whole subtree loads here instead of waiting for manual
      // expansion — single-schema and multi-schema alike.
      await loadSubtree(connId, st.roots);
      st.loaded = true;
    } catch (err) {
      st.error = formatConnectionError(err);
      st.roots = [];
      st.loaded = false;
    } finally {
      st.loading = false;
    }
  }

  async function loadFor(id: string | null, force = false) {
    if (!id) return;
    await ensureLoaded(id, force);
  }

  async function toggleExpand(connId: string, nodeId: string) {
    const st = stateOf(connId);
    const node = findNode(st.roots, nodeId);
    if (!node || !node.expandable) return;
    if (node.expanded) {
      node.expanded = false;
      return;
    }
    await expandNode(connId, node);
  }

  /** TreeLoadError Retry — reset the node to idle and re-fetch. Resolves
   * the ORIGINAL by id like toggleExpand: a filtered tree renders clones
   * (filterTree spreads), so mutating the rendered node would leave the
   * store untouched and the retry invisible (#2063 review). */
  async function retryNode(connId: string, nodeId: string) {
    const node = findNode(stateOf(connId).roots, nodeId);
    if (!node) return;
    node.children = { s: "idle" };
    await expandNode(connId, node);
  }

  function setFilter(connId: string, value: string) {
    stateOf(connId).filter = value;
  }

  function drop(connId: string) {
    delete byConnection[connId];
    filteredByConn.delete(connId);
  }

  function refresh(connId: string) {
    return ensureLoaded(connId, true);
  }

  const nav = useShellNavStore();

  /** Selected connection — for ConnectionHome / QuickSwitcher. */
  const connectionId = computed(() => nav.selectedConnectionId);
  // #2286 S9: plain reads — no state creation during computed evaluation.
  const roots = computed(() => {
    const id = nav.selectedConnectionId;
    return (id ? byConnection[id]?.roots : undefined) ?? [];
  });
  const loading = computed(() => {
    const id = nav.selectedConnectionId;
    return (id ? byConnection[id]?.loading : undefined) ?? false;
  });
  const error = computed(() => {
    const id = nav.selectedConnectionId;
    return (id ? byConnection[id]?.error : undefined) ?? null;
  });
  const filter = computed({
    get: () => {
      const id = nav.selectedConnectionId;
      return (id ? byConnection[id]?.filter : undefined) ?? "";
    },
    set: (v: string) => {
      const id = nav.selectedConnectionId;
      if (id) setFilter(id, v);
    },
  });
  const relations = computed(() => relationsOf(roots.value));

  watch(
    () => nav.selectedConnectionId,
    (id) => {
      if (id) void ensureLoaded(id);
    },
    { immediate: true },
  );

  watch(
    () => nav.expandedConnectionIds,
    (ids) => {
      // #2293 S13: the watcher fires on ANY toggle and used to run
      // ensureLoaded for every expanded id — peek first, load only the
      // not-yet-loaded ones.
      for (const id of ids) {
        if (!peek(id)?.loaded) void ensureLoaded(id);
      }
    },
    { immediate: true },
  );

  /** #2286 S2: one memo PER connection — the old single computed re-ran
   * for ALL connections on any tree/filter change (ConnectionRow reads it
   * per row, so one keystroke in one sidebar re-filtered every expanded
   * tree). Each entry invalidates on its own connection's state only. */
  const filteredByConn = new Map<string, ComputedRef<TreeUiNode[]>>();

  function filteredRootsFor(connId: string): TreeUiNode[] {
    let memo = filteredByConn.get(connId);
    if (!memo) {
      memo = computed(() => {
        const st = byConnection[connId];
        const q = st?.filter.trim().toLowerCase() ?? "";
        return st && q ? filterTree(st.roots, q) : (st?.roots ?? []);
      });
      filteredByConn.set(connId, memo);
    }
    return memo.value;
  }

  return {
    byConnection,
    connectionId,
    roots,
    relations,
    loading,
    error,
    filter,
    filteredRootsFor,
    stateOf,
    peek,
    hasMultipleRootBranches,
    ensureLoaded,
    loadFor,
    expandNode,
    toggleExpand,
    retryNode,
    setFilter,
    drop,
    refresh,
    relationsOf,
  };
});
