//! #2587: the surfaceTunnelDeath tail — the residual formatConnectionError
//! call-sites of #2577 (TableObjectView, erd/ErdView, PgObjectView,
//! ConnectionRow) now run through connections.surfaceDriverError, so a
//! dead tunnel un-marks the row and replaces the opaque driver error at
//! the point of failure. One representative test per family; the sibling
//! call-sites share the shape (the #2577 precedent).
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, ref } from "vue";
import {
  dbDescribeObject,
  dbErdSchema,
  dbObjectDdl,
  dbPostgresObjectDetail,
} from "../api/connection";
import { dbExecuteQuery } from "../api/query";
import { dbListChildren } from "../api/connection";
import { sshTunnelList } from "../api/sshTunnel";
import { useConnectionsStore } from "../stores/connections";
import { useShellNavStore } from "../stores/shellNav";
import { useShellStatusStore } from "../stores/shellStatus";
import { provideQueryaMotion } from "../motion";
import type { LiveConnection } from "../stores/connections";

// jsdom ships no ResizeObserver/matchMedia and no localStorage — the
// MongoBrowserView.test.ts / ErdCanvas.test.ts precedents supply the stubs
// (TableObjectView's grid and ErdCanvas's Vue Flow ride them).
const mem = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
};
if (typeof window.ResizeObserver !== "function") {
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof window.ResizeObserver;
}
if (typeof window.matchMedia !== "function") {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    onchange: null,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

/* The liveness probe (#2577 precedent): only sshTunnelList is stubbed for
 * the connections store's tunnel-death check; the driver commands are
 * mocked per family, formatConnectionError stays the real thing. */
vi.mock("../api/sshTunnel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/sshTunnel")>()),
  sshTunnelList: vi.fn(),
}));
vi.mock("../api/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/connection")>()),
  dbDescribeObject: vi.fn(),
  dbObjectDdl: vi.fn(),
  dbErdSchema: vi.fn(),
  dbPostgresObjectDetail: vi.fn(),
  dbListChildren: vi.fn(),
}));
vi.mock("../api/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/query")>()),
  dbExecuteQuery: vi.fn(),
}));
vi.mock("../api/redis", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/redis")>()),
  redisKeyspace: vi.fn(),
}));
vi.mock("../api/extensions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/extensions")>()),
  extDriverCapabilities: vi.fn(),
  extDriverObjectMetadata: vi.fn(),
  extDriverServerStats: vi.fn(),
  extRegistryScan: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const DEAD_TUNNEL = {
  id: "t1",
  localHost: "127.0.0.1",
  localPort: 54321,
  remoteHost: "db.example.com",
  remotePort: 5432,
  dead: true,
  error: "session closed",
};

function pgRow(overrides: Partial<LiveConnection> = {}): LiveConnection {
  return {
    id: "c1",
    name: "remote pg",
    driver: "postgres",
    host: "db.example.com",
    port: 5432,
    database: "shop",
    user: "pg",
    connected: true,
    sshTunnelId: "t1",
    ...overrides,
  } as LiveConnection;
}

/** Fresh pinia + one connected postgres row carrying the doomed tunnel. */
function seedRow(conn: LiveConnection = pgRow()) {
  setActivePinia(createPinia());
  useConnectionsStore().byId.set(conn.id, conn);
  return useConnectionsStore().byId.get(conn.id)!;
}

let current: { unmount: () => void } | null = null;
afterEach(() => {
  current?.unmount();
  current = null;
  vi.clearAllMocks();
});

describe("TableObjectView tunnel-death surfacing (#2587)", () => {
  it("a dead tunnel replaces the DDL driver error and un-marks the row", async () => {
    const row = seedRow();
    const nav = useShellNavStore();
    nav.selectObject({
      connectionId: "c1",
      name: "users",
      kind: "table",
      schema: "public",
      objectId: "pg:table:shop:public:users",
    });
    vi.mocked(dbDescribeObject).mockResolvedValue({ primary_keys: ["id"] } as never);
    vi.mocked(dbExecuteQuery).mockResolvedValue(undefined);
    vi.mocked(dbObjectDdl).mockRejectedValue(new Error("channel closed"));
    vi.mocked(sshTunnelList).mockResolvedValue([DEAD_TUNNEL as never]);

    const { default: TableObjectView } = await import("./TableObjectView.vue");
    const wrapper = mount(TableObjectView, { attachTo: document.body });
    current = wrapper;
    await flushPromises();

    await wrapper.get("[data-testid='object-ddl-button']").trigger("click");
    await flushPromises();

    expect(useShellStatusStore().status).toMatchObject({
      phase: "error",
      message: "session closed",
    });
    expect(row.connected).toBe(false);
    expect(row.sshTunnelId).toBeNull();
  });
});

describe("ErdView tunnel-death surfacing (#2587)", () => {
  it("a dead tunnel replaces the catalog driver error and un-marks the row", async () => {
    const row = seedRow();
    vi.mocked(dbErdSchema).mockRejectedValue(new Error("channel closed"));
    vi.mocked(sshTunnelList).mockResolvedValue([DEAD_TUNNEL as never]);

    const { default: ErdView } = await import("./erd/ErdView.vue");
    // The ErdCanvas.test.ts precedent: motion rides an injected provider.
    const Host = defineComponent({
      setup() {
        provideQueryaMotion("off");
        return () => h(ErdView, { connectionId: "c1" });
      },
    });
    const wrapper = mount(Host, { attachTo: document.body });
    current = wrapper;
    await flushPromises();

    expect(wrapper.get("[data-testid='erd-canvas']").text()).toContain(
      "session closed",
    );
    expect(wrapper.text()).not.toContain("channel closed");
    expect(row.connected).toBe(false);
    expect(row.sshTunnelId).toBeNull();
  });

  /* #2587 review: the liveness await can let a newer selection in — the
   * #2577 precedent re-checks the token BEFORE the stale write. */
  it("a selection that moves mid-liveness-await drops the stale error", async () => {
    seedRow();
    vi.mocked(dbErdSchema)
      .mockRejectedValueOnce(new Error("channel closed"))
      .mockResolvedValueOnce({ tables: [], relations: [] } as never);
    let release: () => void = () => undefined;
    vi.mocked(sshTunnelList).mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve([DEAD_TUNNEL as never]);
        }),
    );

    const { default: ErdView } = await import("./erd/ErdView.vue");
    let swapConn: (v: string) => void = () => undefined;
    const Host = defineComponent({
      setup() {
        provideQueryaMotion("off");
        const cid = ref("c1");
        swapConn = (v: string) => (cid.value = v);
        return () => h(ErdView, { connectionId: cid.value });
      },
    });
    const wrapper = mount(Host, { attachTo: document.body });
    current = wrapper;
    await flushPromises(); // gen-1 catch: frozen inside surfaceDriverError

    // A newer selection supersedes the frozen run; it loads cleanly.
    swapConn("c2");
    await flushPromises();
    release();
    await flushPromises();

    // The gen-1 error text must NOT paint the gen-2 canvas…
    expect(wrapper.text()).not.toContain("session closed");
    expect(wrapper.text()).not.toContain("channel closed");
    // …while the un-mark side effect still landed on the row (#2577's
    // invariant is the liveness check itself, not the write).
    expect(useConnectionsStore().byId.get("c1")!.connected).toBe(false);
  });
});

describe("PgObjectView tunnel-death surfacing (#2587)", () => {
  it("a dead tunnel replaces the detail driver error and un-marks the row", async () => {
    const row = seedRow();
    const nav = useShellNavStore();
    nav.selectObject({
      connectionId: "c1",
      name: "count_users",
      kind: "function",
      schema: "public",
      objectId: "pg:function:shop:public:count_users",
    });
    vi.mocked(dbPostgresObjectDetail).mockRejectedValue(
      new Error("channel closed"),
    );
    vi.mocked(sshTunnelList).mockResolvedValue([DEAD_TUNNEL as never]);

    const { default: PgObjectView } = await import("./PgObjectView.vue");
    const wrapper = mount(PgObjectView, { attachTo: document.body });
    current = wrapper;
    await flushPromises();

    expect(wrapper.get(".state.err").text()).toContain("session closed");
    expect(wrapper.text()).not.toContain("channel closed");
    expect(row.connected).toBe(false);
    expect(row.sshTunnelId).toBeNull();
  });
});

describe("ConnectionRow tunnel-death surfacing (#2587)", () => {
  it("a dead tunnel replaces the keyspace driver error and un-marks the row", async () => {
    const row = seedRow({
      id: "c1",
      name: "remote redis",
      driver: "redis",
      host: "cache.example.com",
      port: 6379,
      database: "0",
      connected: true,
      sshTunnelId: "t1",
    });
    const nav = useShellNavStore();
    nav.setExpanded("c1", true);
    /* Expanding the row ALSO fires the objectTree store's expanded-ids
     * watcher (#2293): ensureLoaded → ensureConnected → tunnelDeathOf —
     * a second, racing un-marker that would steal the death text from
     * the keyspace catch. Spy it away so THIS family's surfacing is the
     * one under test (the RedisCliConsole.test.ts spyOn precedent); the
     * un-mark invariant is asserted on the row either way. */
    vi.spyOn(useConnectionsStore(), "ensureConnected").mockResolvedValue(null);
    // #2624 — the redis branch loads through the universal tree now:
    // the dead-tunnel surfacing rides the tree's error lane.
    vi.mocked(dbListChildren).mockRejectedValue(new Error("channel closed"));
    vi.mocked(sshTunnelList).mockResolvedValue([DEAD_TUNNEL as never]);

    const { default: ConnectionRow } = await import("./ConnectionRow.vue");
    const wrapper = mount(ConnectionRow, {
      props: { conn: row as never },
      attachTo: document.body,
    });
    current = wrapper;
    await flushPromises();

    expect(wrapper.get(".hint.err").text()).toContain("session closed");
    expect(wrapper.text()).not.toContain("channel closed");
    expect(row.connected).toBe(false);
    expect(row.sshTunnelId).toBeNull();
  });
});