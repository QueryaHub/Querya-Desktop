//! #2624 — the universal root tree: the NoSQL drivers' flat wire rows
//! become the SAME tree shape the SQL trees render (folders over leaves,
//! driver metadata as badges), and the redis toolbar's pattern / mode /
//! delimiter edits re-shape the cached rows instead of rescanning.
import { effect, nextTick } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SqlObjectNode } from "../api/connection";
import { dbListChildren, profilesDelete } from "../api/connection";
import { sshTunnelList } from "../api/sshTunnel";
import { useConnectionsStore } from "./connections";
import { globToRegExp, useObjectTreeStore } from "./objectTree";
import { useRedisDbStore } from "./redisDb";
import { useShellNavStore } from "./shellNav";

vi.mock("../api/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/connection")>()),
  dbListChildren: vi.fn(),
  // #2685: the connections store's disconnect/remove tails run in these
  // tests — the session/profile commands must not reach the unstubbed
  // jsdom invoke.
  dbDisconnect: vi.fn(async () => {}),
  profilesDelete: vi.fn(async () => true),
  // The drop forces loadRoots to re-connect before re-fetching — the
  // postgres connect command joins the stub set for the same reason.
  profilesConnectPostgres: vi.fn(async () => ({
    id: "c1",
    driver: "postgres",
    name: "local pg",
    host: "127.0.0.1",
    port: 5432,
    database_name: "shop",
    username: "u",
  })),
}));

vi.mock("../api/sshTunnel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/sshTunnel")>()),
  sshTunnelList: vi.fn(),
}));

let pinia: ReturnType<typeof createPinia>;

function seed(driver: "redis" | "mongo"): void {
  const conns = useConnectionsStore();
  conns.byId.set("c1", {
    id: "c1",
    name: `local ${driver}`,
    driver,
    host: "127.0.0.1",
    port: driver === "redis" ? 6379 : 27017,
    database: "0",
    connected: true,
  } as never);
  vi.mocked(sshTunnelList).mockResolvedValue([]);
}

function node(
  id: string,
  name: string,
  kind: SqlObjectNode["kind"],
  extra: Partial<SqlObjectNode> = {},
): SqlObjectNode {
  return { id, name, kind, expandable: false, ...extra };
}

/* #2663 C9 — the sweep's idle scheduling is a CONTRACT, not a race: stub
 * requestIdleCallback with a manual queue so the sweep tests flush it
 * deterministically instead of sleeping on a real 20ms timer (the old
 * `setTimeout(r, 20)` waits flaked whenever a loaded box outran the sleep).
 * `flush()` runs every queued idle callback, then yields ONE macrotask tick,
 * which drains the sweep's whole microtask chain (the mocked fetches resolve
 * as microtasks). Pair with the afterEach's vi.unstubAllGlobals(). */
function stubIdleQueue(): {
  flush: () => Promise<void>;
  flushOne: () => Promise<void>;
} {
  const queued: Array<() => void> = [];
  vi.stubGlobal("requestIdleCallback", (cb: () => void) => {
    queued.push(cb);
    return queued.length;
  });
  // One macrotask tick drains the sweep's whole microtask chain (the
  // mocked fetches resolve as microtasks).
  const tick = () => new Promise((r) => setTimeout(r, 0));
  return {
    async flush() {
      for (const cb of queued.splice(0)) cb();
      await tick();
    },
    /* Runs ONE queued callback (queue order = schedule order) — lets the
       #2663 A2 test observe the stale generation's callback in isolation,
       before the fresh one. */
    async flushOne() {
      const [cb] = queued.splice(0, 1);
      cb?.();
      await tick();
    },
  };
}

const REDIS_DB = node("redis:db:0", "db0", "database", {
  expandable: true,
  badge: "5 keys",
});
const REDIS_KEYS: SqlObjectNode[] = [
  node("redis:db:0:key:user:100:profile", "user:100:profile", "key", {
    badge: "string",
  }),
  node("redis:db:0:key:user:100:email", "user:100:email", "key", {
    badge: "hash",
  }),
  node("redis:db:0:key:session:abc", "session:abc", "key", {
    badge: "string",
  }),
  node("redis:db:0:key:plain", "plain", "key", { badge: "string" }),
];

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
  vi.mocked(dbListChildren).mockReset();
  vi.mocked(dbListChildren).mockImplementation(
    (_id: string, parent?: string | null) =>
      Promise.resolve(parent === null ? [REDIS_DB] : REDIS_KEYS),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  // #2663 C9 — the stubIdleQueue's requestIdleCallback stub goes with it.
  vi.unstubAllGlobals();
});

describe("redis key-tree shaping (#2624)", () => {
  it("flat mode renders the driver rows as leaves with the type badge", async () => {
    seed("redis");
    const tree = useObjectTreeStore();
    await tree.ensureLoaded("c1");
    const db = tree.peek("c1")!.roots[0]!;
    expect(db.kind).toBe("database");
    expect(db.badge).toBe("5 keys");

    await tree.expandNode("c1", db);
    const items = db.children.s === "loaded" ? db.children.items : [];
    expect(items.map((n) => n.kind)).toEqual(["key", "key", "key", "key"]);
    expect(items.map((n) => n.name)).toEqual([
      "user:100:profile",
      "user:100:email",
      "session:abc",
      "plain",
    ]);
    expect(items[0]!.badge).toBe("string");
    expect(items[1]!.badge).toBe("hash");
  });

  it("tree mode splits on the delimiter and counts each subtree", async () => {
    seed("redis");
    useRedisDbStore().setMode("c1", "tree");
    const tree = useObjectTreeStore();
    await tree.ensureLoaded("c1");
    const db = tree.peek("c1")!.roots[0]!;
    await tree.expandNode("c1", db);

    const items = db.children.s === "loaded" ? db.children.items : [];
    const folders = items.filter((n) => n.kind === "folder");
    // The engine sorts folders case-insensitively: session < user.
    expect(folders.map((n) => n.name)).toEqual(["session", "user"]);
    // The count is the subtree total, pluralised like the old center list.
    expect(folders[0]!.badge).toBe("1 key");
    expect(folders[1]!.badge).toBe("2 keys");
    // Expanding a folder reveals its subtree (children ride preloaded):
    // user → the 100 folder → the two leaf keys.
    const user = folders[1]!;
    await tree.expandNode("c1", user);
    const userKids = user.children.s === "loaded" ? user.children.items : [];
    expect(userKids.map((n) => [n.kind, n.name])).toEqual([
      ["folder", "100"],
    ]);
    const hundred = userKids[0]!;
    await tree.expandNode("c1", hundred);
    const kids =
      hundred.children.s === "loaded" ? hundred.children.items : [];
    // Leaves sort case-insensitively inside the folder.
    expect(kids.map((n) => n.name)).toEqual(["user:100:email", "user:100:profile"]);
  });

  it("the MATCH pattern filters the leaves before shaping", async () => {
    seed("redis");
    useRedisDbStore().setPattern("c1", "session:*");
    const tree = useObjectTreeStore();
    await tree.ensureLoaded("c1");
    const db = tree.peek("c1")!.roots[0]!;
    await tree.expandNode("c1", db);
    const items = db.children.s === "loaded" ? db.children.items : [];
    expect(items.map((n) => n.name)).toEqual(["session:abc"]);
  });

  it("a toolbar edit re-shapes the cached rows without a rescan", async () => {
    seed("redis");
    const tree = useObjectTreeStore();
    await tree.ensureLoaded("c1");
    const db = tree.peek("c1")!.roots[0]!;
    await tree.expandNode("c1", db);
    const scans = vi.mocked(dbListChildren).mock.calls.length;

    useRedisDbStore().setMode("c1", "tree");
    tree.reshapeRedis("c1");
    const items = db.children.s === "loaded" ? db.children.items : [];
    expect(items.some((n) => n.kind === "folder")).toBe(true);
    expect(vi.mocked(dbListChildren).mock.calls.length).toBe(scans);
  });

  /* #2746 m2 — the re-shape owns a fresh key tree: ids the new pattern
     dropped must not keep index entries (the index silently grew with
     every key ever displayed). */
  it("#2746 m2: a re-shape prunes the dropped keys from the id index", async () => {
    seed("redis");
    const tree = useObjectTreeStore();
    await tree.ensureLoaded("c1");
    const db = tree.peek("c1")!.roots[0]!;
    await tree.expandNode("c1", db);
    expect(tree.nodeById("c1", "redis:db:0:key:plain")).not.toBeNull();

    useRedisDbStore().setPattern("c1", "session:*");
    tree.reshapeRedis("c1");
    expect(tree.nodeById("c1", "redis:db:0:key:plain")).toBeNull();
    // The kept key still resolves through the index.
    expect(tree.nodeById("c1", "redis:db:0:key:session:abc")?.name).toBe(
      "session:abc",
    );
  });
});

describe("mongo collections ride the universal tree (#2624)", () => {
  it("collection rows keep the driver's doc-count badge", async () => {
    seed("mongo");
    vi.mocked(dbListChildren).mockImplementation(
      (_id: string, parent?: string | null) =>
        Promise.resolve(
          parent === null
            ? [node("mongo:db:querya", "querya", "database", { expandable: true })]
            : [
                node("mongo:db:querya:coll:users", "users", "collection", {
                  schema: "querya",
                  badge: "100",
                }),
              ],
        ),
    );
    const tree = useObjectTreeStore();
    await tree.ensureLoaded("c1");
    const db = tree.peek("c1")!.roots[0]!;
    await tree.expandNode("c1", db);
    const items = db.children.s === "loaded" ? db.children.items : [];
    expect(items[0]!.kind).toBe("collection");
    expect(items[0]!.badge).toBe("100");
  });
});
describe("globToRegExp — redis MATCH semantics", () => {
  const matches = (pattern: string, key: string) =>
    globToRegExp(pattern).test(key);

  it("star and question mark are the wildcards", () => {
    expect(matches("*", "anything")).toBe(true);
    expect(matches("user:*", "user:3")).toBe(true);
    expect(matches("user:*", "server:3")).toBe(false);
    expect(matches("a?c", "abc")).toBe(true);
    expect(matches("a?c", "abbc")).toBe(false);
  });

  it("character classes, negation and ranges behave like SCAN MATCH", () => {
    expect(matches("[ab]:*", "a:1")).toBe(true);
    expect(matches("[ab]:*", "c:1")).toBe(false);
    expect(matches("[^a]:*", "c:1")).toBe(true);
    expect(matches("[^a]:*", "a:1")).toBe(false);
    expect(matches("q[a-z]:*", "qu:1")).toBe(true);
    expect(matches("q[a-z]:*", "qU:1")).toBe(false);
  });

  it("backslash escapes a literal metacharacter", () => {
    expect(matches("\\*log", "*log")).toBe(true);
    expect(matches("\\*log", "a log")).toBe(false);
    expect(matches("a\\[b\\]", "a[b]")).toBe(true);
  });

  it("an unterminated bracket stays a literal", () => {
    expect(matches("[abc", "[abc")).toBe(true);
    expect(matches("[abc", "a")).toBe(false);
  });

  it("an empty class and a bad range degrade instead of throwing", () => {
    expect(matches("[]", "[]")).toBe(true);
    expect(matches("[]", "a")).toBe(false);
    expect(matches("[^]", "[^]")).toBe(true);
    expect(() => globToRegExp("[z-a]")).not.toThrow();
    expect(matches("[z-a]", "z-a")).toBe(false);
  });
});

describe("lazy step-by-step expansion (#2650)", () => {
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    const conns = useConnectionsStore();
    conns.byId.set("c1", {
      id: "c1",
      name: "local pg",
      driver: "postgres",
      host: "127.0.0.1",
      port: 5432,
      database: "shop",
      connected: true,
    } as never);
    vi.mocked(sshTunnelList).mockResolvedValue([]);
  });

  const SQL_TREE: [string | null, SqlObjectNode[]][] = [
    [null, [node("db:shop", "shop", "database", { expandable: true })]],
    [
      "db:shop",
      [node("db:shop:sch", "public", "schema", { expandable: true })],
    ],
    [
      "db:shop:sch",
      [node("db:shop:sch:t", "Tables", "folder", { expandable: true })],
    ],
    ["db:shop:sch:t", [node("db:shop:sch:t:users", "users", "table")]],
  ];

  function mockSqlTree() {
    vi.mocked(dbListChildren).mockImplementation(async (_id, parentId) => {
      const hit = SQL_TREE.find(([p]) => p === parentId);
      return hit ? hit[1] : [];
    });
  }

  it("connect loads the root level only — no subtree sweep on the frame", async () => {
    mockSqlTree();
    const tree = useObjectTreeStore();
    await tree.ensureLoaded("c1");
    expect(tree.peek("c1")!.roots).toHaveLength(1);
    expect(tree.peek("c1")!.roots[0]!.children.s).toBe("idle");
  });

  it("the relations index sweeps COLLAPSED — rows cached, nodes closed", async () => {
    mockSqlTree();
    const idle = stubIdleQueue();
    const tree = useObjectTreeStore();
    await tree.ensureLoaded("c1");
    await idle.flush(); // #2663 C9 — deterministic, no real-timer sleep
    const db = tree.peek("c1")!.roots[0]!;
    expect(db.children.s).toBe("loaded");
    expect(db.expanded).toBe(false);
    // #2705: the incremental index (relationsFor) — the sweep's per-node
    // loads collect here instead of a full-tree walk per assignment.
    const relations = tree.relationsFor("c1");
    expect(relations.map((n) => n.name)).toEqual(["users"]);
  });

  /* #2663 A2 — the sweep's generation guard as a TEST (house rule: frame
   * contracts as tests; the guard shipped in 5ed90569's commit message but
   * nothing pinned it): a force refresh between schedule and the idle
   * callback supersedes the stale sweep — the stale generation never walks,
   * the fresh one walks the tree exactly once. */
  it("a superseded sweep is skipped — only the fresh generation walks", async () => {
    mockSqlTree();
    const idle = stubIdleQueue();
    const tree = useObjectTreeStore();
    await tree.ensureLoaded("c1"); // schedules sweep generation 1
    await tree.refresh("c1"); // new roots generation + schedules generation 2
    const childIds = () =>
      vi
        .mocked(dbListChildren)
        .mock.calls.filter((c) => c[1] !== null)
        .map((c) => c[1]);
    // The callbacks fire in schedule order: the STALE generation's runs
    // first and must walk NOTHING (both guards return before loadSubtree —
    // without them it would walk the fresh tree and this first assertion
    // sees its fetches).
    await idle.flushOne();
    expect(childIds()).toEqual([]);
    // The fresh generation's callback walks exactly once:
    // db:shop → schema → Tables; the users table is a leaf.
    await idle.flushOne();
    expect(childIds()).toEqual(["db:shop", "db:shop:sch", "db:shop:sch:t"]);
    // And the fresh sweep really ran: the relations index is populated.
    expect(tree.relationsFor("c1").map((n) => n.name)).toEqual(["users"]);
  });

  it("#2705: the relations computed reads the index and drops with the connection", async () => {
    mockSqlTree();
    const idle = stubIdleQueue();
    const tree = useObjectTreeStore();
    const nav = useShellNavStore();
    nav.selectedConnectionId = "c1";
    await tree.ensureLoaded("c1");
    await idle.flush(); // #2663 C9 — deterministic, no real-timer sleep
    expect(tree.relations.map((n) => n.name)).toEqual(["users"]);
    tree.drop("c1");
    expect(tree.relations).toHaveLength(0);
  });

  it("#2705: root-level relations seed the index (flat roots, no schema level)", async () => {
    // A sqlite-style tree whose ROOTS ARE tables: the sweep skips relation
    // roots, so the index must be seeded from the roots themselves.
    vi.mocked(dbListChildren).mockImplementation(async (_id, parentId) =>
      parentId === null ? [node("t:users", "users", "table")] : [],
    );
    const tree = useObjectTreeStore();
    await tree.ensureLoaded("c1");
    expect(tree.relationsFor("c1").map((n) => n.name)).toEqual(["users"]);
    expect(tree.relations.map((n) => n.name)).toEqual([]); // nothing selected
    useShellNavStore().selectConnection("c1");
    expect(tree.relations.map((n) => n.name)).toEqual(["users"]);
  });

  it("#2705 review: a failed retry of a relation node keeps it in the index", async () => {
    mockSqlTree();
    const idle = stubIdleQueue();
    const tree = useObjectTreeStore();
    await tree.ensureLoaded("c1");
    await idle.flush(); // the idle sweep — #2663 C9, deterministic
    expect(tree.relationsFor("c1").map((n) => n.name)).toEqual(["users"]);
    // The table's OWN re-fetch fails: the eviction before the re-fetch must
    // not lose the entry — the old full-tree walk always found the table.
    vi.mocked(dbListChildren).mockImplementation(async (_id, parentId) => {
      if (parentId === "db:shop:sch:t:users") throw new Error("boom");
      const hit = SQL_TREE.find(([p]) => p === parentId);
      return hit ? hit[1] : [];
    });
    await tree.retryNode("c1", "db:shop:sch:t:users");
    expect(tree.relationsFor("c1").map((n) => n.name)).toEqual(["users"]);
  });

  it("a concurrent expand shares the in-flight fetch (#2650 review)", async () => {
    mockSqlTree();
    const tree = useObjectTreeStore();
    await tree.ensureLoaded("c1");
    const db = tree.peek("c1")!.roots[0]!;
    vi.mocked(dbListChildren).mockClear();
    await Promise.all([tree.expandNode("c1", db), tree.expandNode("c1", db)]);
    const calls = vi.mocked(dbListChildren).mock.calls.filter(
      (c) => c[1] === "db:shop",
    );
    expect(calls).toHaveLength(1);
    expect(db.children.s).toBe("loaded");
  });

  it("expand is on demand: toggleExpand fetches and opens that node", async () => {
    mockSqlTree();
    const tree = useObjectTreeStore();
    await tree.ensureLoaded("c1");
    await tree.toggleExpand("c1", "db:shop");
    const db = tree.peek("c1")!.roots[0]!;
    expect(db.expanded).toBe(true);
    expect(db.children.s).toBe("loaded");
  });

  /* #2709 — the id index (#2723) holds the RAW nodes toUi built; a
     mutation on them bypasses the proxy trigger, so the tree DOM stayed
     stale after a chevron click until an unrelated bump re-rendered it.
     nodeById must hand out the reactive proxy (Vue caches proxies per
     target — same object the templates read). */
  it("toggleExpand re-triggers proxy readers (#2709)", async () => {
    mockSqlTree();
    const tree = useObjectTreeStore();
    await tree.ensureLoaded("c1");
    const db = tree.peek("c1")!.roots[0]!;
    let runs = 0;
    effect(() => {
      void db.expanded;
      runs++;
    });
    await nextTick();
    const first = runs;
    await tree.toggleExpand("c1", "db:shop");
    await nextTick();
    expect(runs).toBeGreaterThan(first);
    expect(db.expanded).toBe(true);
  });
});

/* #2685 — the drop lives in the connections store's tails, so EVERY
 * disconnect path (panel ctx, Connection menu, palette) re-fetches the
 * roots on reconnect instead of serving stale children. */
describe("store-tail tree drop (#2685)", () => {
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    useConnectionsStore().byId.set("c1", {
      id: "c1",
      name: "local pg",
      driver: "postgres",
      host: "127.0.0.1",
      port: 5432,
      database: "shop",
      connected: true,
    } as never);
    vi.mocked(sshTunnelList).mockResolvedValue([]);
    vi.mocked(dbListChildren).mockImplementation(async (_id, parentId) =>
      parentId === null
        ? [node("db:shop", "shop", "database", { expandable: true })]
        : [],
    );
  });

  function rootFetches(): number {
    return vi
      .mocked(dbListChildren)
      .mock.calls.filter((c) => c[1] === null).length;
  }

  it("menu disconnect + reconnect → the tree re-fetches its roots", async () => {
    const tree = useObjectTreeStore();
    const conns = useConnectionsStore();
    await tree.ensureLoaded("c1");
    const firstRoots = tree.peek("c1")!.roots;
    const before = rootFetches();

    // The menu/palette path — no call-site tree.drop anywhere.
    await conns.disconnect("c1");
    expect(tree.peek("c1")).toBeUndefined();

    await tree.ensureLoaded("c1");
    expect(tree.peek("c1")!.roots).not.toBe(firstRoots);
    expect(rootFetches()).toBeGreaterThan(before);
  });

  it("removeConnection drops the cache through the same tail", async () => {
    const tree = useObjectTreeStore();
    await tree.ensureLoaded("c1");
    await useConnectionsStore().removeConnection("c1");
    expect(tree.peek("c1")).toBeUndefined();
  });

  /* Security review: profilesDelete can fail AFTER the session closed —
     the row survives, but the cache must still die (otherwise the next
     ensureConnected reconnects over stale children). */
  it("a failed removeConnection still drops the cache", async () => {
    const tree = useObjectTreeStore();
    await tree.ensureLoaded("c1");
    vi.mocked(profilesDelete).mockRejectedValueOnce(new Error("disk on fire"));
    await useConnectionsStore().removeConnection("c1");
    expect(tree.peek("c1")).toBeUndefined();
  });

  /* Security review: drop() mid-load must also clear the in-flight job —
     the orphaned loadRoots captured the DELETED state object, and
     ensureLoaded's dedup would otherwise hand that orphan to the next
     caller, leaving the fresh state unloaded. */
  it("a drop during an in-flight load does not orphan the next ensureLoaded", async () => {
    const tree = useObjectTreeStore();
    const first = tree.ensureLoaded("c1");
    tree.drop("c1");
    // Mid-flight: the dedup must not hand this orphan to the next caller.
    const second = tree.ensureLoaded("c1");
    await Promise.all([first, second]);
    expect(tree.peek("c1")!.loaded).toBe(true);
    const rootFetches = vi
      .mocked(dbListChildren)
      .mock.calls.filter((c) => c[1] === null).length;
    expect(rootFetches).toBeGreaterThanOrEqual(2);
  });

  /* #2746 m1 — the same orphan class for the id index: a drop() during
     the roots fetch removes the connection; the orphaned completion must
     not re-seed nodeIndex (the #2685 guard, one index over). */
  it("#2746 m1: a drop during the roots fetch does not re-seed the id index", async () => {
    const tree = useObjectTreeStore();
    const first = tree.ensureLoaded("c1");
    tree.drop("c1");
    await first;
    // The orphan's completion ran AFTER drop() — the state is gone and
    // nodeById must resolve nothing (no resurrected Map entry), even
    // though the orphaned toUi seeded ids.
    expect(tree.peek("c1")).toBeUndefined();
    expect(tree.nodeById("c1", "db:shop")).toBeNull();
  });

  /* #2778 m1 — the same orphan class one level down: a drop() while a
     CHILD fetch is in flight. The #2746 m1 guard covers only the
     loadRoots lane; fetchIntoNode re-seeds nodeIndex (indexFor) and
     relIndex (collectRelations) through the same indexFor()/collect-
     Relations recreations, so the orphaned child completion must return
     before its index writes. */
  it("#2778 m1: a drop during a child fetch does not re-seed the indexes", async () => {
    let releaseChild: (nodes: SqlObjectNode[]) => void = () => {};
    const childFetch = new Promise<SqlObjectNode[]>((r) => (releaseChild = r));
    vi.mocked(dbListChildren).mockImplementation(async (_id, parentId) =>
      parentId === null
        ? [node("db:shop", "shop", "database", { expandable: true })]
        : childFetch,
    );
    const tree = useObjectTreeStore();
    await tree.ensureLoaded("c1");
    const db = tree.peek("c1")!.roots[0]!;
    const expand = tree.expandNode("c1", db);
    tree.drop("c1");
    // The orphan's child completion lands AFTER drop() — it carries a
    // relation node, so an unguarded collectRelations would re-seed
    // relIndex with a detached subtree.
    releaseChild([node("db:shop:sch:users", "users", "table")]);
    await expand;
    expect(tree.peek("c1")).toBeUndefined();
    expect(tree.nodeById("c1", "db:shop:sch:users")).toBeNull();
    expect(tree.relationsFor("c1")).toEqual([]);
  });

  /* #2778 m1 review — drop + RE-ADD during the child fetch: a membership-
     only guard would pass the orphan (the connection is back under the
     same id), so the state identity is the proof — the fresh generation's
     indexes keep only what that generation seeded itself. */
  it("#2778 m1 review: a drop + re-add during a child fetch does not leak into the fresh generation", async () => {
    let releaseChild: (nodes: SqlObjectNode[]) => void = () => {};
    const childFetch = new Promise<SqlObjectNode[]>((r) => (releaseChild = r));
    vi.mocked(dbListChildren).mockImplementation(async (_id, parentId) =>
      parentId === null
        ? [node("db:shop", "shop", "database", { expandable: true })]
        : childFetch,
    );
    const tree = useObjectTreeStore();
    await tree.ensureLoaded("c1");
    const db = tree.peek("c1")!.roots[0]!;
    const expand = tree.expandNode("c1", db);
    tree.drop("c1");
    // A NEW generation — stateOf builds a fresh ConnTreeState, so the
    // orphan's captured identity no longer matches.
    await tree.ensureLoaded("c1");
    releaseChild([node("db:shop:sch:users", "users", "table")]);
    await expand;
    // The orphaned table seeded NEITHER index: a membership-only guard
    // would have let it land in the fresh generation's relIndex/nodeIndex.
    expect(tree.relationsFor("c1")).toEqual([]);
    expect(tree.nodeById("c1", "db:shop:sch:users")).toBeNull();
  });

  /* #2778 m1 review round 2 — refresh() during the child fetch: a forced
     loadRoots keeps the SAME state object (only loadGen bumps and st.roots
     swaps), so the state-identity gate alone passes the stale completion.
     The child-level mirror of the #2686 m1 refresh test. */
  it("#2778 m1 review: a refresh during a child fetch does not seed stale nodes into the fresh generation", async () => {
    let releaseChild: (nodes: SqlObjectNode[]) => void = () => {};
    const childFetch = new Promise<SqlObjectNode[]>((r) => (releaseChild = r));
    vi.mocked(dbListChildren).mockImplementation(async (_id, parentId) =>
      parentId === null
        ? [node("db:shop", "shop", "database", { expandable: true })]
        : childFetch,
    );
    const tree = useObjectTreeStore();
    await tree.ensureLoaded("c1");
    const db = tree.peek("c1")!.roots[0]!;
    const expand = tree.expandNode("c1", db);
    // A force refresh — new loadGen, SAME ConnTreeState.
    await tree.refresh("c1");
    releaseChild([node("db:shop:sch:users", "users", "table")]);
    await expand;
    // The stale child completion seeded NEITHER index: the identity-only
    // gate would have let it ride the unchanged state object.
    expect(tree.relationsFor("c1")).toEqual([]);
    expect(tree.nodeById("c1", "db:shop:sch:users")).toBeNull();
    // The fresh generation's own roots survived.
    expect(tree.peek("c1")!.roots.map((n) => n.id)).toEqual(["db:shop"]);
  });
});

/* #2686 m1 — refresh() during an in-flight load starts a second
 * loadRoots; the last-STARTED generation must own the roots writes,
 * not the last-ARRIVING one. */
describe("concurrent refresh generation guard (#2686 m1)", () => {
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    useConnectionsStore().byId.set("c1", {
      id: "c1",
      name: "local pg",
      driver: "postgres",
      host: "127.0.0.1",
      port: 5432,
      database: "shop",
      connected: true,
    } as never);
    vi.mocked(sshTunnelList).mockResolvedValue([]);
  });

  it("the last-started load's roots win even when the first arrives last", async () => {
    const tree = useObjectTreeStore();
    let releaseOld: (nodes: SqlObjectNode[]) => void = () => {};
    const oldFetch = new Promise<SqlObjectNode[]>((r) => (releaseOld = r));
    let rootCalls = 0;
    vi.mocked(dbListChildren).mockImplementation(async (_id, parentId) => {
      if (parentId !== null) return [];
      return ++rootCalls === 1 ? oldFetch : [node("db:new", "new", "database")];
    });
    const first = tree.ensureLoaded("c1");
    const second = tree.refresh("c1");
    // The stale run's fetch settles only AFTER the fresh one is done.
    releaseOld([node("db:old", "old", "database")]);
    await Promise.all([first, second]);
    expect(tree.peek("c1")!.roots.map((n) => n.name)).toEqual(["new"]);
    expect(tree.peek("c1")!.loading).toBe(false);
  });

  /* Review (#2686 m1): the stale run's error lane must not write either —
     surfaceDriverError's await straddles the fresh generation's success. */
  it("a stale run failing after the fresh one succeeds keeps the fresh roots", async () => {
    const tree = useObjectTreeStore();
    let failOld: (e: Error) => void = () => {};
    const oldFetch = new Promise<SqlObjectNode[]>((_r, rej) => (failOld = rej));
    let rootCalls = 0;
    vi.mocked(dbListChildren).mockImplementation(async (_id, parentId) => {
      if (parentId !== null) return [];
      return ++rootCalls === 1 ? oldFetch : [node("db:new", "new", "database")];
    });
    const first = tree.ensureLoaded("c1");
    const second = tree.refresh("c1");
    await second;
    failOld(new Error("tunnel died late"));
    await first;
    expect(tree.peek("c1")!.roots.map((n) => n.name)).toEqual(["new"]);
    expect(tree.peek("c1")!.error).toBe(null);
    expect(tree.peek("c1")!.loading).toBe(false);
  });
});
