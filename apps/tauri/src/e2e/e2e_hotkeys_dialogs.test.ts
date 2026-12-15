//! #2466: global mod keys stay below open dialogs — the hotkeys target
//! the workspace, and the Ctrl+N clobber guard covers the URL dialog.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const h = await import("./harness");
  return h.fakeTauriCore();
});

import { mountE2eApp, type E2eApp } from "./harness";

function pressCtrl(key: string) {
  window.dispatchEvent(
    new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true }),
  );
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
});