import { describe, expect, it, vi } from "vitest";
import {
  buildCoreCommands,
  buildExtensionCommands,
  filterCommands,
  mergeCommands,
} from "./registry";
import type { PaletteCommandEntry } from "../api/extensions";

const noop = () => undefined;

describe("command registry", () => {
  const commands = buildCoreCommands({
    openPreferences: noop,
    toggleSidebar: noop,
    openTour: noop,
    openAbout: noop,
    openSduiSample: noop,
    openHelloPanel: noop,
    openPalette: noop,
    openQuickSwitcher: noop,
    launchDemo: noop,
    openSqlite: noop,
    newConnection: noop,
    checkUpdates: noop,
    goHome: noop,
  });

  it("includes core built-ins", () => {
    const ids = commands.map((c) => c.id);
    expect(ids).toContain("prefs");
    expect(ids).toContain("palette");
    expect(ids).toContain("goto");
    expect(ids).toContain("tour");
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
