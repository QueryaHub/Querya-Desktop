//! #2100: the QuickSwitcher's completeness — connection rows + every
//! loaded tree (not just the selected one's), row counts from the bridge
//! batch, the query highlight, and the cap lifted past 50. The #2099
//! `initialQuery` palette hand-off must survive.
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dbListChildren,
  dbTableRowCounts,
  type SqlObjectNode,
} from "../api/connection";
import { DEMO_CONNECTION } from "../mock/demoCatalog";
import {
  useConnectionsStore,
  type LiveConnection,
} from "../stores/connections";
import { useObjectTreeStore } from "../stores/objectTree";
import { useShellNavStore } from "../stores/shellNav";
import QuickSwitcher from "./QuickSwitcher.vue";

vi.mock("../api/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/connection")>()),
  dbListChildren: vi.fn(),
  dbTableRowCounts: vi.fn(),
}));

// The folders store reads localStorage at setup; jsdom ships one, the
// ConnectionsPanel.test.ts precedent's stub is belt-and-braces (#2792).
const mem = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
});

const LIVE: LiveConnection = {
  id: "live1",
  driver: "sqlite",
  name: "Live Shop",
  path: "/tmp/live.db",
  connected: true,
};

const DEMO: LiveConnection = {
  id: DEMO_CONNECTION.id,
  driver: "sqlite",
  name: DEMO_CONNECTION.name,
  path: DEMO_CONNECTION.path,
  mock: true,
  connected: true,
};

const SCHEMA_NODE: SqlObjectNode = {
  id: "sqlite:schema:main",
  name: "main",
  kind: "schema",
  schema: "main",
  parent_id: null,
  expandable: true,
};

/** 60 tables — past the old 50-row cap on their own. */
const TABLES: SqlObjectNode[] = Array.from({ length: 60 }, (_, i) => ({
  id: `sqlite:table:main:t${i}`,
  name: `t${i}`,
  kind: "table",
  schema: "main",
  parent_id: SCHEMA_NODE.id,
  expandable: true,
}));

const VIEW_NODE: SqlObjectNode = {
  id: "sqlite:view:main:v_report",
  name: "v_report",
  kind: "view",
  schema: "main",
  parent_id: SCHEMA_NODE.id,
  expandable: true,
};

let current: ReturnType<typeof mount> | null = null;

/** Pump until `done` instead of a fixed number of flushPromises: on a
 *  loaded runner the async read/render chain needs more than two passes
 *  (#2100 flake). Follows the pump-until-visible precedent (ce3b9db1,
 *  PR #2571): a deadline loop, not a fixed iteration count. */
async function pumpUntil(done: () => boolean, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // Flush BEFORE checking — the DOM is stale until a pass runs.
    await flushPromises();
    // Yield the macrotask queue too — the load chain schedules the
    // relations sweep on requestIdleCallback/setTimeout (#2650).
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (done()) return;
  }
  // Name the deadline on red runs instead of letting later assertions
  // fail against stale DOM (#2826).
  throw new Error(`pumpUntil timed out after ${timeoutMs}ms`);
}

async function openSwitcher(initialQuery?: string) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const connections = useConnectionsStore();
  for (const conn of [LIVE, DEMO]) {
    connections.items.push({ ...conn });
    connections.byId.set(conn.id, { ...conn });
  }
  vi.mocked(dbListChildren).mockImplementation(async (_id, parentId) =>
    parentId === null ? [SCHEMA_NODE] : [...TABLES, VIEW_NODE],
  );
  vi.mocked(dbTableRowCounts).mockResolvedValue([
    { schema: "main", name: "t3", kind: "table", row_count: 42 },
  ]);
  const wrapper = mount(QuickSwitcher, {
    props: { open: false, initialQuery },
    global: { plugins: [pinia] },
    attachTo: document.body,
  });
  current = wrapper;
  await wrapper.setProps({ open: true });
  // The open watcher → ensureLoaded → idle-time sweep → loadCounts
  // chain: pump until the live tree's schema children are cached (the
  // slow step behind the rows), not a fixed flush count — a pre-filled
  // query filters the DOM, so the store state is the honest signal.
  await pumpUntil(() => {
    const st = useObjectTreeStore().byConnection.get(LIVE.id);
    return st?.roots.some((n) => n.children.s === "loaded") ?? false;
  });
  await flushPromises();
  // #2711: the relations index fills in the store's IDLE sweep (#2650) —
  // flushPromises rounds do not guarantee the idle callback landed, so a
  // pre-filled query could race it (the flake the initialQuery test hit).
  const tree = useObjectTreeStore();
  for (let i = 0; i < 40 && tree.relationsFor(LIVE.id).length === 0; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  return wrapper;
}

function items(wrapper: Awaited<ReturnType<typeof openSwitcher>>) {
  return Array.from(wrapper.findAll(".item"));
}

describe("QuickSwitcher (#2100)", () => {
  beforeEach(() => {
    mem.clear();
    vi.mocked(dbListChildren).mockReset();
    vi.mocked(dbTableRowCounts).mockReset();
  });

  afterEach(() => {
    current?.unmount();
    current = null;
    document.body.innerHTML = "";
  });

  it("searches every connection — a connection row plus its loaded tree's tables", async () => {
    const wrapper = await openSwitcher();
    expect(wrapper.find("[data-testid='quick-switcher']").exists()).toBe(true);
    // The connection rows hand off to the servers themselves…
    const texts = items(wrapper).map((el) => el.text());
    expect(texts.some((t) => t.includes("Live Shop"))).toBe(true);
    // …and the live tree's tables join the search, not just the
    // selected connection's (the old behavior searched one tree).
    expect(texts.some((t) => t.includes("t42"))).toBe(true);
    // Demo objects stay searchable with their own counts.
    expect(texts.some((t) => t.includes("users") && t.includes("5"))).toBe(true);
  });

  it("renders the bridge's row count on the matching row", async () => {
    const wrapper = await openSwitcher();
    const row = items(wrapper).find((el) => el.text().includes("t3") && el.text().includes("Live Shop"));
    expect(row).toBeDefined();
    expect(row!.get(".meta").text()).toContain("42");
  });

  it("beyond the old 50-row cap — all 61 live rows plus the rest render", async () => {
    const wrapper = await openSwitcher();
    expect(items(wrapper).length).toBeGreaterThan(50);
    expect(items(wrapper).length).toBe(TABLES.length + 1 + DEMO_CONNECTION.objects.length + 2);
  });

  it("highlights the query's first hit inside the name", async () => {
    const wrapper = await openSwitcher();
    const input = wrapper.get("input.query");
    await input.setValue("t12");
    await pumpUntil(() => items(wrapper).length > 0);
    const rows = items(wrapper);
    expect(rows.length).toBeGreaterThan(0);
    const marked = rows[0]!.findAll("mark.hl");
    expect(marked.length).toBe(1);
    expect(marked[0]!.text()).toBe("t12");
    // The name still reads whole around the highlight.
    expect(rows[0]!.get(".name").text()).toContain("t12");
  });

  it("clicking a table hands off to select + selectObject", async () => {
    const wrapper = await openSwitcher();
    const nav = useShellNavStore();
    const row = items(wrapper).find((el) =>
      el.text().includes("t42") && el.text().includes("Live Shop"),
    )!;
    // The real mouse flow: hover moves the highlight, click opens the
    // SELECTED row (openHit reads `selected`, not the event target).
    await row.trigger("mouseenter");
    await row.trigger("click");
    await flushPromises();
    expect(nav.selectedConnectionId).toBe("live1");
    expect(nav.selectedObject).toMatchObject({
      connectionId: "live1",
      name: "t42",
      kind: "table",
      schema: "main",
      objectId: "sqlite:table:main:t42",
    });
    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it("clicking a connection row hands off to the connection", async () => {
    const wrapper = await openSwitcher();
    const nav = useShellNavStore();
    const row = items(wrapper).find((el) => el.text().includes("Live Shop"))!;
    await row.trigger("click");
    await flushPromises();
    expect(nav.selectedConnectionId).toBe("live1");
    expect(nav.selectedObject).toBeNull();
  });

  it("keeps the #2099 initialQuery hand-off from the palette", async () => {
    const wrapper = await openSwitcher("t12");
    expect(wrapper.get("input.query").element instanceof HTMLInputElement).toBe(true);
    expect((wrapper.get("input.query").element as HTMLInputElement).value).toBe("t12");
    // The pre-filled query filters from the first paint.
    const rows = items(wrapper);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((el) => el.text().includes("t12"))).toBe(true);
  });

  it("an unmatched query shows the empty state", async () => {
    const wrapper = await openSwitcher();
    await wrapper.get("input.query").setValue("zzz-nothing");
    await pumpUntil(() => wrapper.find(".empty").exists());
    expect(items(wrapper)).toHaveLength(0);
    expect(wrapper.get(".empty").text()).toBe("No matching objects");
  });
});