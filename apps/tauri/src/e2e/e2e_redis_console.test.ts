//! #2111: the Redis console e2e — connect a redis connection, walk the
//! sidebar key tree into the value pane (redis_read_key), and run a GET
//! through the CLI console (redis_exec). The tree rides the universal
//! node model (#2624): the same db_list_children the sqlite branch
//! serves, shaped flat by the UI's default mode.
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
  FIXTURE_PROFILE,
  mountE2eApp,
  REDIS_PROFILE,
  type E2eApp,
} from "./harness";

/** Click the saved row named `name` — the row for its tree chevron. */
async function clickRow(app: E2eApp, name: string): Promise<HTMLElement> {
  await app.until(
    () => app.allByTestId("connection-row").length > 0,
    "the sidebar to hydrate the saved connections",
  );
  const row = app
    .allByTestId("connection-row")
    .find((r) => r.querySelector(".conn-name")?.textContent === name);
  if (!row) throw new Error(`no connection row named ${name}`);
  row.querySelector<HTMLElement>(".conn-main")!.click();
  return row;
}

/** A .node-main row whose label is `name` — the tree's row button. */
function treeNode(name: string): HTMLElement {
  const btn = Array.from(
    document.body.querySelectorAll<HTMLElement>(".node-main"),
  ).find((b) => b.querySelector(".name")?.textContent === name);
  if (!btn) throw new Error(`no tree node named ${name}`);
  return btn;
}

function hasTreeNode(name: string): boolean {
  try {
    treeNode(name);
    return true;
  } catch {
    return false;
  }
}

describe("Redis console — connect + key get (#2111)", () => {
  let app: E2eApp;

  beforeEach(async () => {
    app = await mountE2eApp({ profiles: [FIXTURE_PROFILE, REDIS_PROFILE] });
  });

  afterEach(() => {
    app.wrapper.unmount();
    document.body.innerHTML = "";
  });

  it("connect → key tree → value pane; the CLI GET round-trips", { timeout: 20000 }, async () => {
    /* CONNECT — the sidebar row runs the real redis connect path. */
    const row = await clickRow(app, "cache");
    await app.until(
      () => app.backend.callsFor("profiles_connect_redis").length === 1,
      "the connect to reach the profile store",
    );
    await app.until(() => app.byTestId("redis-browser"), "the Redis workspace");

    /* The key tree — the connect tail auto-expands the row, and the
       selection watcher loads the roots (db0). */
    await app.until(() => app.byTestId("object-tree"), "the sidebar key tree");
    await app.until(() => hasTreeNode("db0"), "the db0 row");

    /* EXPAND db0 — the raw key rows render as the tree's leaves. */
    row.querySelector<HTMLElement>('[aria-label="Expand db0"]')!.click();
    await app.until(() => hasTreeNode("greeting"), "the key leaf");

    /* KEY GET — the tree's selection drives the value pane read. */
    treeNode("greeting").click();
    await app.until(() => app.byTestId("redis-key-type"), "the value pane");
    expect(app.byTestId("redis-selected-key")!.textContent).toBe("greeting");
    expect(app.byTestId("redis-key-type")!.textContent).toBe("string");
    expect(
      app.backend
        .callsFor("redis_read_key")
        .some((c) => c.args.key === "greeting"),
    ).toBe(true);
    const value = app.byTestId("redis-value") as HTMLTextAreaElement | null;
    expect(value?.value).toBe("hello from redis");

    /* The CLI console — GET through redis_exec renders the reply. */
    app.byTestId("redis-cli-toggle")!.click();
    await app.until(
      () => app.byTestId("redis-cli-console"),
      "the CLI console",
    );
    const input = app
      .byTestId("redis-cli-console")!
      .querySelector<HTMLInputElement>('[data-testid="redis-cli-input"]')!;
    const setValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    setValue.call(input, "GET cart:1");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    app.byTestId("redis-cli-run")!.click();
    await app.until(
      () => app.backend.callsFor("redis_exec").length === 1,
      "the CLI exec",
    );
    expect(app.byTestId("redis-cli-entries")!.textContent).toContain(
      '{"id":1,"items":2}',
    );
  });
});