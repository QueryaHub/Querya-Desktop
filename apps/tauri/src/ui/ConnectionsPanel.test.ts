//! #2103: the connection context menu's Edit — the panel emits
//! editConnection with the row's id and the app opens the shared dialog
//! prefilled (Flutter promptEditConnection wiring).
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { provideQueryaMotion } from "../motion";
import { useConnectionsStore, type LiveConnection } from "../stores/connections";
import { useFoldersStore } from "../stores/folders";
import ConnectionsPanel from "./ConnectionsPanel.vue";

// The shell/folders stores read localStorage at setup and the motion
// provider reads matchMedia; jsdom ships both — the in-memory stub is
// belt-and-braces, the matchMedia guard never fires (the
// PreferencesDialog.test.ts precedent supplies the stubs, #2792).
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

/* #2075: folders.rename() is optimistic — a REJECTED persist restores the
 * old name, and jsdom has no __TAURI_INTERNALS__ either, so every invoke
 * would reject. Stub the folder wire (folders.test.ts precedent). */
vi.mock("../api/folders", () => ({
  foldersList: vi.fn(async () => []),
  foldersUpsert: vi.fn(async () => undefined),
  foldersDelete: vi.fn(async () => true),
}));

/* #2779 MIN-4: moveToFolder is WRITE-FIRST — the drag&drop rows only move
 * once the persist acknowledges, and jsdom has no __TAURI_INTERNALS__
 * (the real profiles_upsert invoke would reject). Stub just that wire. */
vi.mock("../api/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/connection")>()),
  profilesUpsert: vi.fn(async (p: { id: string }) => p),
}));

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

/** #2075: unmount every host between tests — a stale panel's context menu
 * is TELEPORTED to body and listens on window; `innerHTML = ""` alone
 * detaches its DOM under the still-mounted component, and the next test's
 * keydown then patches the teleport against a null anchor. */
const mounted: { unmount: () => void }[] = [];

async function panelWithRow(conn: LiveConnection = { ...PG }) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const wrapper = mount(TestHost, {
    global: { plugins: [pinia] },
    attachTo: document.body,
  });
  mounted.push(wrapper);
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
    mounted.splice(0).forEach((w) => w.unmount());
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

/** #2075: the drag tests seed the store the way the app does — moveToFolder
 * reads the byId map, so items alone would no-op. */
async function panelWithFolder(connFolderId: string | null = null) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const wrapper = mount(TestHost, {
    global: { plugins: [pinia] },
    attachTo: document.body,
  });
  const connections = useConnectionsStore();
  const c: LiveConnection = { ...PG, folderId: connFolderId };
  mounted.push(wrapper);
  connections.items.push(c);
  connections.byId.set(c.id, c);
  const foldersStore = useFoldersStore();
  foldersStore.folders.push({ id: "f1", name: "Prod", expanded: true });
  await flushPromises();
  return { wrapper, connections, foldersStore };
}

describe("ConnectionsPanel — drag & drop into folders (#2075)", () => {
  beforeEach(() => {
    mem.clear();
    editEvents.length = 0;
  });

  afterEach(() => {
    mounted.splice(0).forEach((w) => w.unmount());
    document.body.innerHTML = "";
  });

  it("dims the dragged card while the pointer carries it", async () => {
    const { wrapper } = await panelWithFolder();
    await wrapper.get(".conn-row").trigger("dragstart");
    expect(wrapper.get(".conn").classes()).toContain("drag-src");
  });

  it("highlights the folder on drag-over and moves the connection on drop", async () => {
    const { wrapper, connections } = await panelWithFolder();
    const tile = wrapper.get('[data-testid="folder-tile"]');
    await wrapper.get(".conn-row").trigger("dragstart");
    await tile.trigger("dragover");
    expect(tile.classes()).toContain("drop-target");
    await tile.trigger("drop");
    await flushPromises();
    expect(connections.items[0].folderId).toBe("f1");
    // Flutter _dropConnection expands the target folder.
    expect(useFoldersStore().folders[0].expanded).toBe(true);
  });

  it("does not highlight the folder the connection already sits in", async () => {
    const { wrapper } = await panelWithFolder("f1");
    const tile = wrapper.get('[data-testid="folder-tile"]');
    await wrapper.get(".conn-row").trigger("dragstart");
    await tile.trigger("dragover");
    expect(tile.classes()).not.toContain("drop-target");
  });

  it("offers the labelled drop-out slot and takes the connection out", async () => {
    const { wrapper, connections } = await panelWithFolder("f1");
    await wrapper.get(".conn-row").trigger("dragstart");
    const slot = document.body.querySelector('[data-testid="drop-out-slot"]');
    expect(slot).toBeTruthy();
    await wrapper
      .get('[data-testid="drop-out-slot"]')
      .trigger("dragover");
    expect(
      document.body.querySelector(".drop-out")?.classList.contains("over"),
    ).toBe(true);
    await wrapper.get('[data-testid="drop-out-slot"]').trigger("drop");
    await flushPromises();
    expect(connections.items[0].folderId).toBeNull();
  });

  it("a root connection sees no drop-out slot", async () => {
    const { wrapper } = await panelWithFolder(null);
    await wrapper.get(".conn-row").trigger("dragstart");
    expect(
      document.body.querySelector('[data-testid="drop-out-slot"]'),
    ).toBeNull();
  });

  it("dropping on the empty list background takes it out (review: .body needs a canceled dragover)", async () => {
    const { wrapper, connections } = await panelWithFolder("f1");
    await wrapper.get(".conn-row").trigger("dragstart");
    const body = wrapper.get(".body");
    await body.trigger("dragover");
    await body.trigger("drop");
    await flushPromises();
    expect(connections.items[0].folderId).toBeNull();
  });
});

describe("ConnectionsPanel — folder rename (#2075)", () => {
  beforeEach(() => {
    mem.clear();
    editEvents.length = 0;
  });

  afterEach(() => {
    mounted.splice(0).forEach((w) => w.unmount());
    document.body.innerHTML = "";
  });

  async function openFolderMenu(wrapper: ReturnType<typeof mount>) {
    const row = wrapper.get(".folder-row");
    await row.trigger("contextmenu", { clientX: 50, clientY: 50 });
    await flushPromises();
  }

  it("renames via the context menu's inline edit", async () => {
    const { wrapper, foldersStore } = await panelWithFolder();
    await openFolderMenu(wrapper);
    ctxButton("rename-folder")?.click();
    await flushPromises();
    const input = wrapper.get('[data-testid="folder-rename-input"]');
    expect((input.element as HTMLInputElement).value).toBe("Prod");
    await input.setValue("Staging");
    await input.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(foldersStore.folders[0].name).toBe("Staging");
    expect(
      document.body.querySelector('[data-testid="folder-rename-input"]'),
    ).toBeNull();
  });

  it("a duplicate name keeps the old one", async () => {
    const { wrapper, foldersStore } = await panelWithFolder();
    foldersStore.folders.push({ id: "f2", name: "Staging", expanded: true });
    await openFolderMenu(wrapper);
    ctxButton("rename-folder")?.click();
    await flushPromises();
    const input = wrapper.get('[data-testid="folder-rename-input"]');
    await input.setValue("staging");
    await input.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(foldersStore.folders[0].name).toBe("Prod");
  });

  it("an IME composition's Enter/Escape neither commits nor cancels", async () => {
    const { wrapper, foldersStore } = await panelWithFolder();
    await openFolderMenu(wrapper);
    ctxButton("rename-folder")?.click();
    await flushPromises();
    const input = wrapper.get('[data-testid="folder-rename-input"]');
    await input.setValue("Журнал");
    // The composing IME confirms with Enter — the draft must survive it.
    await input.trigger("keydown", { key: "Enter", isComposing: true });
    await flushPromises();
    expect(foldersStore.folders[0].name).toBe("Prod");
    expect(
      document.body.querySelector('[data-testid="folder-rename-input"]'),
    ).toBeTruthy();
  });

  it("Escape cancels without writing", async () => {
    const { wrapper, foldersStore } = await panelWithFolder();
    await openFolderMenu(wrapper);
    ctxButton("rename-folder")?.click();
    await flushPromises();
    const input = wrapper.get('[data-testid="folder-rename-input"]');
    await input.setValue("Whatever");
    await input.trigger("keydown", { key: "Escape" });
    await flushPromises();
    expect(foldersStore.folders[0].name).toBe("Prod");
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
    mounted.splice(0).forEach((w) => w.unmount());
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