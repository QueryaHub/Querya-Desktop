//! #2623: the connection-home count chips pluralize — the same inline
//! `n === 1 ? "" : "s"` family as the #2600 Groupings chip.
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import ConnectionHome from "./ConnectionHome.vue";
import {
  useConnectionsStore,
  type LiveConnection,
} from "../stores/connections";
import { useShellNavStore } from "../stores/shellNav";
import { useObjectTreeStore, type TreeUiNode } from "../stores/objectTree";

const CONN: LiveConnection = {
  id: "pg1",
  driver: "postgres",
  name: "prod",
  host: "db.example.com",
  port: 5432,
  database: "app",
  user: "u",
  environment: "staging",
  mock: true,
};

function relation(
  id: string,
  kind: "table" | "view",
  name: string,
): TreeUiNode {
  return {
    id,
    kind,
    name,
    expandable: false,
    expanded: false,
    children: { s: "loaded", items: [] },
  };
}

/** Mount the home with `conn` selected and `relations` in its tree. */
function homeWith(conn: LiveConnection, relations: TreeUiNode[] = []) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const connections = useConnectionsStore();
  connections.items.push({ ...conn });
  connections.byId.set(conn.id, conn);
  useShellNavStore().selectConnection(conn.id);
  useObjectTreeStore().byConnection.set(conn.id, {
    roots: relations,
    loading: false,
    error: null,
    loaded: true,
  });
  const wrapper = mount(ConnectionHome, { global: { plugins: [pinia] } });
  mounted.push(wrapper);
  return wrapper;
}

/** The home with one selected (mock) PG connection and the given
 * relations already in its object tree. */
function home(...relations: TreeUiNode[]): VueWrapper {
  return homeWith(CONN, relations);
}

// #2612: HomeTabStrip (and its liquid-glass) mounts through
// defineAsyncComponent — let the chunk resolve and the glass watcher flush
// while the jsdom environment is still alive, then unmount, so the glass
// teardown runs on a live scope instead of as an unhandled rejection.
const mounted: VueWrapper[] = [];
afterEach(async () => {
  await flushPromises();
  for (const wrapper of mounted.splice(0)) await wrapper.unmount();
  await flushPromises();
});

/** The "Schemas / tables" chip value with its template whitespace
 * collapsed. */
function chipText(wrapper: VueWrapper): string {
  const chip = wrapper
    .findAll(".chip")
    .find((c) => c.find(".chip-l").text() === "Schemas / tables")!;
  return chip.get(".chip-v").text().replace(/\s+/g, " ");
}

describe("ConnectionHome count chips (#2623)", () => {
  it("the info chip is singular for one table and one view", () => {
    const wrapper = home(
      relation("t1", "table", "users"),
      relation("v1", "view", "active_users"),
    );
    expect(chipText(wrapper)).toBe("1 table · 1 view");
  });

  it("the info chip pluralizes counts above one", () => {
    const wrapper = home(
      relation("t1", "table", "users"),
      relation("t2", "table", "posts"),
      relation("v1", "view", "active_users"),
    );
    expect(chipText(wrapper)).toBe("2 tables · 1 view");
  });

  it("the Tables card counts one view in the singular", () => {
    const wrapper = home(
      relation("t1", "table", "users"),
      relation("v1", "view", "active_users"),
    );
    expect(wrapper.get(".tables-card .count").text()).toBe("1");
    expect(wrapper.get(".tables-card .count.muted").text()).toBe("1 view");
  });
});
const SQLITE: LiveConnection = {
  id: "lite1",
  driver: "sqlite",
  name: "demo",
  path: "/tmp/demo.db",
  mock: true,
};

/** The Pages chip's value with its template whitespace collapsed. */
function pagesChipText(wrapper: VueWrapper): string {
  const chip = wrapper
    .findAll(".chip")
    .find((c) => c.find(".chip-l").text() === "Pages / Page Size")!;
  return chip.get(".chip-v").text().replace(/\s+/g, " ");
}

describe("ConnectionHome pages chip (#2805)", () => {
  it("renders «N pages · X page size», not the broken fraction", async () => {
    const wrapper = homeWith(SQLITE);
    await flushPromises();
    // The mock overview reports 0 pages / 0 B — the old copy read
    // "0 / 0 B"; the ported format keeps a unit on each value.
    expect(pagesChipText(wrapper)).toBe("0 pages · 0 B page size");
  });
});
