//! #2111: the workspace-tab e2e — Ctrl+T opens an independent SQL tab,
//! Ctrl+W closes it, and the unsaved-changes guard (#2076, the #2104
//! confirm dialog) sits between: Cancel keeps the tab, «Discard &
//! close» removes it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const h = await import("./harness");
  return h.fakeTauriCore();
});
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(async () => null),
  save: vi.fn(async () => null),
  message: vi.fn(async () => undefined),
  ask: vi.fn(async () => false),
  confirm: vi.fn(async () => true),
}));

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

/** Enter the SQL surface — the workspace hotkeys' gate (#2543). */
async function openSqlWorkspace(app: E2eApp) {
  await app.until(() => app.byTestId("home-tab-sql"), "the kit tab strip");
  app.byTestId("home-tab-sql")!.click();
  await app.until(() => app.byTestId("sql-workspace"), "the SQL workspace");
}

/** The confirm dialog's Cancel — the footer's ghost button (#2104). */
function cancelConfirm(app: E2eApp) {
  const footer = app.byTestId("confirm-dialog")!.querySelector("footer")!;
  const cancel = Array.from(footer.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === "Cancel",
  );
  if (!cancel) throw new Error("the confirm dialog carries no Cancel button");
  cancel.click();
}

describe("workspace tabs — Ctrl+T / Ctrl+W + the dirty guard (#2111)", () => {
  let app: E2eApp;

  beforeEach(async () => {
    app = await mountE2eApp();
  });

  afterEach(() => {
    app.wrapper.unmount();
    document.body.innerHTML = "";
  });

  it("Ctrl+T opens; Ctrl+W closes behind the unsaved-changes guard", { timeout: 20000 }, async () => {
    await connectShop(app);
    await openSqlWorkspace(app);
    const workspace = useWorkspaceStore(app.pinia);
    const before = workspace.tabs.length;
    expect(app.byTestId("tab-strip")).not.toBeNull();

    /* OPEN — Ctrl+T adds an active SQL tab to the strip. */
    pressCtrl("t");
    await app.settle();
    expect(workspace.tabs.length).toBe(before + 1);
    const opened = workspace.activeTab!;
    expect(opened.kind).toBe("sql");
    expect(app.byTestId(`tab-${opened.id}`)).not.toBeNull();

    /* Dirty the tab — the guard's precondition (#2076). */
    workspace.setSql(opened.id, "SELECT 2");
    await app.settle();
    expect(
      app
        .byTestId(`tab-${opened.id}`)!
        .querySelector('[data-testid="tab-dirty"]'),
    ).not.toBeNull();

    /* CLOSE, cancelled — the tab survives. */
    pressCtrl("w");
    await app.until(() => app.byTestId("confirm-dialog"), "the close guard");
    expect(app.byTestId("confirm-dialog")!.textContent).toContain(
      "unsaved changes",
    );
    cancelConfirm(app);
    await app.until(
      () => app.byTestId("confirm-dialog") === null,
      "the cancelled dialog to leave",
    );
    expect(workspace.tabs.length).toBe(before + 1);
    expect(app.byTestId(`tab-${opened.id}`)).not.toBeNull();

    /* CLOSE, confirmed — «Discard & close» removes the tab; the guard
       passes holdSeconds 0, so the accept button arms at once (#2467). */
    pressCtrl("w");
    await app.until(
      () => app.byTestId("confirm-dialog"),
      "the close guard again",
    );
    const accept = app.byTestId("confirm-accept")!;
    expect(accept.textContent).toContain("Discard & close");
    accept.click();
    await app.until(
      () => workspace.tabs.length === before,
      "the discarded tab to close",
    );
    expect(app.byTestId(`tab-${opened.id}`)).toBeNull();
    // closeTab's fallback keeps a live tab selected.
    expect(workspace.activeTab).not.toBeNull();
  });
});