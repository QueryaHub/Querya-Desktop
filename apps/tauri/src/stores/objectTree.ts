import { defineStore } from "pinia";
import { computed, markRaw, reactive, ref, watch } from "vue";
import {
  dbListChildren,
  formatConnectionError,
  type SqlObjectNode,
} from "../api/connection";
import { demoListChildren } from "../mock/demoCatalog";
import { buildKeyTree, type KeyTreeFolder } from "../ui/redisKeyTree";
import { useConnectionsStore } from "./connections";
import { useRedisDbStore } from "./redisDb";
import { isRelationObjectKind, useShellNavStore } from "./shellNav";

export type TreeUiNode = SqlObjectNode & {
  expanded: boolean;
  /** #2624 — the driver's raw nodes behind a redis db's shaped folder
   * tree: pattern / mode / delimiter edits re-shape these instead of
   * re-scanning the server. Absent on every other node. */
  raw?: SqlObjectNode[];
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
  loaded: boolean;
};

/* #2711 F6 — shared frozen empty slots: a render/computed that finds a
   missing state must reuse ONE frozen identity instead of allocating a
   fresh `[]`/state per render (the QuickSwitcher NO_HITS lesson — a new
   array per evaluation retriggers every watcher on each tree load). */
export const EMPTY_NODES: TreeUiNode[] = Object.freeze(
  [] as TreeUiNode[],
) as TreeUiNode[];
export const EMPTY_TREE_STATE: ConnTreeState = Object.freeze({
  roots: EMPTY_NODES,
  loading: false,
  error: null,
  loaded: false,
});

function emptyState(): ConnTreeState {
  return {
    roots: EMPTY_NODES,
    loading: false,
    error: null,
    loaded: false,
  };
}

/* #2723 — maintained id→node index: toggleExpand/retryNode resolved by id
   with a full depth-first scan per click. Populated wherever nodes are
   built (toUi, the redis shapers) and dropped with the connection's tree
   generation (loadRoots, drop); the walk stays as the fallback for a tree
   whose nodes predate their index entry. */
function toUi(
  nodes: SqlObjectNode[],
  index?: Map<string, TreeUiNode>,
): TreeUiNode[] {
  return nodes.map((n) => {
    const ui: TreeUiNode = {
      ...n,
      expanded: false,
      children: n.expandable
        ? ({ s: "idle" } as const)
        : ({ s: "loaded" as const, items: [] }),
    };
    index?.set(n.id, ui);
    return ui;
  });
}

/* #2624 — redis MATCH glob as a whole-name regex, faithful to the
 * server's SCAN MATCH semantics: `*`, `?`, `[...]` classes (with `^`
 * negation and ranges) and `\x` escapes. Security review: escaping the
 * class brackets as literals made `q[a-z]:*` match nothing the server
 * would have matched. */
const GLOB_META = /[.*+?^${}()|[\]\\]/;

function globEscape(ch: string): string {
  return GLOB_META.test(ch) ? `\\${ch}` : ch;
}

export function globToRegExp(pattern: string): RegExp {
  let body = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      body += ".*";
    } else if (ch === "?") {
      body += ".";
    } else if (ch === "\\" && i + 1 < pattern.length) {
      body += globEscape(pattern[++i]);
    } else if (ch === "[") {
      // A class runs to its `]`; an unterminated `[` is a literal.
      let j = i + 1;
      const neg = pattern[j] === "^" ? "^" : "";
      if (neg) j++;
      let cls = "";
      let closed = false;
      for (; j < pattern.length; j++) {
        if (pattern[j] === "\\" && j + 1 < pattern.length) {
          cls += globEscape(pattern[++j]);
        } else if (pattern[j] === "]") {
          closed = true;
          break;
        } else {
          cls += pattern[j];
        }
      }
      // An empty class (`[]`, `[^]`) stays a literal: JS reads `[]` as
      // never-matching and `[^]` as any-char — neither is SCAN MATCH.
      if (closed && cls !== "") {
        body += `[${neg}${cls}]`;
        i = j;
      } else {
        body += "\\[";
      }
    } else {
      body += globEscape(ch);
    }
  }
  try {
    return new RegExp(`^${body}$`);
  } catch {
    // A bad class range (`[z-a]`) throws RangeError — the server's MATCH
    // would reject it too, so the reshape degrades to never-matching
    // instead of throwing out of the toolbar's v-model setter.
    return /(?!)/;
  }
}

/** #2624 — one redis key row: the full key is the label (selection and
 * the value pane address it), its type rides the badge. */
function redisLeafNode(
  db: string,
  key: string,
  keyType: string,
  index?: Map<string, TreeUiNode>,
): TreeUiNode {
  const node: TreeUiNode = {
    id: `redis:db:${db}:key:${key}`,
    name: key,
    kind: "key",
    parent_id: `redis:db:${db}`,
    expandable: false,
    badge: keyType,
    expanded: false,
    children: { s: "loaded", items: [] },
  };
  index?.set(node.id, node);
  return node;
}

/** #2624 — a delimiter folder over shaped leaves: the count badge is the
 * subtree's key total, children preloaded (the engine groups in memory —
 * the server was scanned once by the parent expand). */
function redisFolderNode(
  db: string,
  parentId: string,
  folder: KeyTreeFolder,
  index?: Map<string, TreeUiNode>,
): TreeUiNode {
  const items: TreeUiNode[] = [];
  for (const sub of folder.folders) {
    items.push(redisFolderNode(db, folder.fullPrefix, sub, index));
  }
  for (const leaf of folder.leaves) {
    items.push(redisLeafNode(db, leaf.meta.key, leaf.meta.keyType, index));
  }
  const total = folder.totalKeyCount;
  const node: TreeUiNode = {
    id: `redis:db:${db}:folder:${folder.fullPrefix}`,
    name: folder.name,
    kind: "folder",
    parent_id: parentId,
    expandable: true,
    badge: `${total} ${total === 1 ? "key" : "keys"}`,
    expanded: false,
    children: { s: "loaded", items },
  };
  index?.set(node.id, node);
  return node;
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

/* C50: the relation-kind set lives in shellNav — one spelling. */
const isRelationKind = isRelationObjectKind;

/** Shared empty relation list — a fresh `[]` per read would retrigger
 * every consumer's computed on each sweep step (#2286 S4 family). */
const NO_RELATIONS: TreeUiNode[] = [];

/** Collect tables/views wherever they hang — under schemas, folder groups
 * or (PG #2109) database → schema branches. One-shot walk for the
 * pre-index fallback below; the steady state is the incremental index. */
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
  /* #2709 — a reactive Map, not a Record: a per-connection state slot is
   * membership, and the Record made every key write a shape change (the
   * proxy had to re-derive the key set). Missing-key gets ARE tracked, so
   * the S9 stateOf-during-computed scar is unchanged. */
  const byConnection = reactive(new Map<string, ConnTreeState>());

  function stateOf(connId: string): ConnTreeState {
    let st = byConnection.get(connId);
    if (!st) {
      st = emptyState();
      byConnection.set(connId, st);
    }
    return st;
  }

  /** #2286 S9: read-only lookup for computeds — `stateOf` writes a key
   * during evaluation, which made every computed that touched it a
   * side-effecting computed. */
  function peek(connId: string): ConnTreeState | undefined {
    return byConnection.get(connId);
  }

  /** #2705 — incremental relations index (tables/views wherever they hang:
   * schemas, folder groups, PG database → schema branches). The old
   * `relations` computed re-walked the whole tree on EVERY `fetchIntoNode`
   * children assignment, so the #2650 idle sweep paid O(n²) walks. Instead
   * each node collects the relation nodes under its freshly loaded subtree
   * exactly once (id-deduped; a retry that swaps in fresh node objects
   * keeps the first occurrence — same id/name, detached proxy), and the
   * consumers read the index through `relRevision`. */
  const relIndex = new Map<
    string,
    { nodes: TreeUiNode[]; seen: Set<string> }
  >();
  const relRevision = ref(0);

  function collectRelations(connId: string, nodes: TreeUiNode[]) {
    let idx = relIndex.get(connId);
    if (idx == null) {
      idx = { nodes: [], seen: new Set() };
      relIndex.set(connId, idx);
    }
    let added = false;
    const walk = (ns: TreeUiNode[]) => {
      for (const n of ns) {
        if (isRelationKind(n.kind)) {
          // Only RELATION nodes are deduped — group nodes must stay
          // walkable (the roots-seed visit marks a schema's id; the sweep's
          // per-node collect still has to descend into it later).
          if (idx!.seen.has(n.id)) continue;
          idx!.seen.add(n.id);
          idx!.nodes.push(n);
          added = true;
        } else if (n.children.s === "loaded") {
          walk(n.children.items);
        }
      }
    };
    walk(nodes);
    if (added) relRevision.value += 1;
  }

  /** #2705 — per-connection relations WITHOUT a tree walk (QuickSwitcher
   * searches every connection, not just the selected one). Tracked on
   * `relRevision`, so the consumer's computed re-runs only when the index
   * actually gained something.
   * The walk fallback covers a tree whose roots were installed WITHOUT a
   * loadRoots/sweep run (an injected test state, a pre-sweep read): once
   * any node of the connection loads, fetchIntoNode builds the index and
   * the fallback stops firing. */
  function relationsFor(connId: string): TreeUiNode[] {
    void relRevision.value;
    const idx = relIndex.get(connId);
    if (idx != null) return idx.nodes;
    const st = peek(connId);
    return st?.loaded ? relationsOf(st.roots) : NO_RELATIONS;
  }

  function isMock(id: string): boolean {
    return Boolean(useConnectionsStore().byId.get(id)?.mock);
  }

  function isRedis(id: string): boolean {
    return useConnectionsStore().byId.get(id)?.driver === "redis";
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
    const st = byConnection.get(connId);
    if (!st) return false;
    return st.roots.filter(
      (r) => r.kind === "database" || r.kind === "schema",
    ).length > 1;
  }

  async function fetchChildren(
    connId: string,
    parentId: string | null,
  ): Promise<SqlObjectNode[]> {
    if (isMock(connId)) return demoListChildren(parentId);
    return dbListChildren(connId, parentId);
  }

  /** #2723 — the per-connection id→node index (see toUi's note). */
  const nodeIndex = new Map<string, Map<string, TreeUiNode>>();

  function indexFor(connId: string): Map<string, TreeUiNode> {
    let idx = nodeIndex.get(connId);
    if (idx == null) {
      idx = new Map();
      nodeIndex.set(connId, idx);
    }
    return idx;
  }

  /** #2723 — O(1) id resolution with the depth-first walk as fallback
   * (a tree whose nodes predate the index, e.g. an injected test state).
   * The index holds the RAW nodes toUi built — wrapped here so a caller's
   * mutation goes through the reactive proxy: Vue caches proxies per
   * target, so this IS the object the tree templates read, and the write
   * triggers (the raw-index mutation left the DOM stale until the next
   * unrelated bump — #2709). */
  function nodeById(connId: string, id: string): TreeUiNode | null {
    const hit = nodeIndex.get(connId)?.get(id);
    if (hit != null) return reactive(hit);
    return findNode(stateOf(connId).roots, id);
  }

  function shapeRedisFor(
    connId: string,
    db: string,
    raw: SqlObjectNode[],
    pattern: string,
    mode: "flat" | "tree",
    delimiter: string,
  ): TreeUiNode[] {
    const index = indexFor(connId);
    // #2746 m2 — a re-shape owns a fresh key tree: prune THIS db's shaped
    // ids so dropped keys don't keep entries forever. Scoped per db — the
    // connection-wide map also holds sibling dbs' shaped ids and every
    // root the raw tree indexed; clearing it all would evict them.
    for (const stale of index.keys()) {
      if (stale.startsWith(`redis:db:${db}:`)) index.delete(stale);
    }
    const re = globToRegExp(pattern.trim() || "*");
    const matched = raw.filter((n) => re.test(n.name));
    if (mode !== "tree") {
      return matched.map((n) =>
        redisLeafNode(db, n.name, n.badge ?? "", index),
      );
    }
    const tree = buildKeyTree(
      matched.map((n) => ({
        key: n.name,
        keyType: n.badge ?? "",
        ttl: { kind: "noExpiry" } as const,
      })),
      delimiter,
    );
    const items: TreeUiNode[] = [];
    for (const folder of tree.rootFolders) {
      items.push(redisFolderNode(db, `redis:db:${db}`, folder, index));
    }
    for (const leaf of tree.rootLeaves) {
      items.push(redisLeafNode(db, leaf.meta.key, leaf.meta.keyType, index));
    }
    return items;
  }

  /** `redis:db:<n>` → the db index (shapeRedis's id namespace). */
  function dbIndexOf(node: { id: string }): number {
    const tail = node.id.split(":").pop() ?? "0";
    const n = Number(tail);
    return Number.isFinite(n) ? n : 0;
  }

  function uiTriple(
    connId: string,
  ): [string, "flat" | "tree", string] {
    const ui = useRedisDbStore().uiFor(connId);
    return [ui.pattern, ui.mode, ui.delimiter];
  }

  /** #2650 — `collapsed` preloads a node's children WITHOUT marking it
   * expanded: the relations index needs the rows cached, the tree must
   * still open step-by-step and one expand renders one level. */
  /** #2650 review — the in-flight fetch per NODE OBJECT: a concurrent user
   * expand and the relations sweep share ONE run, so the sweep can never
   * skip a branch just because the node was mid-loading. The key is the
   * node identity (#2651 review: an id key collides across connections and
   * a superseded roots generation; a WeakMap scopes both). */
  const loadingNodes = new WeakMap<TreeUiNode, Promise<void>>();

  async function expandNode(
    connId: string,
    node: TreeUiNode,
    opts?: { collapsed?: boolean },
  ) {
    if (!opts?.collapsed) node.expanded = true;
    const running = loadingNodes.get(node);
    if (running) return running;
    // Only the idle state fetches — loaded and error views are stable, the
    // Refresh button re-runs the whole tree.
    if (node.children.s !== "idle") return;
    const job = fetchIntoNode(connId, node);
    loadingNodes.set(node, job);
    try {
      await job;
    } finally {
      loadingNodes.delete(node);
    }
  }

  async function fetchIntoNode(connId: string, node: TreeUiNode) {
    node.children = { s: "loading" };
    /* #2778 m1 — drop-during-child-fetch guard, mirroring loadRoots's
     * m1 (one level down): indexFor()/collectRelations() re-create the
     * per-connection maps, so an orphaned completion — a connection
     * dropped while its children were in flight, by a user expand OR
     * the #2650 idle sweep — must not re-seed a nodeIndex/relIndex
     * entry nothing deletes (#2685 orphan class). Security review:
     * membership alone (`has`) would also pass a drop+RE-ADD — the
     * state identity captured here changes on drop AND on re-add
     * (stateOf builds a fresh ConnTreeState). Review round 2: the
     * identity still misses a REFRESH (loadRoots keeps the same state
     * object and swaps `st.roots`), so the load generation is the
     * second dimension — loadRoots bumps it on every fresh roots load,
     * including force refreshes (#2686 m1's lane, at child level). */
    const stAtStart = peek(connId);
    const genAtStart = loadGen.get(connId);
    const owned = () =>
      stAtStart != null &&
      byConnection.get(connId) === stAtStart &&
      loadGen.get(connId) === genAtStart;
    try {
      const raw = await fetchChildren(connId, node.id);
      if (!owned()) return;
      if (isRedis(connId) && node.kind === "database") {
        // #2624: the db row's children ARE the shaped key tree; `raw`
        // keeps the unshaped rows for a toolbar re-shape.
        /* #2709 — the raw rows feed reshapeRedis only (never a template):
         * markRaw keeps them out of the deep proxy — the re-shape reads
         * plain fields, the wrap cost nothing but allocated. */
        node.raw = markRaw(raw);
        node.children = {
          s: "loaded",
          items: shapeRedisFor(
            connId,
            String(dbIndexOf(node)),
            raw,
            ...uiTriple(connId),
          ),
        };
      } else {
        node.children = { s: "loaded", items: toUi(raw, indexFor(connId)) };
      }
      // #2705 — index the freshly loaded subtree's relations now (the walk
      // tests `node` itself first, then descends into its loaded children);
      // the sweep's per-node assignment must not re-walk the whole tree.
      collectRelations(connId, [node]);
    } catch (err) {
      // #2778 m1 — the error lane re-seeds relIndex too (a retried
      // relation node must come back); the same drop guard covers it.
      if (!owned()) return;
      node.children = { s: "error", message: formatConnectionError(err) };
      // #2705 review — a retried RELATION node was evicted from the index
      // before its re-fetch; when the re-fetch fails the node must come
      // BACK, or the table silently leaves the chips/search until the next
      // full refresh (the old full-tree walk always found it).
      if (isRelationKind(node.kind)) collectRelations(connId, [node]);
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

  /** Cache a loaded subtree depth-first so relations of every schema —
   * and of folder groups — are reachable without manual expansion
   * (C14 / C118). Leaves are not expandable, so recursion terminates.
   * #2650: the preload stays COLLAPSED — the tree opens step-by-step. */
  async function loadSubtree(connId: string, nodes: TreeUiNode[]) {
    await Promise.all(
      nodes
        // Relation nodes stop the recursion: consumers need the table
        // list, not its column list — clicking a row expands columns
        // on demand (#2234 review).
        .filter((n) => n.expandable && !isRelationKind(n.kind))
        .map(async (n) => {
          await expandNode(connId, n, { collapsed: true });
          if (n.children.s === "loaded") {
            await loadSubtree(connId, n.children.items);
          }
        }),
    );
  }

  /** #2650 — the relations index (ConnectionHome chips, QuickSwitcher
   * search) needs every schema's relations cached (C14 / C118), but NOT
   * on the connect frame: the sweep runs in idle time after the roots
   * paint, so connect = root level only and expand = one level render. */
  /* #2650 review — the sweep is generation-aware: a refresh/drop between
   * schedule and idle callback supersedes the stale run (the roots array
   * identity is the proof), and a superseded schedule never leaves the
   * guard stuck so the NEXT loadRoots can sweep again. */
  const sweepGen = new Map<string, number>();
  function scheduleSweep(connId: string) {
    const gen = (sweepGen.get(connId) ?? 0) + 1;
    sweepGen.set(connId, gen);
    const rootsAtSchedule = byConnection.get(connId)?.roots;
    const idle: (cb: () => void) => void =
      typeof requestIdleCallback === "function"
        ? (cb) => requestIdleCallback(cb)
        : (cb) => setTimeout(cb, 0);
    idle(() => {
      if (sweepGen.get(connId) !== gen) return;
      const st = byConnection.get(connId);
      const done =
        st && st.roots === rootsAtSchedule
          ? loadSubtree(connId, st.roots)
          : Promise.resolve();
      void done
        .catch(() => {})
        .finally(() => {
          if (sweepGen.get(connId) === gen) sweepGen.delete(connId);
        });
    });
  }

  /* #2686 m1 — per-connection load generation. refresh() during an
     in-flight load starts a SECOND loadRoots; the inflight compare-and-
     delete protects the job entry, but both runs write `st.roots` — the
     last-ARRIVING one used to win over the last-STARTED one. The current
     generation owns every roots/loading/error write below. */
  const loadGen = new Map<string, number>();

  async function loadRoots(connId: string) {
    const st = stateOf(connId);
    const gen = (loadGen.get(connId) ?? 0) + 1;
    loadGen.set(connId, gen);
    const current = () => loadGen.get(connId) === gen;
    st.loading = true;
    st.error = null;
    try {
      await useConnectionsStore().ensureConnected(connId);
      // #2723 — a new roots generation owns the id index: drop the old
      // one and re-seed from the fresh roots (children re-index as they
      // load; the walk fallback covers the gap).
      nodeIndex.delete(connId);
      const raw = await fetchChildren(connId, null);
      // #2686 m1 — the current generation owns the write: a stale run's
      // roots must not land over the fresh generation's.
      if (!current()) return;
      // #2746 m1 — drop-during-load guard: indexFor() re-creates the Map,
      // so an orphaned completion whose connection was dropped mid-load
      // would re-seed an index nothing deletes (the #2685 orphan class).
      // The same guard covers relIndex below — collectRelations() itself
      // has no membership check; the return skips its seeding too.
      if (!byConnection.has(connId)) return;
      st.roots = toUi(raw, indexFor(connId));
      // #2650: connect loads the ROOT level only — children load on the
      // node's expand; the relations index follows in idle time.
      st.loaded = true;
      // #2705 — a new roots generation owns the index: re-seed it from the
      // roots (a sqlite-style tree whose ROOTS ARE tables must index them;
      // the sweep's per-node collect only descends below each root).
      relIndex.delete(connId);
      collectRelations(connId, st.roots);
      relRevision.value += 1;
      scheduleSweep(connId);
    } catch (err) {
      if (!current()) return; // stale generation: its error lane lost the race
      // #2587 family: a dead tunnel replaces the opaque driver error and
      // un-marks the row — the tree's error lane is a surfacing site.
      const msg = await useConnectionsStore().surfaceDriverError(err, connId);
      // The await above can straddle a newer loadRoots — re-check before
      // the error lane writes over the fresh generation (#2686 m1 review).
      if (!current()) return;
      st.error = msg;
      st.roots = [];
      st.loaded = false;
      // #2723 — a failed roots load owns no index either.
      nodeIndex.delete(connId);
      // #2705 — a failed roots load owns no index either: the old
      // generation's relations must not outlive the trees they came from.
      if (relIndex.delete(connId)) relRevision.value += 1;
    } finally {
      // a stale generation must not clear the loading flag of a live one
      if (current()) st.loading = false;
    }
  }

  async function toggleExpand(connId: string, nodeId: string) {
    const node = nodeById(connId, nodeId);
    if (!node || !node.expandable) return;
    if (node.expanded) {
      node.expanded = false;
      return;
    }
    await expandNode(connId, node);
  }

  /** TreeLoadError Retry — reset the node to idle and re-fetch. Resolves
   * the ORIGINAL by id like toggleExpand (#2063 review). */
  async function retryNode(connId: string, nodeId: string) {
    const node = nodeById(connId, nodeId);
    if (!node) return;
    node.children = { s: "idle" };
    // #2705 — the re-fetch installs FRESH node objects under the same ids;
    // evict the retried node from the index (seen + nodes) so the reload
    // re-collects it with current names instead of keeping the stale entry.
    const idx = relIndex.get(connId);
    if (idx != null) {
      idx.seen.delete(node.id);
      const i = idx.nodes.findIndex((n) => n.id === node.id);
      if (i >= 0) idx.nodes.splice(i, 1);
      relRevision.value += 1;
    }
    await expandNode(connId, node);
  }

  function drop(connId: string) {
    byConnection.delete(connId);
    // #2705 — the dropped connection's index must not outlive its tree.
    if (relIndex.delete(connId)) relRevision.value += 1;
    // #2723 — same for the id→node index.
    nodeIndex.delete(connId);
    // #2685 review: an in-flight loadRoots captured the DELETED state
    // object — keeping its job in `inflight` would make the next
    // ensureLoaded return the orphan and leave the fresh state unloaded.
    inflight.delete(connId);
  }

  /** #2624 — re-shape every loaded redis db's key tree from the cached
   * raw rows: the toolbar's pattern / mode / delimiter edits land here.
   * The db rows keep their expanded flag — only their items swap. */
  function reshapeRedis(connId: string) {
    const st = byConnection.get(connId);
    if (!st?.loaded) return;
    for (const root of st.roots) {
      if (root.kind !== "database" || !root.raw) continue;
      root.children = {
        s: "loaded",
        items: shapeRedisFor(
          connId,
          String(dbIndexOf(root)),
          root.raw,
          ...uiTriple(connId),
        ),
      };
    }
  }

  /** #2624 — the tree section label is driver DATA, not a template fork:
   * the NoSQL roots are databases, the SQL roots are objects. */
  function treeSectionLabel(connId: string): string {
    const driver = useConnectionsStore().byId.get(connId)?.driver;
    return driver === "redis" || driver === "mongo" ? "DATABASES" : "OBJECTS";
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
    return (id ? byConnection.get(id)?.roots : undefined) ?? EMPTY_NODES;
  });
  const loading = computed(() => {
    const id = nav.selectedConnectionId;
    return (id ? byConnection.get(id)?.loading : undefined) ?? false;
  });
  const error = computed(() => {
    const id = nav.selectedConnectionId;
    return (id ? byConnection.get(id)?.error : undefined) ?? null;
  });
  /** #2705 — reads the incremental index instead of walking the tree;
   * the revision is the only tracked dep, so a sweep step that loads no
   * new relation does not invalidate the chips' computeds. */
  const relations = computed(() => {
    void relRevision.value;
    const id = connectionId.value;
    if (id == null) return NO_RELATIONS;
    const idx = relIndex.get(id);
    /* Review (#2705): the index array is MUTATED in place (collect pushes)
       — a computed handing out the same reference looks "unchanged" to
       Vue's value-equality check and the consumers' renders never re-run.
       The copy is cheap: invalidations only happen when the index grows. */
    return idx != null ? idx.nodes.slice() : relationsFor(id);
  });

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

  return {
    byConnection,
    connectionId,
    roots,
    relations,
    loading,
    error,
    stateOf,
    peek,
    hasMultipleRootBranches,
    ensureLoaded,
    expandNode,
    toggleExpand,
    retryNode,
    drop,
    refresh,
    relationsFor,
    reshapeRedis,
    treeSectionLabel,
    // #2746 — the index resolution seam, exposed so tests can pin the
    // index's lifecycle (seed on load, prune on re-shape).
    nodeById,
  };
});
