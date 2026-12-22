//! #2111: the extensions RPC e2e — the hello panel's round-trip through
//! the harness's fake host: the palette command boots
//! ExtensionPanelDialog, `panel.get` answers the SDUI descriptor, the
//! panel renders it, «Ping host» calls `system.ping` and the reply lands
//! on the trace line. The descriptor the harness serves IS the sample —
//! the #2310 U12 pair keeps it in step with the sidecar binary's payload.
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

function pressCtrl(key: string) {
  window.dispatchEvent(
    new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true }),
  );
}

/** One SDUI button by its descriptor id (the renderer's stable hook). */
function sduiButton(id: string): HTMLElement {
  const btn = document.querySelector<HTMLElement>(
    `[data-sdui-button="${id}"]`,
  );
  if (!btn) throw new Error(`no SDUI button ${id}`);
  return btn;
}

describe("extensions — the hello panel RPC round-trip (#2111)", () => {
  let app: E2eApp;

  beforeEach(async () => {
    app = await mountE2eApp();
  });

  afterEach(() => {
    app.wrapper.unmount();
    document.body.innerHTML = "";
  });

  it("palette → panel.get render → Ping host → system.ping → dismiss", { timeout: 20000 }, async () => {
    /* The palette entry mirrors the manifest contribution (#2304). */
    pressCtrl("p");
    await app.until(() => app.byTestId("command-palette"), "the palette");
    const input = app
      .byTestId("command-palette")!
      .querySelector<HTMLInputElement>("input")!;
    input.value = "Open Hello Panel";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await app.settle();
    app
      .byTestId("command-palette")!
      .querySelector<HTMLElement>("[role='option']")!
      .click();

    /* The dialog boots the extension host; the rendered panel IS the
       host's panel.get descriptor. */
    await app.until(
      () => app.byTestId("extension-panel-dialog"),
      "the panel dialog",
    );
    await app.until(
      () => document.body.textContent?.includes("Hello from SDUI"),
      "the rendered panel",
    );
    expect(
      app.backend
        .callsFor("ext_host_call")
        .some((c) => c.args.method === "panel.get"),
    ).toBe(true);

    /* The round-trip: the panel's button rides ext_host_call and the
       host's reply renders on the trace line. */
    sduiButton("hello.ping").click();
    await app.until(
      () =>
        (
          app.byTestId("extension-panel-last-action")?.textContent ?? ""
        ).includes("pong"),
      "the ping reply",
    );
    expect(app.byTestId("extension-panel-last-action")!.textContent).toContain(
      "system.ping",
    );
    expect(
      app.backend
        .callsFor("ext_host_call")
        .some((c) => c.args.method === "system.ping"),
    ).toBe(true);

    /* Dismiss — the manifest's second action closes the dialog. */
    sduiButton("hello.dismiss").click();
    await app.until(
      () => app.byTestId("extension-panel-dialog") === null,
      "the dismissed dialog to leave",
    );
  });
});