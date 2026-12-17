import type { QueryaIconName } from "../ui/icons";
import type { PaletteCommandEntry } from "../api/extensions";
import type { ResultExportFormat } from "./exportFormat";

export type AppCommand = {
  id: string;
  title: string;
  subtitle?: string;
  /** Search category (Flutter `QueryaCommand.category`) — feeds the filter
   * haystack, never rendered (the Flutter palette rows carry no header). */
  category?: string;
  /** Row glyph (Flutter `QueryaCommand.icon`). */
  icon?: QueryaIconName;
  keywords?: string[];
  run: () => void;
};

export type CommandHandlers = {
  openPreferences: () => void;
  toggleSidebar: () => void;
  openTour: () => void;
  openAbout: () => void;
  /** #2629: the terms-of-service dialog (dev shows its blank placeholder). */
  openToS: () => void;
  openSduiSample: () => void;
  openGlassSpike: () => void;
  openGlassShowcase: () => void;
  openHelloPanel: () => void;
  openPalette: () => void;
  openQuickSwitcher: () => void;
  launchDemo: () => void;
  openSqlite: () => void;
  newConnection: () => void;
  checkUpdates: () => void;
  goHome: () => void;
  // #2099: the Flutter-coverage commands — App.vue wires each to the
  // store action the matching mounted surface already uses.
  closeWorkspace: () => void;
  connectSelected: () => void;
  disconnectSelected: () => void;
  reconnectSelected: () => void;
  toggleReadOnly: () => void;
  showRelations: () => void;
  showData: () => void;
  executeQuery: () => void;
  newQueryTab: () => void;
  closeQueryTab: () => void;
  // #2079: the file-menu path for .sql.
  openSqlFile: () => void;
  saveSqlFile: () => void;
  saveSqlFileAs: () => void;
  clearEditor: () => void;
  formatSql: () => void;
  copyResult: (format: ResultExportFormat) => void;
  saveResultExport: () => void;
  applyStagedEdits: () => void;
  toggleFilter: () => void;
  openExtensions: () => void;
  toggleTheme: () => void;
};

export function buildCoreCommands(h: CommandHandlers): AppCommand[] {
  return [
    {
      id: "prefs",
      title: "Open Preferences",
      subtitle: "Ctrl/Cmd+,",
      category: "Application",
      icon: "settings",
      keywords: ["settings", "preferences"],
      run: h.openPreferences,
    },
    {
      id: "palette",
      title: "Command Palette",
      subtitle: "Ctrl/Cmd+P",
      category: "Application",
      icon: "keyboard",
      keywords: ["commands"],
      run: h.openPalette,
    },
    {
      id: "goto",
      title: "Go to Object…",
      subtitle: "Ctrl/Cmd+K",
      category: "Workspace",
      icon: "search",
      keywords: ["quick", "switcher", "table"],
      run: h.openQuickSwitcher,
    },
    {
      id: "sidebar",
      title: "Toggle Sidebar",
      subtitle: "Ctrl/Cmd+B",
      category: "Workspace",
      icon: "sidebar",
      keywords: ["panel", "servers"],
      run: h.toggleSidebar,
    },
    {
      id: "home",
      title: "Go Home",
      category: "Workspace",
      icon: "house",
      keywords: ["overview", "connection"],
      run: h.goHome,
    },
    {
      id: "demo",
      title: "Launch Demo Playground",
      category: "Connection",
      icon: "science",
      keywords: ["demo", "sample"],
      run: h.launchDemo,
    },
    {
      id: "sqlite",
      title: "Open SQLite File…",
      category: "Connection",
      icon: "database",
      keywords: ["file", "database"],
      run: h.openSqlite,
    },
    {
      id: "new-conn",
      title: "New Connection",
      subtitle: "Ctrl/Cmd+N",
      category: "Connection",
      icon: "add",
      keywords: ["connect"],
      run: h.newConnection,
    },
    {
      id: "tour",
      title: "Welcome Tour",
      category: "Application",
      icon: "sparkles",
      keywords: ["onboarding", "help"],
      run: h.openTour,
    },
    {
      id: "tos",
      title: "Terms of Service",
      category: "Application",
      icon: "taskAlt",
      keywords: ["terms", "tos", "legal"],
      run: h.openToS,
    },
    {
      id: "about",
      title: "About Querya",
      category: "Application",
      icon: "info",
      keywords: ["version"],
      run: h.openAbout,
    },
    {
      id: "sdui-sample",
      title: "Preview SDUI Sample Panel",
      category: "Application",
      icon: "layout",
      keywords: ["extension", "sdui", "hello", "panel"],
      run: h.openSduiSample,
    },
    // #2593: the glass spike's demo surface — dev-only; the production
    // build (import.meta.env.DEV = false) drops the command and its lazy
    // chunk with it.
    ...(import.meta.env.DEV
      ? ([
          {
            id: "glass.spike",
            title: "Open Glass Spike",
            subtitle: "@bitoflab/liquid-glass-vue demo",
            category: "Application",
            icon: "sparkles",
            keywords: ["glass", "liquid", "bitoflab", "spike"],
            run: h.openGlassSpike,
          },
          {
            id: "glass.showcase",
            title: "Open Glass Controls",
            subtitle: "#2612 wave 2b — 13 kit controls on glass",
            category: "Application",
            icon: "sparkles",
            keywords: ["glass", "controls", "kit", "showcase", "wave"],
            run: h.openGlassShowcase,
          },
        ] as AppCommand[])
      : []),
    {
      // The id mirrors the hello-panel manifest's contribution
      // (extensions/hello-panel/manifest.json) — #2304 keeps the palette
      // command and the manifest contract in step.
      id: "ext.helloPanel.open",
      title: "Open Hello Panel Extension",
      category: "Application",
      icon: "extension",
      keywords: ["extension", "sdui", "hello", "panel", "rpc"],
      run: h.openHelloPanel,
    },
    {
      id: "updates",
      title: "Check for Updates…",
      category: "Application",
      icon: "systemUpdateAlt",
      keywords: ["updater"],
      run: h.checkUpdates,
    },

    // -- #2099: the Flutter coverage set (`queryaCoreCommands()` parity) --

    // Workspace
    {
      id: "querya.workspace.close",
      title: "Close Active Workspace",
      category: "Workspace",
      icon: "closeFullscreen",
      keywords: ["unselect", "stats", "back"],
      run: h.closeWorkspace,
    },

    // Connection
    {
      id: "querya.connection.connect",
      title: "Connect",
      category: "Connection",
      icon: "link",
      keywords: ["open", "expand"],
      run: h.connectSelected,
    },
    {
      id: "querya.connection.disconnect",
      title: "Disconnect",
      category: "Connection",
      icon: "linkOff",
      keywords: ["close connection"],
      run: h.disconnectSelected,
    },
    {
      id: "querya.connection.reconnect",
      title: "Reconnect",
      category: "Connection",
      icon: "refresh",
      keywords: ["invalidate", "reload connection"],
      run: h.reconnectSelected,
    },
    {
      id: "querya.connection.toggleReadOnly",
      title: "Toggle Read-Only Mode",
      category: "Connection",
      icon: "lock",
      keywords: ["readonly", "write", "ro"],
      run: h.toggleReadOnly,
    },

    // Table
    {
      id: "querya.table.showRelations",
      title: "Table: Show relations",
      category: "Table",
      icon: "schemas",
      keywords: ["erd", "diagram", "foreign keys", "references"],
      run: h.showRelations,
    },
    {
      id: "querya.table.showData",
      title: "Table: Show data",
      category: "Table",
      icon: "index",
      keywords: ["grid", "rows"],
      run: h.showData,
    },

    // SQL
    {
      id: "querya.sql.execute",
      title: "Execute Query",
      // #2590: the whole-script command — the Flutter `querya.sql.execute`
      // carries no shortcutLabel at all (`invokeExecute` has none; the
      // Ctrl+Enter shortcutLabel there belongs to the editor's statement
      // binding). The subtitle would have claimed the editor key.
      subtitle: "",
      category: "SQL",
      icon: "playArrow",
      keywords: ["run", "query"],
      run: h.executeQuery,
    },
    {
      id: "querya.sql.newTab",
      title: "New Query Tab",
      subtitle: "Ctrl/Cmd+T",
      category: "SQL",
      icon: "addBox",
      keywords: ["tab"],
      run: h.newQueryTab,
    },
    {
      id: "querya.sql.closeTab",
      title: "Close Current Tab",
      subtitle: "Ctrl/Cmd+W",
      category: "SQL",
      icon: "close",
      keywords: ["close tab"],
      run: h.closeQueryTab,
    },
    {
      // #2080: the Flutter `querya.sql.format` command — the #2099
      // palette's deferred "Format SQL" now has its backing feature.
      id: "querya.sql.format",
      title: "Format SQL Query",
      subtitle: "Shift+Alt+F",
      category: "SQL",
      icon: "sparkles",
      keywords: ["pretty", "indent"],
      run: h.formatSql,
    },
    {
      id: "querya.sql.clear",
      title: "Clear Editor",
      category: "SQL",
      icon: "backspace",
      keywords: ["empty", "reset editor"],
      run: h.clearEditor,
    },

    // #2079: Open/Save .sql — the file-menu path the Tauri app lacked.
    {
      id: "querya.sql.openFile",
      title: "Open SQL File…",
      subtitle: "Ctrl/Cmd+O",
      category: "SQL",
      icon: "folderOpen",
      keywords: ["file", "load", "sql"],
      run: h.openSqlFile,
    },
    {
      id: "querya.sql.saveFile",
      title: "Save SQL File",
      category: "SQL",
      icon: "save",
      keywords: ["file", "write", "sql"],
      run: h.saveSqlFile,
    },
    {
      id: "querya.sql.saveFileAs",
      title: "Save SQL File As…",
      category: "SQL",
      icon: "save",
      keywords: ["file", "write", "sql", "save as"],
      run: h.saveSqlFileAs,
    },

    // Data Grid
    {
      id: "querya.grid.copyCsv",
      title: "Copy as CSV",
      category: "Data Grid",
      icon: "tableChartOutlined",
      keywords: ["clipboard csv"],
      run: () => h.copyResult("csv"),
    },
    {
      id: "querya.grid.copyJson",
      title: "Copy as JSON",
      category: "Data Grid",
      icon: "binary",
      keywords: ["clipboard json"],
      run: () => h.copyResult("json"),
    },
    {
      id: "querya.grid.copyMarkdown",
      title: "Copy as Markdown",
      category: "Data Grid",
      icon: "code",
      keywords: ["clipboard md", "md table"],
      run: () => h.copyResult("markdown"),
    },
    {
      id: "querya.grid.saveExport",
      title: "Save Export File",
      category: "Data Grid",
      icon: "download",
      keywords: ["export file", "save csv"],
      run: h.saveResultExport,
    },
    {
      id: "querya.grid.applyStaged",
      title: "Apply Staged Edits",
      subtitle: "Ctrl/Cmd+S",
      category: "Data Grid",
      icon: "save",
      keywords: ["commit", "save changes", "dml"],
      run: h.applyStagedEdits,
    },
    {
      // #2084: the Flutter `querya.grid.toggleFilter` command — the #2099
      // palette's deferred "Toggle Quick Filter" now has its backing feature.
      id: "querya.grid.toggleFilter",
      title: "Toggle Quick Filter",
      subtitle: "Ctrl/Cmd+F",
      category: "Data Grid",
      icon: "filterAlt",
      keywords: ["search rows", "filter"],
      run: h.toggleFilter,
    },

    // Application
    {
      id: "querya.app.extensions",
      title: "Open Extension Manager",
      category: "Application",
      icon: "extension",
      keywords: ["plugins", "marketplace"],
      run: h.openExtensions,
    },
    {
      id: "querya.theme.toggle",
      title: "Toggle Dark/Light Theme",
      category: "Application",
      icon: "contrast",
      keywords: ["dark", "light", "appearance", "mode"],
      run: h.toggleTheme,
    },
  ];
}

/* #2709 — the per-command search hay (join + toLowerCase over the title/
   category/subtitle/keywords) is stamped on the command IDENTITY: the
   palette re-runs filterCommands per keystroke, and the command objects
   are stable across those (rebuilt only when a handler dep changes). */
const hayCache = new WeakMap<AppCommand, string>();

function commandHay(c: AppCommand): string {
  let hay = hayCache.get(c);
  if (hay === undefined) {
    hay = [c.title, c.category ?? "", c.subtitle ?? "", ...(c.keywords ?? [])]
      .join(" ")
      .toLowerCase();
    hayCache.set(c, hay);
  }
  return hay;
}

export function filterCommands(
  commands: AppCommand[],
  query: string,
): AppCommand[] {
  const q = query.trim().toLowerCase();
  if (!q) return commands;
  return commands.filter((c) => commandHay(c).includes(q));
}

/**
 * The `#`/`@` prefix hands the palette query to the QuickSwitcher
 * (Flutter `_objectPrefix`, #2099): returns the text after the prefix,
 * or null when the query carries no prefix. The prefix itself is never
 * trimmed — the hint label trims for display only.
 */
export function objectPrefixQuery(query: string): string | null {
  return query.startsWith("#") || query.startsWith("@")
    ? query.slice(1)
    : null;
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