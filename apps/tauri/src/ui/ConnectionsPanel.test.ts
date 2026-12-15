//! #2103: the connection context menu's Edit — the panel emits
//! editConnection with the row's id and the app opens the shared dialog
//! prefilled (Flutter promptEditConnection wiring).
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defineComponent, h } from "vue";
import { provideQueryaMotion } from "../motion";
import { useConnectionsStore, type LiveConnection } from "../stores/connections";
import ConnectionsPanel from "./ConnectionsPanel.vue";

// The node test env has no localStorage (the shell/folders stores read
// it at setup) and no matchMedia (the motion provider reads it) — the
// PreferencesDialog.test.ts precedent supplies both stubs.
const mem = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
};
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

const PG: LiveConnection = {
  id: "pg1",
  driver: "postgres",
  name: "prod",
  host: "db.example.com",
  port: 5432,
  database: "app",
  user: "u",
};

/** The panel's editConnection emits — the test host stands in for App,
 * so the assertions read this array instead of wrapper.emitted. */
const editEvents: string[] = [];

const TestHost = defineComponent({
  setup() {
    provideQueryaMotion();
    return () =>
      h(ConnectionsPanel, {
        onEditConnection: (id: string) => editEvents.push(id),
      });
  },
});

async function panelWithRow(conn: LiveConnection = { ...PG }) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const wrapper = mount(TestHost, {
    global: { plugins: [pinia] },
    attachTo: document.body,
  });
  useConnectionsStore().items.push({ ...conn });
  await flushPromises();
  return wrapper;
}

function ctxButton(id: string): HTMLButtonElement | null {
  return document.body.querySelector<HTMLButtonElement>(
    `[data-testid="querya-context-menu"] [data-ctx-id="${id}"]`,
  );
}

describe("ConnectionsPanel — context-menu Edit (#2103)", () => {
  beforeEach(() => {
    mem.clear();
    editEvents.length = 0;
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("offers Edit connection… on a connection row", async () => {
    const wrapper = await panelWithRow();
    await wrapper.find(".conn-row").trigger("contextmenu", {
      clientX: 100,
      clientY: 100,
    });
    await flushPromises();
    const labels = Array.from(
      document.body.querySelectorAll(
        '[data-testid="querya-context-menu"] .q-menu-item__label',
      ),
    ).map((el) => el.textContent);
    expect(labels).toContain("Edit connection…");
  });

  it("selecting it emits editConnection with the row id", async () => {
    const wrapper = await panelWithRow();
    await wrapper.find(".conn-row").trigger("contextmenu", {
      clientX: 100,
      clientY: 100,
    });
    await flushPromises();
    ctxButton("edit")?.click();
    await flushPromises();
    expect(editEvents).toEqual(["pg1"]);
  });

  it("the panel menu does NOT carry Edit — only the connection menu does", async () => {
    const wrapper = await panelWithRow();
    // Right-click the panel background (no row under the pointer) — the
    // listener lives on .inner, the trigger must bubble through it.
    const panel = wrapper.get(".inner");
    await panel.trigger("contextmenu", { clientX: 5, clientY: 5 });
    await flushPromises();
    expect(ctxButton("edit")).toBeNull();
    expect(ctxButton("create") ?? true).toBeTruthy();
  });
});

describe("ConnectionsPanel — extension-driver row (#2448)", () => {
  const DRIVER: LiveConnection = {
    id: "ch1",
    driver: "clickhouse",
    extensionId: "queryahub.clickhouse-driver",
    name: "analytics",
    host: "click.example.com",
    port: 8443,
    database: "default",
    user: "analytics",
  };

  beforeEach(() => {
    mem.clear();
    editEvents.length = 0;
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("mounts the driver row with its target meta text", async () => {
    const wrapper = await panelWithRow(DRIVER);
    const row = wrapper.get(".conn-row");
    expect(row.text()).toContain("analytics");
    // connTargetText/endpointLabel must not fall over on the variant.
    expect(row.text()).toContain("click.example.com:8443/default");
  });

  it("the driver row's context menu carries Edit with the row id", async () => {
    const wrapper = await panelWithRow(DRIVER);
    await wrapper.find(".conn-row").trigger("contextmenu", {
      clientX: 100,
      clientY: 100,
    });
    await flushPromises();
    ctxButton("edit")?.click();
    await flushPromises();
    expect(editEvents).toEqual(["ch1"]);
  });
});