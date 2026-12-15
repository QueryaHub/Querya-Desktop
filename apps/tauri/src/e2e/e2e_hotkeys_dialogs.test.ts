//! #2466: global mod keys stay below open dialogs — the hotkeys target
//! the workspace, and the Ctrl+N clobber guard covers the URL dialog.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const h = await import("./harness");
  return h.fakeTauriCore();
});

import { mountE2eApp, type E2eApp } from "./harness";
import { useWorkspaceStore } from "../stores/workspace";

function pressCtrl(key: string) {
  window.dispatchEvent(
    new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true }),
  );
}

/** The sidebar row click — the compact connectShop of e2e_happy_path. */
async function connectShop(app: E2eApp) {
  await app.until(
    () => app.byTestId("connection-row"),
    "the sidebar to hydrate the saved connection",
  );
  app
    .byTestId("connection-row")!
    .querySelector<HTMLElement>(".conn-main")!
    .click();
  await app.until(() => app.byTestId("connection-home"), "ConnectionHome");
}

describe("global hotkeys over dialogs (#2466)", () => {
  let app: E2eApp;

  beforeEach(async () => {
    app = await mountE2eApp();
  });

  afterEach(() => {
    app.wrapper.unmount();
    document.body.innerHTML = "";
  });

  it("Ctrl+P does not stack the palette over an open quick switcher", async () => {
    await app.until(() => app.byTestId("hero-new-from-url"), "the empty hero");
    pressCtrl("k");
    await app.until(() => app.byTestId("quick-switcher"), "the quick switcher");
    pressCtrl("p");
    await app.settle();
    expect(app.byTestId("command-palette")).toBeNull();
  });

  it("Ctrl+N does not re-enter the connection dialog over the URL dialog", async () => {
    await app.until(() => app.byTestId("hero-new-from-url"), "the empty hero");
    app.byTestId("hero-new-from-url")!.click();
    await app.until(
      () => app.byTestId("new-connection-url-dialog"),
      "the URL dialog",
    );
    pressCtrl("n");
    await app.settle();
    expect(app.byTestId("new-connection-dialog")).toBeNull();
  });

  /* #2543: the workspace tab hotkeys (Ctrl+T/W/Tab, ConnectionHome) join
     the #2466 rule — an open dialog owns the keyboard, so the chord must
     not stack a tab behind the scrim, drag the dirty guard, or cycle the
     tabs while the focus trap is up. */
  it("workspace hotkeys stay below an open dialog (#2543)", async () => {
    await connectShop(app);
    // #2612 wave 2b: the strip is the kit GlassTabs in an async chunk —
    // wait for its tabs before clicking.
    await app.until(() => app.byTestId("home-tab-sql"), "the kit tab strip");
    app.byTestId("home-tab-sql")!.click();
    await app.until(() => app.byTestId("sql-workspace"), "the SQL workspace");
    const workspace = useWorkspaceStore(app.pinia);
    // A second tab so Ctrl+Tab has somewhere to cycle to.
    app.byTestId("tab-add")!.click();
    await app.settle();
    expect(workspace.tabs.length).toBe(2);

    // Baseline: with no dialog open Ctrl+T still adds a tab.
    pressCtrl("t");
    await app.settle();
    expect(workspace.tabs.length).toBe(3);
    const activeId = workspace.activeId;

    // Preferences opens — from here the dialog stack owns the keyboard.
    pressCtrl(",");
    await app.until(
      () => app.byTestId("preferences-dialog"),
      "the preferences dialog",
    );
    pressCtrl("t");
    await app.settle();
    expect(workspace.tabs.length).toBe(3); // no tab behind the scrim
    pressCtrl("w");
    await app.settle();
    expect(workspace.tabs.length).toBe(3); // the dirty guard stays put
    pressCtrl("Tab");
    await app.settle();
    expect(workspace.activeId).toBe(activeId); // no cycling under the trap
  });
});