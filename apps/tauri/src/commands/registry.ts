import type { PaletteCommandEntry } from "../api/extensions";

export type AppCommand = {
  id: string;
  title: string;
  subtitle?: string;
  keywords?: string[];
  run: () => void;
};

export type CommandHandlers = {
  openPreferences: () => void;
  toggleSidebar: () => void;
  openTour: () => void;
  openAbout: () => void;
  openSduiSample: () => void;
  openHelloPanel: () => void;
  openPalette: () => void;
  openQuickSwitcher: () => void;
  launchDemo: () => void;
  openSqlite: () => void;
  newConnection: () => void;
  checkUpdates: () => void;
  goHome: () => void;
};

export function buildCoreCommands(h: CommandHandlers): AppCommand[] {
  return [
    {
      id: "prefs",
      title: "Open Preferences",
      subtitle: "Ctrl/Cmd+,",
      keywords: ["settings", "preferences"],
      run: h.openPreferences,
    },
    {
      id: "palette",
      title: "Command Palette",
      subtitle: "Ctrl/Cmd+P",
      keywords: ["commands"],
      run: h.openPalette,
    },
    {
      id: "goto",
      title: "Go to Object…",
      subtitle: "Ctrl/Cmd+K",
      keywords: ["quick", "switcher", "table"],
      run: h.openQuickSwitcher,
    },
    {
      id: "sidebar",
      title: "Toggle Sidebar",
      subtitle: "Ctrl/Cmd+B",
      keywords: ["panel", "servers"],
      run: h.toggleSidebar,
    },
    {
      id: "home",
      title: "Go Home",
      keywords: ["overview", "connection"],
      run: h.goHome,
    },
    {
      id: "demo",
      title: "Launch Demo Playground",
      keywords: ["demo", "sample"],
      run: h.launchDemo,
    },
    {
      id: "sqlite",
      title: "Open SQLite File…",
      keywords: ["file", "database"],
      run: h.openSqlite,
    },
    {
      id: "new-conn",
      title: "New Connection",
      subtitle: "Ctrl/Cmd+N",
      keywords: ["connect"],
      run: h.newConnection,
    },
    {
      id: "tour",
      title: "Welcome Tour",
      keywords: ["onboarding", "help"],
      run: h.openTour,
    },
    {
      id: "about",
      title: "About Querya",
      keywords: ["version"],
      run: h.openAbout,
    },
    {
      id: "sdui-sample",
      title: "Preview SDUI Sample Panel",
      keywords: ["extension", "sdui", "hello", "panel"],
      run: h.openSduiSample,
    },
    {
      // The id mirrors the hello-panel manifest's contribution
      // (extensions/hello-panel/manifest.json) — #2304 keeps the palette
      // command and the manifest contract in step.
      id: "ext.helloPanel.open",
      title: "Open Hello Panel Extension",
      keywords: ["extension", "sdui", "hello", "panel", "rpc"],
      run: h.openHelloPanel,
    },
    {
      id: "updates",
      title: "Check for Updates…",
      keywords: ["updater"],
      run: h.checkUpdates,
    },
  ];
}

export function filterCommands(
  commands: AppCommand[],
  query: string,
): AppCommand[] {
  const q = query.trim().toLowerCase();
  if (!q) return commands;
  return commands.filter((c) => {
    const hay = [c.title, c.subtitle ?? "", ...(c.keywords ?? [])]
      .join(" ")
      .toLowerCase();
    return hay.includes(q);
  });
}

/// One palette contribution's run contract (#2379): the palette calls it
/// with the entry; the app owns target resolution (the flutter
/// `ExtensionCommandSync._invoke` parity lives in App.vue).
export type ExtensionCommandRun = (entry: PaletteCommandEntry) => void;

/// Build the extension-sourced palette commands from the sync surface
/// (#2379): id = the contribution id, subtitle = the category (the sync
/// already fell back to the extension name), keywords = the aliases.
export function buildExtensionCommands(
  entries: PaletteCommandEntry[],
  onRun: ExtensionCommandRun,
): AppCommand[] {
  return entries.map((entry) => ({
    id: entry.commandId,
    title: entry.title,
    subtitle: entry.category,
    keywords: entry.aliases,
    run: () => onRun(entry),
  }));
}

/// Merge core and extension commands — the flutter
/// `QueryaCommandRegistry.register` collision rule (#2379): a CORE id is
/// never clobbered by an extension; extension-vs-extension collisions
/// are LAST-WINS in entry order (the scan's order: install → catalog,
/// install shadowing catalog). Core commands keep their position.
export function mergeCommands(
  core: AppCommand[],
  extension: AppCommand[],
): AppCommand[] {
  const coreIds = new Set(core.map((c) => c.id));
  const byId = new Map<string, AppCommand>();
  for (const command of extension) {
    // Last write wins — a later extension shadows an earlier one.
    byId.set(command.id, command);
  }
  const extensionCommands = [...byId.values()].filter(
    (c) => !coreIds.has(c.id),
  );
  return [...core, ...extensionCommands];
}
