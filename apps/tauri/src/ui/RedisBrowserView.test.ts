//! #2089: the browser's tree view mode + breadcrumbs — delimiter-split
//! folder rows with subtree counts, expand-all on entry, leaf selection
//! driving the value pane and the crumb trail.
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RedisKeyMeta, RedisKeyView } from "../api/redis";
import {
  redisDel,
  redisExec,
  redisExpire,
  redisReadKey,
  redisScanPage,
} from "../api/redis";
import { sshTunnelList } from "../api/sshTunnel";
import { useConnectionsStore } from "../stores/connections";
import { useConfirmStore } from "../stores/confirm";
import { useShellNavStore } from "../stores/shellNav";
import RedisBrowserView from "./RedisBrowserView.vue";

vi.mock("../api/redis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/redis")>();
  return {
    ...actual,
    redisScanPage: vi.fn(),
    redisReadKey: vi.fn(),
    redisDel: vi.fn(),
    redisExec: vi.fn(),
    redisExpire: vi.fn(),
  };
});

/* #2577: the liveness probe — only sshTunnelList is stubbed for the
   connections store's tunnel-death check. */
vi.mock("../api/sshTunnel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/sshTunnel")>()),
  sshTunnelList: vi.fn(),
}));

function meta(key: string, keyType = "string"): RedisKeyMeta {
  return { key, keyType, ttl: { kind: "noExpiry" } };
}

const SAMPLE = [
  meta("user:100:profile"),
  meta("user:100:email", "hash"),
  meta("user:200:profile"),
  meta("session:abc"),
  meta("plain"),
];

// jsdom ships no ResizeObserver — the G11 windowing's list watcher
// constructs one on mount (the e2e harness.ts precedent).
if (typeof window.ResizeObserver !== "function") {
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof window.ResizeObserver;
}

async function mountView(readView?: RedisKeyView) {
  const pinia = createPinia();
  setActivePinia(pinia);
  vi.mocked(redisScanPage).mockResolvedValue({
    nextCursor: 0,
    keys: SAMPLE.map((m) => m.key),
    metas: SAMPLE,
  });
  vi.mocked(redisReadKey).mockResolvedValue(
    readView ?? {
      keyType: "string",
      key: "user:100:profile",
      ttl: { kind: "noExpiry" },
      value: "Ada",
    },
  );
  const wrapper = mount(RedisBrowserView, {
    global: { plugins: [pinia] },
    attachTo: document.body,
  });
  useShellNavStore().selectConnection("redis1");
  useConnectionsStore().byId.set("redis1", {
    id: "redis1",
    driver: "redis",
    name: "local",
    host: "127.0.0.1",
    port: 6379,
    database: "0",
  });
  await flushPromises();
  return wrapper;
}

/** Selects a key row in flat mode and waits for the value pane. */
async function clickKeyRow(wrapper: VueWrapper, key: string) {
  const row = wrapper
    .findAll(".key-row")
    .find((r) => r.text().includes(key))!;
  await row.trigger("click");
  await flushPromises();
}

describe("RedisBrowserView tree + breadcrumbs (#2089)", () => {
  beforeEach(() => {
    vi.mocked(redisScanPage).mockReset();
    vi.mocked(redisReadKey).mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("flat mode lists the full keys; the crumb starts at db0", async () => {
    const wrapper = await mountView();
    const names = wrapper.findAll(".k-name").map((n) => n.text());
    expect(names).toContain("user:100:profile");
    expect(wrapper.get("[data-testid='redis-crumbs']").text()).toContain(
      "db0",
    );
    expect(wrapper.findAll("[data-testid='tree-folder-row']")).toHaveLength(0);
  });

  it("tree mode splits on ':' with counts and expands everything", async () => {
    const wrapper = await mountView();
    await wrapper.get("[data-testid='redis-mode-tree']").trigger("click");
    await flushPromises();

    // Everything expanded on entry (parity) — the nested folders render
    // as rows too, in tree order.
    const folderNames = wrapper
      .findAll(".folder-name")
      .map((n) => n.text());
    expect(folderNames).toEqual(["session", "user", "100", "200"]);
    // Row order: session:, user:, user:100:, user:200: — the count is
    // the subtree total (user: has 3 keys under it).
    const counts = wrapper
      .findAll("[data-testid='folder-count']")
      .map((c) => c.text().replace(/\s+/g, " ").trim());
    expect(counts).toEqual(["1 key", "3 keys", "2 keys", "1 key"]);
    // Enter-to-tree expands every folder (parity) — the leaves show their
    // segments indented under the folders, and the root leaf stays full.
    const leaves = wrapper.findAll(".tree-leaf .k-name").map((n) => n.text());
    expect(leaves).toContain("profile");
    expect(leaves).toContain("email");
    expect(leaves).toContain("abc");
    // jsdom measures no height, so the G11 windowing only paints the
    // first rows — the 9th (root 'plain') stays outside the window.
  });

  it("a leaf click selects the key and extends the breadcrumb", async () => {
    const wrapper = await mountView();
    await wrapper.get("[data-testid='redis-mode-tree']").trigger("click");
    await flushPromises();
    const leaf = wrapper
      .findAll(".tree-leaf")
      .find((row) => row.text().includes("profile"))!;
    await leaf.trigger("click");
    await flushPromises();
    expect(redisReadKey).toHaveBeenCalledWith(
      "redis1",
      "user:100:profile",
      "string",
      0,
    );
    const crumbs = wrapper.get("[data-testid='redis-crumbs']").text();
    expect(crumbs).toContain("db0");
    expect(crumbs).toContain("user:100:profile");
  });

  it("the root crumb clears the selection", async () => {
    const wrapper = await mountView();
    const flat = wrapper.findAll(".key-row");
    const target = flat.find((row) => row.text().includes("user:100:profile"))!;
    await target.trigger("click");
    await flushPromises();
    expect(
      wrapper.get("[data-testid='redis-crumbs']").text(),
    ).toContain(SAMPLE[0]!.key);
    await wrapper.get("[data-testid='redis-crumb-root']").trigger("click");
    expect(
      wrapper.get("[data-testid='redis-crumbs']").text(),
    ).not.toContain(SAMPLE[0]!.key);
  });

  it("the CLI toggle swaps in the console body", async () => {
    const wrapper = await mountView();
    expect(wrapper.find("[data-testid='redis-cli-host']").exists()).toBe(false);
    await wrapper.get("[data-testid='redis-cli-toggle']").trigger("click");
    const host = wrapper.get("[data-testid='redis-cli-host']");
    expect(host.text()).toContain("Redis CLI Console");
    expect(
      wrapper.get("[data-testid='redis-crumbs']").text(),
    ).toContain("CLI Console");
  });
});

/* #2088: delete keys, TTL edit + the -1/-2 labels, and the hash/set/zset
   member edits. Every destructive op settles through the shared #2104
   confirm store — the tests settle it the way ConfirmDialog would. */
describe("RedisBrowserView delete + TTL + member edits (#2088)", () => {
  beforeEach(() => {
    vi.mocked(redisScanPage).mockReset();
    vi.mocked(redisReadKey).mockReset();
    vi.mocked(redisDel).mockReset();
    vi.mocked(redisExec).mockReset();
    vi.mocked(redisExpire).mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("ttl -2 renders 'Key missing' and -1 'No expiry' (Flutter parity)", async () => {
    const missing = await mountView({
      keyType: "string",
      key: "user:100:profile",
      ttl: { kind: "absent" },
      value: null,
    });
    await clickKeyRow(missing, "user:100:profile");
    expect(missing.get("[data-testid='redis-ttl-row']").text()).toContain(
      "Key missing",
    );

    const kept = await mountView({
      keyType: "string",
      key: "user:100:profile",
      ttl: { kind: "noExpiry" },
      value: "Ada",
    });
    await clickKeyRow(kept, "user:100:profile");
    expect(kept.get("[data-testid='redis-ttl-row']").text()).toContain(
      "No expiry",
    );
  });

  it("ttl seconds render the Flutter minute/second breakdown", async () => {
    const wrapper = await mountView({
      keyType: "string",
      key: "user:100:profile",
      ttl: { kind: "seconds", seconds: 125 },
      value: "Ada",
    });
    await clickKeyRow(wrapper, "user:100:profile");
    // 125s = 2m 5s — Dart's toStringAsFixed(0) rounds like Math.round.
    expect(wrapper.get("[data-testid='redis-ttl-row']").text()).toContain(
      "2m 5s",
    );
  });

  it("TTL edit runs redis_expire with the seconds and patches the label", async () => {
    const wrapper = await mountView();
    await clickKeyRow(wrapper, "user:100:profile");
    vi.mocked(redisExpire).mockResolvedValue({ kind: "seconds", seconds: 45 });
    await wrapper.get("[data-testid='redis-ttl-edit']").trigger("click");
    await wrapper.get("[data-testid='redis-ttl-input']").setValue("45");
    await wrapper.get("[data-testid='redis-ttl-apply']").trigger("click");
    await flushPromises();
    expect(redisExpire).toHaveBeenCalledWith(
      "redis1",
      "user:100:profile",
      45,
      0,
    );
    expect(wrapper.get("[data-testid='redis-ttl-row']").text()).toContain(
      "45s",
    );
    // The form closes after applying.
    expect(wrapper.find("[data-testid='redis-ttl-input']").exists()).toBe(
      false,
    );
  });

  it("TTL edit with 0 removes the expiry (the keep path)", async () => {
    const wrapper = await mountView();
    await clickKeyRow(wrapper, "user:100:profile");
    vi.mocked(redisExpire).mockResolvedValue({ kind: "noExpiry" });
    await wrapper.get("[data-testid='redis-ttl-edit']").trigger("click");
    await wrapper.get("[data-testid='redis-ttl-input']").setValue("0");
    await wrapper.get("[data-testid='redis-ttl-apply']").trigger("click");
    await flushPromises();
    expect(redisExpire).toHaveBeenCalledWith("redis1", "user:100:profile", 0, 0);
    expect(wrapper.get("[data-testid='redis-ttl-row']").text()).toContain(
      "No expiry",
    );
  });

  it("Delete confirms, DELs the key, and clears list + selection", async () => {
    const wrapper = await mountView();
    await clickKeyRow(wrapper, "plain");
    vi.mocked(redisDel).mockResolvedValue(1);
    await wrapper.get("[data-testid='redis-delete-key']").trigger("click");
    await flushPromises();
    const confirm = useConfirmStore();
    expect(confirm.request?.message).toContain("plain (string)");
    expect(confirm.request?.preview).toBe("DEL plain");
    confirm.settle(true);
    await flushPromises();
    expect(redisDel).toHaveBeenCalledWith("redis1", ["plain"], 0);
    expect(
      wrapper.findAll(".k-name").map((n) => n.text()),
    ).not.toContain("plain");
    // The deleted selection drops back to the root crumb.
    expect(wrapper.get("[data-testid='redis-crumbs']").text()).not.toContain(
      "plain",
    );
  });

  it("cancelling the confirm leaves the key in place", async () => {
    const wrapper = await mountView();
    await clickKeyRow(wrapper, "plain");
    await wrapper.get("[data-testid='redis-delete-key']").trigger("click");
    await flushPromises();
    useConfirmStore().settle(false);
    await flushPromises();
    expect(redisDel).not.toHaveBeenCalled();
    expect(wrapper.findAll(".k-name").map((n) => n.text())).toContain("plain");
  });

  it("the key row ✕ deletes that flat key after confirm", async () => {
    const wrapper = await mountView();
    vi.mocked(redisDel).mockResolvedValue(1);
    // Flat rows render sorted (the upsert keeps `metas` ordered); the ✕
    // buttons parallel the key rows one-to-one.
    const idx = wrapper
      .findAll(".key-row")
      .findIndex((r) => r.text().includes("session:abc"));
    const dels = wrapper.findAll("[data-testid='row-delete']");
    await dels[idx]!.trigger("click");
    await flushPromises();
    expect(useConfirmStore().request?.preview).toBe("DEL session:abc");
    useConfirmStore().settle(true);
    await flushPromises();
    expect(redisDel).toHaveBeenCalledWith("redis1", ["session:abc"], 0);
    expect(
      wrapper.findAll(".k-name").map((n) => n.text()),
    ).not.toContain("session:abc");
  });

  it("the folder ✕ deletes every scanned key under the prefix (multi)", async () => {
    const wrapper = await mountView();
    await wrapper.get("[data-testid='redis-mode-tree']").trigger("click");
    await flushPromises();
    vi.mocked(redisDel).mockResolvedValue(3);
    // The 'user' folder's ✕ — its aria-label carries the subtree count.
    await wrapper
      .get("[aria-label='Delete folder user and its 3 keys']")
      .trigger("click");
    await flushPromises();
    const confirm = useConfirmStore();
    expect(confirm.request?.preview).toContain("DEL user:100:email");
    confirm.settle(true);
    await flushPromises();
    expect(redisDel).toHaveBeenCalledWith("redis1", [
      "user:100:email",
      "user:100:profile",
      "user:200:profile",
    ], 0);
    // Only the 'session' folder survives the multi-delete.
    expect(
      wrapper.findAll(".folder-name").map((n) => n.text()),
    ).toEqual(["session"]);
  });

  it("hash field add runs HSET, reloads the key and clears the bar", async () => {
    const wrapper = await mountView({
      keyType: "hash",
      key: "user:100:email",
      ttl: { kind: "noExpiry" },
      fields: [{ field: "name", value: "Ada" }],
      truncated: false,
    });
    await clickKeyRow(wrapper, "user:100:email");
    vi.mocked(redisExec).mockResolvedValue({
      output: "(integer) 1",
      isError: false,
      latencyMs: 0,
    });
    const readsBefore = vi.mocked(redisReadKey).mock.calls.length;
    await wrapper.get("[data-testid='redis-hash-field']").setValue("role");
    await wrapper.get("[data-testid='redis-hash-value']").setValue("admin");
    await wrapper.get("[data-testid='redis-hash-set']").trigger("click");
    await flushPromises();
    expect(redisExec).toHaveBeenCalledWith(
      "redis1",
      ["HSET", "user:100:email", "role", "admin"],
      0,
    );
    // The reload re-read the key — the Flutter editor's `await _load()`.
    expect(vi.mocked(redisReadKey).mock.calls.length).toBe(readsBefore + 1);
    expect(
      (wrapper.get("[data-testid='redis-hash-field']").element as HTMLInputElement)
        .value,
    ).toBe("");
  });

  it("hash field delete confirms then HDELs", async () => {
    const wrapper = await mountView({
      keyType: "hash",
      key: "user:100:email",
      ttl: { kind: "noExpiry" },
      fields: [{ field: "name", value: "Ada" }],
      truncated: false,
    });
    await clickKeyRow(wrapper, "user:100:email");
    vi.mocked(redisExec).mockResolvedValue({
      output: "(integer) 1",
      isError: false,
      latencyMs: 0,
    });
    await wrapper.get("[data-testid='hash-del']").trigger("click");
    await flushPromises();
    const confirm = useConfirmStore();
    expect(confirm.request?.message).toContain("hash field \"name\"");
    expect(confirm.request?.preview).toBe("HDEL user:100:email name");
    confirm.settle(true);
    await flushPromises();
    expect(redisExec).toHaveBeenCalledWith(
      "redis1",
      ["HDEL", "user:100:email", "name"],
      0,
    );
  });

  it("a WRONGTYPE write lands in the value-pane banner", async () => {
    const wrapper = await mountView({
      keyType: "hash",
      key: "user:100:email",
      ttl: { kind: "noExpiry" },
      fields: [],
      truncated: false,
    });
    await clickKeyRow(wrapper, "user:100:email");
    vi.mocked(redisExec).mockResolvedValue({
      output: "(error) WRONGTYPE Operation against the key",
      isError: true,
      latencyMs: 0,
    });
    await wrapper.get("[data-testid='redis-hash-field']").setValue("role");
    await wrapper.get("[data-testid='redis-hash-set']").trigger("click");
    await flushPromises();
    expect(wrapper.get("[data-testid='redis-key-error']").text()).toContain(
      "HSET failed: WRONGTYPE",
    );
  });

  it("set member add runs SADD and remove confirms SREM", async () => {
    const wrapper = await mountView({
      keyType: "set",
      key: "session:abc",
      ttl: { kind: "noExpiry" },
      members: ["a"],
      truncated: false,
    });
    await clickKeyRow(wrapper, "session:abc");
    vi.mocked(redisExec).mockResolvedValue({
      output: "(integer) 1",
      isError: false,
      latencyMs: 0,
    });
    await wrapper.get("[data-testid='redis-set-member']").setValue("b");
    await wrapper.get("[data-testid='redis-set-add']").trigger("click");
    await flushPromises();
    expect(redisExec).toHaveBeenCalledWith("redis1", ["SADD", "session:abc", "b"], 0);

    await wrapper.get("[data-testid='set-del']").trigger("click");
    await flushPromises();
    const confirm = useConfirmStore();
    expect(confirm.request?.preview).toBe("SREM session:abc a");
    confirm.settle(true);
    await flushPromises();
    expect(redisExec).toHaveBeenCalledWith("redis1", ["SREM", "session:abc", "a"], 0);
  });

  it("zset member add runs ZADD with the score and remove confirms ZREM", async () => {
    const wrapper = await mountView({
      keyType: "zset",
      key: "plain",
      ttl: { kind: "noExpiry" },
      members: [{ member: "m", score: 1.5 }],
      truncated: false,
    });
    await clickKeyRow(wrapper, "plain");
    vi.mocked(redisExec).mockResolvedValue({
      output: "(integer) 1",
      isError: false,
      latencyMs: 0,
    });
    await wrapper.get("[data-testid='redis-zset-member']").setValue("n");
    await wrapper.get("[data-testid='redis-zset-score']").setValue("2.5");
    await wrapper.get("[data-testid='redis-zset-add']").trigger("click");
    await flushPromises();
    expect(redisExec).toHaveBeenCalledWith("redis1", ["ZADD", "plain", "2.5", "n"], 0);

    await wrapper.get("[data-testid='zset-del']").trigger("click");
    await flushPromises();
    const confirm = useConfirmStore();
    expect(confirm.request?.preview).toBe("ZREM plain m");
    confirm.settle(true);
    await flushPromises();
    expect(redisExec).toHaveBeenCalledWith("redis1", ["ZREM", "plain", "m"], 0);
  });
});

/* #2577: the Redis panel — a dead tunnel un-marks the row and replaces
   the opaque driver error. One representative per family; the sibling
   call-sites share the shape. */
describe("RedisBrowserView tunnel-death surfacing (#2577)", () => {
  it("a dead tunnel replaces the driver error and un-marks the row", async () => {
    const wrapper = await mountView();
    const row = useConnectionsStore().byId.get("redis1")!;
    row.connected = true;
    row.sshTunnelId = "t1";
    vi.mocked(sshTunnelList).mockResolvedValue([
      {
        id: "t1",
        localHost: "127.0.0.1",
        localPort: 54321,
        remoteHost: "redis.example.com",
        remotePort: 6379,
        dead: true,
        error: "session closed",
      },
    ]);
    vi.mocked(redisReadKey).mockRejectedValue(new Error("channel closed"));
    await clickKeyRow(wrapper, "user:100:profile");
    expect(wrapper.get("[data-testid='redis-key-error']").text()).toContain(
      "session closed",
    );
    expect(wrapper.text()).not.toContain("channel closed");
    expect(row.connected).toBe(false);
    expect(row.sshTunnelId).toBeNull();
  });
});