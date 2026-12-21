//! #2111: the error path — a saved connection whose host refuses the
//! connect lands on the #2655 error stack: one toast carrying the
//! connection name and the formatted driver message.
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

import {
  BROKEN_REDIS_PROFILE,
  FIXTURE_PROFILE,
  mountE2eApp,
  type E2eApp,
} from "./harness";

describe("error surface — the refused connection (#2111)", () => {
  let app: E2eApp;

  beforeEach(async () => {
    app = await mountE2eApp({
      profiles: [FIXTURE_PROFILE, BROKEN_REDIS_PROFILE],
    });
  });

  afterEach(() => {
    app.wrapper.unmount();
    document.body.innerHTML = "";
  });

  it("bad connect → the error stack names the connection and the cause", { timeout: 20000 }, async () => {
    await app.until(
      () => app.allByTestId("connection-row").length === 2,
      "the sidebar to hydrate both saved connections",
    );
    const row = app
      .allByTestId("connection-row")
      .find((r) => r.querySelector(".conn-name")?.textContent === "cold-cache");
    row!.querySelector<HTMLElement>(".conn-main")!.click();

    await app.until(
      () => app.byTestId("connection-error-stack"),
      "the error stack",
    );
    const toast = app.byTestId("connection-error-toast")!;
    expect(toast.textContent).toContain("cold-cache");
    expect(toast.textContent).toContain("Connection refused");
    expect(
      app.backend
        .callsFor("profiles_connect_redis")
        .some(
          (c) =>
            (c.args.request as { host?: string } | undefined)?.host ===
            "bad-host",
        ),
    ).toBe(true);
  });
});