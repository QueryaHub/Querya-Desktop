//! #2471: the read-only toggle's error voice is split — "no connection
//! selected" no longer speaks for "a non-SQLite connection". Driven
//! through the REAL App.vue (the e2e harness) via the command palette.
import { describe, expect, it } from "vitest";
import type { E2eApp } from "../e2e/harness";
import { mountE2eApp } from "../e2e/harness";
import {
  useConnectionsStore,
  type LiveConnection,
} from "../stores/connections";
import { useShellNavStore } from "../stores/shellNav";

/** Open the palette, filter to the read-only command, run it. */
async function toggleReadOnly(app: E2eApp): Promise<string> {
  window.dispatchEvent(
    new KeyboardEvent("keydown", { key: "p", ctrlKey: true }),
  );
  // The palette is an async component — poll for it.
  await app.until(() => app.byTestId("command-palette"), "the palette");
  const palette = app.byTestId("command-palette")!;
  const input = palette.querySelector<HTMLInputElement>("input.query")!;
  input.value = "Read-Only";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await app.settle();
  const option = palette.querySelector<HTMLElement>("[role='option']")!;
  option.click();
  await app.settle();
  return app.byTestId("status-bar")!.textContent ?? "";
}

describe("read-only toggle voice (#2471)", () => {
  it("no selection names the selection, not SQLite", async () => {
    const app = await mountE2eApp();
    const status = await toggleReadOnly(app);
    expect(status).toContain("Select a connection to toggle read-only");
    expect(status).not.toContain("SQLite");
    app.wrapper.unmount();
  });

  it("a non-SQLite connection keeps the SQLite voice", async () => {
    const app = await mountE2eApp();
    const connections = useConnectionsStore();
    const pg: LiveConnection = {
      id: "pg1",
      name: "prod",
      driver: "postgres",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      connected: true,
    };
    connections.items.push(pg);
    connections.byId.set(pg.id, pg);
    useShellNavStore().selectConnection(pg.id);
    const status = await toggleReadOnly(app);
    expect(status).toContain("Read-only applies to SQLite connections");
    app.wrapper.unmount();
  });
});