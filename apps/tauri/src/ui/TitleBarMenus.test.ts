//! #2105: the titlebar Connection menu — it lists the environments
//! (None / Development / Staging / Production) in form order, marks the
//! selected connection's current tag with the check (the Flutter
//! Read-only check shape), and emits the pick for the app to persist;
//! the New* items re-emit the dialog opens.
import { createPinia, setActivePinia } from "pinia";
import { mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import TitleBarMenus from "./TitleBarMenus.vue";
import {
  useConnectionsStore,
  type LiveConnection,
} from "../stores/connections";
import { useShellNavStore } from "../stores/shellNav";

const STAGING: LiveConnection = {
  id: "pg1",
  driver: "postgres",
  name: "prod",
  host: "db.example.com",
  port: 5432,
  database: "app",
  user: "u",
  environment: "staging",
};

/** The menu with the selected connection registered — opened on the
 * Connection trigger; `select: false` leaves nothing selected. */
async function openConnectionMenu(select = true): Promise<VueWrapper> {
  const pinia = createPinia();
  setActivePinia(pinia);
  const connections = useConnectionsStore();
  connections.items.push({ ...STAGING });
  connections.byId.set(STAGING.id, STAGING);
  if (select) useShellNavStore().selectConnection(STAGING.id);
  const wrapper = mount(TitleBarMenus, {
    global: { plugins: [pinia] },
    attachTo: document.body,
  });
  const trigger = wrapper
    .findAll("button.top")
    .find((b) => b.text() === "Connection");
  expect(trigger).toBeTruthy();
  await trigger!.trigger("click");
  return wrapper;
}

function envLabels(wrapper: VueWrapper): string[] {
  return wrapper
    .findAll(".drop .q-menu-item__label")
    .map((l) => l.text());
}

function hasCheck(wrapper: VueWrapper, testId: string): boolean {
  return wrapper.find(`[data-testid='${testId}'] .q-menu-check`).exists();
}

describe("TitleBarMenus — Connection menu (#2105)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("lists the environments in form order, plus the connection actions", async () => {
    const wrapper = await openConnectionMenu();
    const labels = envLabels(wrapper);
    expect(labels).toContain("New Database Connection");
    expect(labels).toContain("New Connection from URL");
    expect(labels).toContain("Disconnect");
    const envs = labels.filter((l) =>
      ["None", "Development", "Staging", "Production"].includes(l),
    );
    expect(envs).toEqual(["None", "Development", "Staging", "Production"]);
  });

  it("marks the selected connection's tag with the check", async () => {
    const wrapper = await openConnectionMenu();
    expect(hasCheck(wrapper, "menu-env-staging")).toBe(true);
    expect(hasCheck(wrapper, "menu-env-development")).toBe(false);
    expect(hasCheck(wrapper, "menu-env-production")).toBe(false);
    expect(hasCheck(wrapper, "menu-env-none")).toBe(false);
  });

  it("a pick emits the tag for the app to persist, and closes the menu", async () => {
    const wrapper = await openConnectionMenu();
    await wrapper.get("[data-testid='menu-env-production']").trigger("click");
    expect(wrapper.emitted("setEnvironment")).toEqual([["production"]]);
    expect(wrapper.find(".drop").exists()).toBe(false);
  });

  it("None untags the connection", async () => {
    const wrapper = await openConnectionMenu();
    await wrapper.get("[data-testid='menu-env-none']").trigger("click");
    expect(wrapper.emitted("setEnvironment")).toEqual([[null]]);
  });

  it("an untagged connection carries the check on None", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const connections = useConnectionsStore();
    const untagged: LiveConnection = { ...STAGING, environment: null };
    connections.items.push(untagged);
    connections.byId.set(untagged.id, untagged);
    useShellNavStore().selectConnection(untagged.id);
    const wrapper = mount(TitleBarMenus, {
      global: { plugins: [pinia] },
      attachTo: document.body,
    });
    await wrapper
      .findAll("button.top")
      .find((b) => b.text() === "Connection")!
      .trigger("click");
    expect(hasCheck(wrapper, "menu-env-none")).toBe(true);
    expect(hasCheck(wrapper, "menu-env-staging")).toBe(false);
  });

  it("the tag items stay disabled without a selection", async () => {
    const wrapper = await openConnectionMenu(false);
    for (const id of [
      "menu-env-none",
      "menu-env-development",
      "menu-env-staging",
      "menu-env-production",
    ]) {
      expect(
        wrapper.get(`[data-testid='${id}']`).attributes("disabled"),
      ).toBeDefined();
    }
  });

  /* #2105 review round 2: the mock-row guard lives in the store —
     disconnect marks a demo row disconnected instead of removing it, so
     the menu item needs no special case and stays enabled like on every
     other surface. */
  it("Disconnect rides the store semantics on the demo (mock) row too", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const connections = useConnectionsStore();
    const demo: LiveConnection = {
      id: "demo",
      driver: "sqlite",
      name: "Demo (offline)",
      path: "/demo.db",
      mock: true,
    };
    connections.items.push(demo);
    connections.byId.set(demo.id, demo);
    useShellNavStore().selectConnection(demo.id);
    const wrapper = mount(TitleBarMenus, {
      global: { plugins: [pinia] },
      attachTo: document.body,
    });
    await wrapper
      .findAll("button.top")
      .find((b) => b.text() === "Connection")!
      .trigger("click");
    const disconnect = wrapper
      .findAll(".drop .q-menu-item")
      .find((b) => b.text().trim() === "Disconnect");
    expect(disconnect!.attributes("disabled")).toBeUndefined();
  });

  it("New Database Connection / from URL re-emit the dialog opens", async () => {
    const wrapper = await openConnectionMenu();
    const byLabel = (label: string) =>
      wrapper
        .findAll(".drop .q-menu-item")
        .find((b) => b.text().includes(label))!;
    await byLabel("New Database Connection").trigger("click");
    // The menu closed on the pick — reopen for the second item.
    await wrapper
      .findAll("button.top")
      .find((b) => b.text() === "Connection")!
      .trigger("click");
    await byLabel("New Connection from URL").trigger("click");
    expect(wrapper.emitted("newConnection")).toHaveLength(1);
    expect(wrapper.emitted("newConnectionFromUrl")).toHaveLength(1);
  });
});

//! #2596: the menu-bar redistribution — Edit keeps Command Palette and
//! Preferences; Go to Object moved to View so neither menu is a stub.
describe("TitleBarMenus — Edit/View split (#2596)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  async function openTopMenu(name: string): Promise<VueWrapper> {
    const pinia = createPinia();
    setActivePinia(pinia);
    const wrapper = mount(TitleBarMenus, {
      global: { plugins: [pinia] },
      attachTo: document.body,
    });
    const trigger = wrapper
      .findAll("button.top")
      .find((b) => b.text() === name);
    expect(trigger).toBeTruthy();
    await trigger!.trigger("click");
    return wrapper;
  }

  it("Edit keeps Command Palette and Preferences", async () => {
    const wrapper = await openTopMenu("Edit");
    expect(envLabels(wrapper)).toEqual(["Command Palette…", "Preferences…"]);
  });

  it("View carries Go to Object and Toggle Sidebar", async () => {
    const wrapper = await openTopMenu("View");
    expect(envLabels(wrapper)).toEqual(["Go to Object…", "Toggle Sidebar"]);
  });
});
//! #2691: the Help menu carries the log items — Flutter `log_actions.dart`
//! parity: Open Logs Folder and Copy Diagnostics after a divider.
describe("TitleBarMenus — Help log items (#2691)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  async function openHelpMenu(): Promise<VueWrapper> {
    const pinia = createPinia();
    setActivePinia(pinia);
    const wrapper = mount(TitleBarMenus, {
      global: { plugins: [pinia] },
      attachTo: document.body,
    });
    const trigger = wrapper
      .findAll("button.top")
      .find((b) => b.text() === "Help");
    expect(trigger).toBeTruthy();
    await trigger!.trigger("click");
    return wrapper;
  }

  it("Help ends with the log items, separated by a divider", async () => {
    const wrapper = await openHelpMenu();
    const drop = wrapper.find(".drop");
    expect(drop.findAll(".q-menu-item__label").map((l) => l.text())).toEqual([
      "Welcome Tour",
      "Check for Updates…",
      "About Querya",
      "Open Logs Folder",
      "Copy Diagnostics",
    ]);
    const divider = drop.find(".q-menu-divider");
    expect(divider.exists()).toBe(true);
    // The divider sits between the About item and the first log item.
    const nodes = drop.element.children;
    const dividerIndex = Array.from(nodes).findIndex((n) =>
      n.classList.contains("q-menu-divider"),
    );
    expect(dividerIndex).toBe(3);
  });

  it("the log items emit their app handlers", async () => {
    const wrapper = await openHelpMenu();
    // Grab both first — the first click closes the menu (act → close).
    const logsItem = wrapper.find("[data-testid='menu-open-logs-folder']");
    const diagItem = wrapper.find("[data-testid='menu-copy-diagnostics']");
    await logsItem.trigger("click");
    await diagItem.trigger("click");
    expect(wrapper.emitted("openLogsFolder")).toHaveLength(1);
    expect(wrapper.emitted("copyDiagnostics")).toHaveLength(1);
  });
});
