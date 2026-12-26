//! #2111: the Tauri UI e2e suite — the twin of Flutter's test/e2e
//! (real MainScreen, isolated catalog). The REAL App.vue mounts in jsdom
//! over the harness's fake Tauri runtime and the core happy path is
//! driven through the DOM: connect → browse → query → stage → apply.
//!
//! Run: `pnpm test` (the tauri-ci frontend job owns it — the suite lives
//! under src/, so vitest's include picks it up with no extra CI job).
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
import { useQueryResultStore } from "../stores/queryResult";
import { useGridStagingStore } from "../stores/gridStaging";
import { useWorkspaceStore } from "../stores/workspace";
import { useShellNavStore } from "../stores/shellNav";
import { useGridFilterStore } from "../stores/gridFilter";

/** Click the saved sidebar row — the connect step (select → ensureConnected). */
async function connectShop(app: E2eApp) {
  await app.until(
    () => app.byTestId("connection-row"),
    "the sidebar to hydrate the saved connection",
  );
  const main = app
    .byTestId("connection-row")!
    .querySelector<HTMLElement>(".conn-main")!;
  main.click();
  await app.until(
    () => app.backend.callsFor("profiles_connect_sqlite").length === 1,
    "the connect to reach the profile store",
  );
  await app.until(() => app.byTestId("connection-home"), "ConnectionHome");
  expect(app.byTestId("status-bar")?.textContent).toContain("Connected");
}

/** The overview chip that opens `name` — the browse step. */
async function openTableChip(app: E2eApp, name: string) {
  await app.until(
    () => app.backend.callsFor("db_list_children").length > 0,
    "the object tree to load",
  );
  await app.until(
    () =>
      Array.from(document.body.querySelectorAll<HTMLElement>(".table-chip")).some(
        (chip) => chip.textContent?.includes(name),
      ),
    `the ${name} chip`,
  );
  const chip = Array.from(
    document.body.querySelectorAll<HTMLElement>(".table-chip"),
  ).find((c) => c.textContent?.includes(name))!;
  chip.click();
  await app.until(() => app.byTestId("table-object-view"), "the table view");
}

describe("UI e2e — core happy path (#2111)", () => {
  let app: E2eApp;

  beforeEach(async () => {
    app = await mountE2eApp();
  });

  afterEach(() => {
    app.wrapper.unmount();
    document.body.innerHTML = "";
  });

  it("connect → browse → query → stage → apply", { timeout: 20000 }, async () => {
    /* 1. CONNECT — the sidebar row click runs the real connect path. */
    await connectShop(app);

    /* 2. BROWSE — the overview lists the fixture tables (db_list_children)
       and the chip opens the table object surface. */
    await openTableChip(app, "customers");
    expect(app.byTestId("table-object-view")!.textContent).toContain("customers");

    /* 3. QUERY — loadTableData previewed the table: the streaming invoke
       ran and the result store + pane hold its rows. */
    await app.until(
      () =>
        app
          .backend.callsFor("db_execute_query")
          .some((c) => /select \* from "customers"/i.test(c.args.sql as string)),
      "the table preview query",
    );
    await app.until(() => app.byTestId("result-view-pane"), "the result pane");
    const query = useQueryResultStore();
    expect(query.columns).toEqual(["id", "name", "email"]);
    expect(query.rows).toHaveLength(3);
    expect(app.byTestId("result-grid-wrap")).not.toBeNull();

    /* #2082: the grid's right-click menu — Copy as TSV/CSV/JSON + Export
       CSV/JSON/Markdown/SQL dump. The copy lands in the harness's
       clipboard recorder; the export menu items exist with their
       format labels (the save wire is unit-tested in gridExport.test). */
    const writes = (window as unknown as Record<string, unknown>)
      .__CLIPBOARD_WRITES__ as string[];
    writes.length = 0;
    app
      .byTestId("result-grid")!
      .dispatchEvent(
        new MouseEvent("contextmenu", {
          clientX: 300,
          clientY: 200,
          bubbles: true,
          cancelable: true,
        }),
      );
    await app.until(
      () => document.querySelector('[data-testid="querya-context-menu"]'),
      "the grid context menu",
    );
    const menu = document.querySelector(
      '[data-testid="querya-context-menu"]',
    )!;
    // Keyed on the item ids the menu emits (#2717 m13), not the
    // `.row > button.q-menu-item` kit classes — top-level rows only,
    // the submenu buttons carry no data-ctx-id.
    const labels = Array.from(
      menu.querySelectorAll("[data-ctx-id]"),
    ).map((b) => b.textContent);
    expect(labels).toContain("Copy as TSV");
    expect(labels).toContain("Copy as CSV");
    expect(labels).toContain("Copy as JSON");
    expect(labels).toContain("Export as CSV");
    expect(labels).toContain("Export as JSON");
    expect(labels).toContain("Export as Markdown");
    expect(labels).toContain("Export as SQL Dump");
    menu.querySelector<HTMLElement>('[data-ctx-id="copy:tsv"]')!.click();
    await app.settle();
    expect(writes.join("")).toBe(
      ["id\tname\temail", "1\tada\tada@ex.com", "2\tbob\tbob@ex.com", "3\tcara\tcara@ex.com"].join(
        "\n",
      ),
    );

    /* 4. STAGE — the glide cell editor through real DOM events: the first
       click selects the name cell, glide's second-click activation opens
       the overlay editor, typing + Enter commits through ResultGrid's
       onCellEdited into the staging buffer. (Canvas painting itself is
       jsdom's blind spot — the harness stubs it; gridDamage/gridSorting/
       columnWidths unit-test that layer.) clientX/clientY: the harness
       measures a 640px viewport, and the name column starts after the
       row-marker + id columns (~213px), so 300 lands inside it. */
    const staging = useGridStagingStore();
    expect(staging.target).toMatchObject({
      connectionId: "e2e-conn",
      tableName: "customers",
      primaryKeys: ["id"],
    });
    await app.until(
      () => document.querySelector('[data-testid="data-grid-canvas"]'),
      "the grid canvas",
    );
    const canvas = document.querySelector(
      '[data-testid="data-grid-canvas"]',
    )! as HTMLCanvasElement;
    const mouse = (type: string) =>
      canvas.dispatchEvent(
        new MouseEvent(type, {
          clientX: 300,
          clientY: 54,
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: type === "mouseup" ? 0 : 1,
        }),
      );
    /* #2863: the edit gesture is the SLOW second click — a fast double
       click inspects now (glide's activation, and with it the overlay
       editor, is suppressed), so the clicks must land outside glide's
       500 ms double-click window. */
    for (const _click of [0, 1]) {
      if (_click === 1) await new Promise((r) => setTimeout(r, 550));
      mouse("mousedown");
      await new Promise((r) => setTimeout(r, 30));
      await app.settle();
      mouse("mouseup");
      await new Promise((r) => setTimeout(r, 30));
      await app.settle();
    }
    await app.until(
      () => document.querySelector("#portal textarea, #portal input"),
      "the glide cell editor",
    );
    const editor = document.querySelector(
      "#portal textarea, #portal input",
    )! as HTMLTextAreaElement;
    const setValue = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(editor),
      "value",
    )!.set!;
    setValue.call(editor, "ada lovelace");
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    await app.settle();
    editor.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        keyCode: 13,
        bubbles: true,
      }),
    );
    await app.until(() => staging.isDirty, "the staged edit");
    expect(staging.changeCount).toBe(1);
    expect(staging.getCellValue(0, 1)).toBe("ada lovelace");
    expect(app.byTestId("staging-pending-badge")?.textContent).toContain(
      "1 pending",
    );

    /* 5. APPLY — the toolbar's Save Changes opens the DML preview dialog
       (#2087): the generated transaction script renders in the editable
       textarea. Editing it proves the wire — the edited statement (not
       the generated one) is what ships; the backend mutates the fixture,
       the view reloads and the grid shows the committed row. */
    app.byTestId("staging-apply")!.click();
    await app.until(
      () => document.querySelector('[data-testid="dml-preview-dialog"]'),
      "the preview dialog",
    );
    expect(
      app.byTestId("dml-preview-table-badge")?.textContent,
    ).toContain("customers");
    const sqlBox = document.querySelector(
      '[data-testid="dml-preview-sql"]',
    )! as HTMLTextAreaElement;
    expect(sqlBox.value).toContain(`UPDATE "customers" SET "name" = 'ada lovelace' WHERE "id" = 1`);
    // The user's edit wins: apply the edited statement verbatim.
    const setSqlValue = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(sqlBox),
      "value",
    )!.set!;
    setSqlValue.call(
      sqlBox,
      `BEGIN;\nUPDATE "customers" SET "name" = 'ada L' WHERE "id" = 1;\nCOMMIT;\n`,
    );
    sqlBox.dispatchEvent(new Event("input", { bubbles: true }));
    await app.settle();
    app.byTestId("dml-preview-apply")!.click();
    await app.until(
      () => app.backend.callsFor("db_apply_staging").length === 1,
      "the apply",
    );
    const request = app.backend.callsFor("db_apply_staging")[0]!.args
      .request as {
      modifiedCells: { row: number; col: number; value: string }[];
      scriptStatements: string[];
    };
    expect(request.modifiedCells).toEqual([
      { row: 0, col: 1, value: "ada lovelace" },
    ]);
    expect(request.scriptStatements).toEqual([
      `UPDATE "customers" SET "name" = 'ada L' WHERE "id" = 1`,
    ]);
    expect(app.backend.tableOf("customers")!.rows[0]).toEqual([
      1,
      "ada L",
      "ada@ex.com",
    ]);
    // The reload after apply (onStagingApplied → loadTableData) must show
    // the committed value — the dirty badge is gone.
    await app.until(
      () =>
        app.backend.callsFor("db_execute_query").length >= 2 &&
        query.rows[0]?.[1] === "ada L",
      "the reloaded table",
    );
    expect(staging.isDirty).toBe(false);
    expect(app.byTestId("staging-pending-badge")).toBeNull();
  });

  it("SQL workspace — typed query runs and renders", { timeout: 20000 }, async () => {
    await connectShop(app);

    /* The SQL tab parks the workspace under the connection home. */
    await app.until(
      () => app.byTestId("home-tab-sql"),
      "the kit tab strip",
    );
    app.byTestId("home-tab-sql")!.click();
    await app.until(() => app.byTestId("sql-workspace"), "the SQL workspace");
    // A fresh tab owns the buffer (TabStrip's + is the real UI path).
    app.byTestId("tab-add")!.click();
    await app.settle();
    const workspace = useWorkspaceStore();
    const activeId = workspace.activeId;
    expect(workspace.activeTab?.kind).toBe("sql");
    workspace.setSql(activeId, "SELECT name, email FROM customers");
    await app.settle();

    const run = app.byTestId("sql-run")!;
    expect(run.textContent).toContain("Run");
    run.click();
    await app.until(
      () =>
        app
          .backend.callsFor("db_execute_query")
          .some((c) => /SELECT name, email FROM customers/.test(c.args.sql as string)),
      "the typed query",
    );
    await app.until(
      () => (document.body.querySelector(".summary")?.textContent ?? "").includes("3 rows"),
      "the result summary",
    );
    const query = useQueryResultStore();
    expect(query.columns).toEqual(["name", "email"]);
    expect(query.rows).toHaveLength(3);
    // The nav selection survived the whole flow.
    expect(useShellNavStore().selectedConnectionId).toBe("e2e-conn");
  });

  /* #2080: the toolbar Format button (the Flutter format_button parity)
     routes through the workspace store — the same action Shift+Alt+F and
     the palette's "Format SQL Query" use. */
  it("SQL workspace — the toolbar Format button formats the active tab", { timeout: 20000 }, async () => {
    await connectShop(app);
    await app.until(
      () => app.byTestId("home-tab-sql"),
      "the kit tab strip",
    );
    app.byTestId("home-tab-sql")!.click();
    await app.until(() => app.byTestId("sql-workspace"), "the SQL workspace");
    app.byTestId("tab-add")!.click();
    await app.settle();
    const workspace = useWorkspaceStore();
    const activeId = workspace.activeId;
    workspace.setSql(activeId, "select name from customers where status = 'not null'");
    await app.settle();

    const format = app.byTestId("sql-format")!;
    expect(format.textContent).toContain("Format");
    format.click();
    await app.settle();
    expect(workspace.sqlFor(activeId)).toBe(
      "SELECT name FROM customers WHERE status = 'not null'",
    );
  });

  /* #2087: the SQL workspace wires its result's staging target (the Flutter
     SqlTableTargetExtractor parity), Ctrl+S applies through the editable
     DML preview, and the grid refreshes after the apply. */
  it("SQL workspace — staging wiring, Ctrl+S and the DML preview apply", { timeout: 20000 }, async () => {
    await connectShop(app);
    await app.until(
      () => app.byTestId("home-tab-sql"),
      "the kit tab strip",
    );
    app.byTestId("home-tab-sql")!.click();
    await app.until(() => app.byTestId("sql-workspace"), "the SQL workspace");
    app.byTestId("tab-add")!.click();
    await app.settle();
    const workspace = useWorkspaceStore();
    const activeId = workspace.activeId;
    // A single-table SELECT projecting its PK — the stageable shape.
    workspace.setSql(activeId, "SELECT * FROM customers");
    await app.settle();
    app.byTestId("sql-run")!.click();

    const staging = useGridStagingStore();
    const query = useQueryResultStore();
    await app.until(() => staging.target != null, "the staging target");
    expect(staging.target).toMatchObject({
      connectionId: "e2e-conn",
      tableName: "customers",
      primaryKeys: ["id"],
    });

    /* Stage an edit through the store — the glide canvas path is the
       table test's job — then Ctrl+S: the keyboard apply path. */
    await app.until(() => !query.running, "the query to finish");
    staging.setCell(0, 1, "ada l");
    await app.settle();
    expect(staging.canApply).toBe(true);
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }),
    );
    await app.until(
      () => document.querySelector('[data-testid="dml-preview-dialog"]'),
      "the preview dialog",
    );
    const sqlBox = document.querySelector(
      '[data-testid="dml-preview-sql"]',
    )! as HTMLTextAreaElement;
    expect(sqlBox.value).toContain(
      `UPDATE "customers" SET "name" = 'ada l' WHERE "id" = 1`,
    );
    app.byTestId("dml-preview-apply")!.click();
    await app.until(
      () => app.backend.callsFor("db_apply_staging").length === 1,
      "the apply",
    );
    const request = app.backend.callsFor("db_apply_staging")[0]!.args
      .request as { scriptStatements: string[] };
    expect(request.scriptStatements).toEqual([
      `UPDATE "customers" SET "name" = 'ada l' WHERE "id" = 1`,
    ]);
    expect(app.backend.tableOf("customers")!.rows[0]).toEqual([
      1,
      "ada l",
      "ada@ex.com",
    ]);
    // The workspace re-runs its query after the apply — the grid shows
    // the committed row and the staged buffer is gone (#2087 refresh).
    await app.until(
      () =>
        app.backend.callsFor("db_execute_query").length >= 2 &&
        query.rows[0]?.[1] === "ada l",
      "the refreshed grid",
    );
    expect(staging.isDirty).toBe(false);
  });

  /* #2084: the quick filter — the bar (opened through the store; the
     window-level Ctrl+F belongs to the sidebar's connection filter)
     filters the rows client-side and the `N / M` badge tracks the
     match count (the Flutter DataGridFilterBar parity). */
  it("table view — the quick filter bar filters the grid (#2084)", { timeout: 20000 }, async () => {
    await connectShop(app);
    await openTableChip(app, "customers");
    await app.until(() => app.byTestId("result-view-pane"), "the result pane");

    // The bar is hidden until toggled (Ctrl+F / the palette's command).
    expect(app.byTestId("grid-filter-bar")).toBeNull();
    const filter = useGridFilterStore(app.pinia);
    filter.toggleBar();
    await app.until(
      () => app.byTestId("grid-filter-bar"),
      "the filter bar to open",
    );

    const input = app
      .byTestId("grid-filter-bar")!
      .querySelector("input")! as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    setValue.call(input, "name = ada");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await app.until(
      () => app.byTestId("grid-filter-count")?.textContent === "1 / 3",
      "the filtered count badge",
    );

    // Clearing the text restores every row.
    app.byTestId("grid-filter-clear")!.click();
    await app.settle();
    expect(app.byTestId("grid-filter-count")).toBeNull();
  });

  /* #2541: over TableObjectView (sidebar + grid on screen) one Ctrl+F
     fires ONCE — the sidebar's Ctrl+F owner (ConnectionsPanel's capture
     listener; the object-tree search was removed in the #2619 re-scope)
     claims the key, and the grid's listener honours defaultPrevented
     instead of also toggling the quick filter bar (#2063 review gates,
     extended to #2084's hotkey). */
  it("table view — Ctrl+F goes to the sidebar search, not double-fired (#2541)", { timeout: 20000 }, async () => {
    await connectShop(app);
    await openTableChip(app, "customers");
    await app.until(() => app.byTestId("result-view-pane"), "the result pane");

    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "f",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await app.settle();

    // The sidebar's connection filter owns the key (the tree-search box
    // was removed in the #2619 re-scope).
    expect(
      document.activeElement?.getAttribute("data-testid"),
    ).toBe("connections-filter");
    // The grid's listener must not also open the quick filter bar.
    expect(app.byTestId("grid-filter-bar")).toBeNull();
  });

  /* #2590: the palette's «Execute Query» runs the whole editor scope —
     a multi-statement script goes through the script loop (each statement
     its own driver call), the Flutter `invokeExecute` whole-script parity.
     Before this, the whole text reached a one-statement prepare. */
  it("palette Execute Query — multi-text runs as a script (#2590)", { timeout: 20000 }, async () => {
    await connectShop(app);
    await app.until(
      () => app.byTestId("home-tab-sql"),
      "the kit tab strip",
    );
    app.byTestId("home-tab-sql")!.click();
    await app.until(() => app.byTestId("sql-workspace"), "the SQL workspace");
    app.byTestId("tab-add")!.click();
    await app.settle();
    const workspace = useWorkspaceStore();
    workspace.setSql(
      workspace.activeId,
      "UPDATE customers SET email = 'x@y.z' WHERE id = 1;\nSELECT name FROM customers",
    );
    await app.settle();

    // Drive the palette the way the UI does: Ctrl+P → filter → Enter.
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "p",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await app.until(() => app.byTestId("command-palette"), "the palette");
    const input = app
      .byTestId("command-palette")!
      .querySelector<HTMLInputElement>("input")!;
    input.value = "Execute Query";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await app.settle();
    app
      .byTestId("command-palette")!
      .querySelector<HTMLElement>("[role='option']")!
      .click();
    await app.settle();

    // Two driver calls — one per statement, never the whole text.
    const calls = app.backend.callsFor("db_execute_query");
    expect(calls.some((c) => /UPDATE customers SET email/.test(c.args.sql as string))).toBe(true);
    expect(calls.some((c) => /^SELECT name FROM customers$/i.test((c.args.sql as string).trim()))).toBe(true);
    expect(
      calls.every(
        (c) =>
          !/;/.test((c.args.sql as string).trim()) ||
          /sqlite_master/i.test(c.args.sql as string),
      ),
    ).toBe(true);
    const query = useQueryResultStore();
    await app.until(
      () => query.columns.length > 0 && !query.running,
      "the script's shown result",
    );
  });
});