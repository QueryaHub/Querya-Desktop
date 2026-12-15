import { describe, expect, it, vi } from "vitest";
import {
  buildCoreCommands,
  buildExtensionCommands,
  filterCommands,
  mergeCommands,
  objectPrefixQuery,
  type CommandHandlers,
} from "./registry";
import type { PaletteCommandEntry } from "../api/extensions";

const noop = () => undefined;

const noopHandlers: CommandHandlers = {
  openPreferences: noop,
  toggleSidebar: noop,
  openTour: noop,
  openAbout: noop,
  openToS: noop,
  openSduiSample: noop,
  openGlassSpike: noop,
  openGlassShowcase: noop,
  openHelloPanel: noop,
  openPalette: noop,
  openQuickSwitcher: noop,
  launchDemo: noop,
  openSqlite: noop,
  newConnection: noop,
  checkUpdates: noop,
  goHome: noop,
  closeWorkspace: noop,
  connectSelected: noop,
  disconnectSelected: noop,
  reconnectSelected: noop,
  toggleReadOnly: noop,
  showRelations: noop,
  showData: noop,
  executeQuery: noop,
  newQueryTab: noop,
  closeQueryTab: noop,
  openSqlFile: noop,
  saveSqlFile: noop,
  saveSqlFileAs: noop,
  clearEditor: noop,
  formatSql: noop,
  copyResult: noop,
  saveResultExport: noop,
  applyStagedEdits: noop,
  toggleFilter: noop,
  openExtensions: noop,
  toggleTheme: noop,
};

describe("command registry", () => {
  const commands = buildCoreCommands(noopHandlers);

  it("includes core built-ins", () => {
    const ids = commands.map((c) => c.id);
    expect(ids).toContain("prefs");
    expect(ids).toContain("palette");
    expect(ids).toContain("goto");
    expect(ids).toContain("tour");
    // #2593: the glass spike command rides the import.meta.env.DEV gate —
    // vitest runs in dev, so it is present here and dropped from prod.
    expect(ids).toContain("glass.spike");
    // #2612 wave 2b: same DEV gate for the controls-showcase command.
    expect(ids).toContain("glass.showcase");
  });

  it("filters by title and keywords", () => {
    expect(filterCommands(commands, "prefer").map((c) => c.id)).toContain(
      "prefs",
    );
    expect(filterCommands(commands, "table").map((c) => c.id)).toContain(
      "goto",
    );
    const run = vi.fn();
    const patched = commands.map((c) =>
      c.id === "demo" ? { ...c, run } : c,
    );
    filterCommands(patched, "demo")[0]?.run();
    expect(run).toHaveBeenCalledOnce();
  });

  // #2099: the Flutter coverage set — every `queryaCoreCommands()` entry
  // reaches the palette with its category and icon.
  it("covers the Flutter command set with categories and icons", () => {
    const flutterIds = [
      "querya.workspace.close",
      "querya.connection.connect",
      "querya.connection.disconnect",
      "querya.connection.reconnect",
      "querya.connection.toggleReadOnly",
      "querya.table.showRelations",
      "querya.table.showData",
      "querya.sql.execute",
      "querya.sql.newTab",
      "querya.sql.closeTab",
      // #2080: the #2099 palette's deferred "Format SQL" — the id matches
      // the Flutter `querya.sql.format` command.
      "querya.sql.format",
      "querya.sql.clear",
      "querya.grid.copyCsv",
      "querya.grid.copyJson",
      "querya.grid.copyMarkdown",
      "querya.grid.saveExport",
      "querya.grid.applyStaged",
      // #2084: the #2099 palette's deferred "Toggle Quick Filter" — the id
      // matches the Flutter `querya.grid.toggleFilter` command.
      "querya.grid.toggleFilter",
      "querya.app.extensions",
      "querya.theme.toggle",
    ];
    const byId = new Map(commands.map((c) => [c.id, c]));
    for (const id of flutterIds) {
      const cmd = byId.get(id);
      expect(cmd, id).toBeDefined();
      expect(cmd?.category, id).toBeTruthy();
      expect(cmd?.icon, id).toBeTruthy();
    }
    // The pre-existing entries gained categories/icons too.
    expect(byId.get("prefs")?.category).toBe("Application");
    expect(byId.get("goto")?.icon).toBe("search");
  });

  it("searches the category like the Flutter haystack", () => {
    expect(
      filterCommands(commands, "data grid").map((c) => c.id),
    ).toContain("querya.grid.copyCsv");
    expect(
      filterCommands(commands, "sql").map((c) => c.id),
    ).toContain("querya.sql.execute");
  });

  it("dispatches Format SQL (#2080)", () => {
    const formatSql = vi.fn();
    const patched = buildCoreCommands({ ...noopHandlers, formatSql });
    const byId = new Map(patched.map((c) => [c.id, c]));
    byId.get("querya.sql.format")?.run();
    expect(formatSql).toHaveBeenCalledOnce();
  });

  it("dispatches Toggle Quick Filter (#2084)", () => {
    const toggleFilter = vi.fn();
    const patched = buildCoreCommands({ ...noopHandlers, toggleFilter });
    const byId = new Map(patched.map((c) => [c.id, c]));
    byId.get("querya.grid.toggleFilter")?.run();
    expect(toggleFilter).toHaveBeenCalledOnce();
  });

  it("dispatches the grid copy formats", () => {
    const copyResult = vi.fn();
    const patched = buildCoreCommands({ ...noopHandlers, copyResult });
    const byId = new Map(patched.map((c) => [c.id, c]));
    byId.get("querya.grid.copyCsv")?.run();
    byId.get("querya.grid.copyMarkdown")?.run();
    expect(copyResult.mock.calls.map(([f]) => f)).toEqual([
      "csv",
      "markdown",
    ]);
  });
});

describe("objectPrefixQuery (#2099)", () => {
  it("splits the #/@ prefix and leaves the rest verbatim", () => {
    expect(objectPrefixQuery("#users")).toBe("users");
    expect(objectPrefixQuery("@schema.users")).toBe("schema.users");
    expect(objectPrefixQuery("#")).toBe("");
    expect(objectPrefixQuery("# users")).toBe(" users");
  });

  it("returns null without a prefix", () => {
    expect(objectPrefixQuery("users")).toBeNull();
    expect(objectPrefixQuery("")).toBeNull();
    expect(objectPrefixQuery(" #users")).toBeNull();
  });
});

/// #2379: the extension sync surface — build + merge rules.
describe("extension palette sync (#2379)", () => {
  const entryA: PaletteCommandEntry = {
    extensionId: "q.a",
    extensionName: "Alpha",
    commandId: "ext.a.run",
    title: "Run A",
    category: "Alpha Tools",
    aliases: ["ra"],
  };
  const entryB: PaletteCommandEntry = {
    extensionId: "q.b",
    extensionName: "Beta",
    commandId: "ext.b.run",
    title: "Run B",
    category: "Beta",
    aliases: [],
  };
  // Same command id as the CORE palette entry — the collision fixture.
  const coreCollision: PaletteCommandEntry = {
    ...entryA,
    commandId: "ext.helloPanel.open",
    title: "Manifest hello",
  };

  it("builds commands with the sync fallbacks as subtitle/keywords", () => {
    const run = vi.fn();
    const built = buildExtensionCommands([entryA], run);
    expect(built).toHaveLength(1);
    expect(built[0].id).toBe("ext.a.run");
    expect(built[0].title).toBe("Run A");
    expect(built[0].subtitle).toBe("Alpha Tools");
    expect(built[0].keywords).toEqual(["ra"]);
    built[0].run();
    expect(run).toHaveBeenCalledWith(entryA);
  });

  it("a core id is never clobbered; extensions append after core", () => {
    const merged = mergeCommands(
      [
        { id: "prefs", title: "Prefs", run: () => undefined },
        { id: "ext.helloPanel.open", title: "Core hello", run: () => undefined },
      ],
      buildExtensionCommands([entryA, entryB, coreCollision], () => undefined),
    );
    const ids = merged.map((c) => c.id);
    expect(ids[0]).toBe("prefs");
    // The core-owned helloPanel id stays core — the manifest contribution
    // with the same id does not replace it.
    expect(ids).toContain("prefs");
    expect(merged.find((c) => c.id === "ext.helloPanel.open")?.title).toBe(
      "Core hello",
    );
    expect(ids).toContain("ext.a.run");
    expect(ids).toContain("ext.b.run");
    // Extensions land AFTER core, in entry order.
    expect(ids.indexOf("ext.a.run")).toBeGreaterThan(ids.indexOf("prefs"));
  });

  it("extension-vs-extension collisions are last-wins", () => {
    const first: PaletteCommandEntry = {
      ...entryA,
      commandId: "ext.dup",
      title: "First",
    };
    const second: PaletteCommandEntry = {
      ...entryB,
      commandId: "ext.dup",
      title: "Second",
    };
    const merged = mergeCommands(
      [],
      buildExtensionCommands([first, second], () => undefined),
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].title).toBe("Second");
  });
});
