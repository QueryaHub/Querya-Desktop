//! #2089: the browser's tree view mode + breadcrumbs — delimiter-split
//! folder rows with subtree counts, expand-all on entry, leaf selection
//! driving the value pane and the crumb trail.
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RedisKeyMeta } from "../api/redis";
import { redisReadKey, redisScanPage } from "../api/redis";
import { useConnectionsStore } from "../stores/connections";
import { useShellNavStore } from "../stores/shellNav";
import RedisBrowserView from "./RedisBrowserView.vue";

vi.mock("../api/redis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/redis")>();
  return {
    ...actual,
    redisScanPage: vi.fn(),
    redisReadKey: vi.fn(),
  };
});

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

async function mountView() {
  const pinia = createPinia();
  setActivePinia(pinia);
  vi.mocked(redisScanPage).mockResolvedValue({
    nextCursor: 0,
    keys: SAMPLE.map((m) => m.key),
    metas: SAMPLE,
  });
  vi.mocked(redisReadKey).mockResolvedValue({
    keyType: "string",
    key: "user:100:profile",
    ttl: { kind: "noExpiry" },
    value: "Ada",
  });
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