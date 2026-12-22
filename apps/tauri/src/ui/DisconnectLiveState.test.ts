//! #2462: a disconnected connection stays live in the UI — after
//! disconnect the status-bar dot goes dark (the name block yields to
//! «No connection») and the workspace Run button disables, while the
//! row itself stays selected for the reconnect-on-click paths.
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import {
  useConnectionsStore,
  type LiveConnection,
} from "../stores/connections";
import { useShellNavStore } from "../stores/shellNav";
import StatusBar from "./StatusBar.vue";
import SqlWorkspace from "./SqlWorkspace.vue";

vi.mock("../api/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/connection")>()),
  dbDisconnect: vi.fn(async () => {}),
}));

// The theme/motion readers need matchMedia and the shell store reads
// localStorage at setup; jsdom ships both — the in-memory stub is
// belt-and-braces, the matchMedia guard never fires, and ResizeObserver
// comes from vitest.setup.ts (the SqlEditor.test.ts / ConnectionsPanel
// .test.ts precedents, #2792).
const mem = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
});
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
// ResizeObserver: vitest.setup.ts installs the functional one before the
// file body, so the old per-file never-firing stub here was dead code. (#2775)

const PG: LiveConnection = {
  id: "pg1",
  driver: "postgres",
  name: "prod",
  host: "db.example.com",
  port: 5432,
  database: "app",
  user: "u",
  connected: true,
};

/** The real shell stack minus the result grid (glide) — TableObjectView
 * .test.ts's stub precedent; this test never produces a grid. */
const TestHost = defineComponent({
  setup() {
    return () => h("div", [h(StatusBar), h(SqlWorkspace)]);
  },
});

async function mountShell(): Promise<VueWrapper> {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useConnectionsStore();
  store.items.push({ ...PG });
  store.byId.set("pg1", store.items[0]!);
  useShellNavStore().selectConnection("pg1");
  const wrapper = mount(TestHost, {
    global: { plugins: [pinia], stubs: { ResultViewPane: true } },
    attachTo: document.body,
  });
  await flushPromises();
  return wrapper;
}

function dot(wrapper: VueWrapper) {
  return wrapper.find(".dot");
}

function runButton(wrapper: VueWrapper) {
  return wrapper.find('[data-testid="sql-run"]');
}

describe("disconnected connection stays live (#2462)", () => {
  it("disconnect clears the status dot and disables Run", async () => {
    const wrapper = await mountShell();

    // Baseline: a LIVE row paints the dot and enables Run.
    expect(dot(wrapper).classes()).toContain("on");
    expect(runButton(wrapper).attributes("disabled")).toBeUndefined();

    await useConnectionsStore().disconnect("pg1");
    await flushPromises();

    // The dot goes dark and the name block yields to the muted label…
    expect(dot(wrapper).classes()).not.toContain("on");
    expect(wrapper.find(".muted").text()).toBe("No connection");
    // …and Run disables over the dead session — the row stays selected.
    expect(runButton(wrapper).attributes("disabled")).toBeDefined();
    expect(useShellNavStore().selectedConnectionId).toBe("pg1");

    wrapper.unmount();
  });
});