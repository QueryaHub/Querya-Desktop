//! #2100: the Welcome Tour first run — the seen-flag persists, the tour
//! auto-opens once on a first launch (nothing saved, tour never seen),
//! and the Help menu's Welcome Tour entry re-opens it by hand.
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

import { installDomStubs, mountE2eApp, type E2eApp } from "./harness";

let app: E2eApp | null = null;

/** The preferences store's storage key — the seen flag rides it. */
const PREFS_KEY = "querya.preferences.v1";

function dismissTour() {
  document
    .querySelector<HTMLElement>('[data-testid="welcome-tour-close"]')!
    .click();
}

describe("Welcome Tour first run (#2100)", () => {
  beforeEach(() => {
    // jsdom ships localStorage — the harness's in-memory stub stands in
    // belt-and-braces (the ConnectionsPanel.test.ts precedent), and the
    // seen-flag assertions below read through it. (#2792)
    installDomStubs();
    localStorage.clear();
  });

  afterEach(() => {
    app?.wrapper.unmount();
    app = null;
    document.body.innerHTML = "";
    localStorage.clear();
  });

  it("auto-opens on first launch and persists the seen flag", async () => {
    app = await mountE2eApp({ profiles: [] });
    // First launch: no saved connections, the tour never seen.
    await app.until(() => app!.byTestId("welcome-tour"), "the first-run tour");
    dismissTour();
    await app.until(
      () => !app!.byTestId("welcome-tour"),
      "the tour to close",
    );
    // Every close path marks the tour seen (Flutter
    // setHasCompletedWelcomeTour parity) — the debounced preference
    // write lands in storage.
    await app.until(
      () =>
        (localStorage.getItem(PREFS_KEY) ?? "").includes(
          '"hasCompletedWelcomeTour":true',
        ),
      "the seen flag to persist",
    );
  });

  it("a second launch skips the tour; Help › Welcome Tour re-opens it", async () => {
    localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({ hasCompletedWelcomeTour: true }),
    );
    app = await mountE2eApp({ profiles: [] });
    await app.until(() => app!.byTestId("main-screen"), "the shell");
    await app.settle();
    expect(app.byTestId("welcome-tour")).toBeNull();

    // The Help menu's tour entry — the manual re-open path. Keyed on the
    // menubar testid + menuitem role (#2717 m13), not the `.top`/`.q-menu-item`
    // house classes — those are kit-remap details, not contract.
    const menubar = document.body.querySelector<HTMLElement>(
      '[data-testid="title-menubar"]',
    )!;
    const help = Array.from(
      menubar.querySelectorAll<HTMLElement>("button"),
    ).find((b) => b.textContent?.trim() === "Help");
    expect(help, "the Help menu button").toBeTruthy();
    help!.click();
    await app.settle();
    const item = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((b) => b.textContent?.includes("Welcome Tour"));
    expect(item, "the Welcome Tour menu entry").toBeTruthy();
    item!.click();
    await app.until(
      () => app!.byTestId("welcome-tour"),
      "the tour from the Help menu",
    );
  });
});