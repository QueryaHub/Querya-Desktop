<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { open as pickSqliteFile } from "@tauri-apps/plugin-dialog";
import { storeToRefs } from "pinia";
import { useShellStore } from "./stores/shell";
import { useShellStatusStore } from "./stores/shellStatus";
import { toProfile, useConnectionsStore } from "./stores/connections";
import type { LiveConnection } from "./stores/connections";
import { profilesUpsert } from "./api/connection";
import { copyDiagnostics, openLogsFolder } from "./api/logs";
import { profilesStartupError } from "./api/recovery";
import { useShellNavStore } from "./stores/shellNav";
import { useConfirmStore } from "./stores/confirm";
import { useDmlPreviewStore } from "./stores/dmlPreview";
import { usePreferencesStore } from "./stores/preferences";
import { useThemeStore } from "./stores/theme";
import { useUpdatesStore } from "./stores/updates";
import { useFoldersStore } from "./stores/folders";
import { useWorkspaceStore } from "./stores/workspace";
import { useQueryResultStore } from "./stores/queryResult";
import { useGridStagingStore } from "./stores/gridStaging";
import type { ResultExportFormat } from "./commands/exportFormat";
import { useGridExport } from "./ui/gridExport";
import { useSqlFileActions } from "./commands/sqlFile";
import { splitStatements } from "./ui/sqlStatementSplitter";
import { useGridFilterStore } from "./stores/gridFilter";
import {
  applyTheme,
  readStoredTheme,
  themeFadeDuration,
  withThemeFade,
} from "./theme/queryaTheme";
import { provideQueryaMotion } from "./motion";
import { bindGlassMotionBridge, glassLensSupported } from "./ui/glass/glassBridge";
import { anyTrapOpen } from "./ui/useFocusTrap";
import {
  HELLO_PANEL_ID,
  extPaletteCommands,
  extCommandTargets,
  extCommandExecute,
  type PaletteCommandEntry,
} from "./api/extensions";
import {
  buildCoreCommands,
  buildExtensionCommands,
  mergeCommands,
  type AppCommand,
} from "./commands/registry";
import TitleBar from "./ui/TitleBar.vue";
import ConnectionsPanel from "./ui/ConnectionsPanel.vue";
import StatusBar from "./ui/StatusBar.vue";
import WorkspaceEmptyHero from "./ui/WorkspaceEmptyHero.vue";
import QueryaDivider from "./ui/QueryaDivider.vue";
import ConnectionHome from "./ui/ConnectionHome.vue";
import ConnectionErrorStack from "./ui/ConnectionErrorStack.vue";
// #2290 H3/B4: the ten dialogs render on action, not on boot — async
// them out of the entry chunk (the defineAsyncComponent pattern already
// used by TableObjectView/ConnectionHome). Type-only imports stay: they
// pull no runtime code.
const PreferencesDialog = defineAsyncComponent(
  () => import("./ui/PreferencesDialog.vue"),
);
// #2390: the Theme Studio dialog — App mounts it (dialog-over-dialog
// z-index), the preferences Theme Studio card opens it.
const ThemeStudioDialog = defineAsyncComponent(
  () => import("./ui/ThemeStudioDialog.vue"),
);
const CommandPalette = defineAsyncComponent(() => import("./ui/CommandPalette.vue"));
// #2379: the ambiguous-target picker (#892 parity) — renders on demand.
const ConnectionPickerDialog = defineAsyncComponent(
  () => import("./ui/ConnectionPickerDialog.vue"),
);
const QuickSwitcher = defineAsyncComponent(
  () => import("./ui/QuickSwitcher.vue"),
);
const WelcomeTourDialog = defineAsyncComponent(
  () => import("./ui/WelcomeTourDialog.vue"),
);
const AboutDialog = defineAsyncComponent(() => import("./ui/AboutDialog.vue"));
// #2629: the terms-of-service surface — official builds render the ToS here;
// the dev build keeps its blank placeholder.
const ToSDialog = defineAsyncComponent(() => import("./ui/ToSDialog.vue"));
const SduiSampleDialog = defineAsyncComponent(
  () => import("./ui/sdui/SduiSampleDialog.vue"),
);
// #2593: the glass spike's demo surface — the DEV gate on BOTH the palette
// command and this import keeps the bitoflab chunk out of the production
// build entirely (the `false` branch tree-shakes before rollup sees it).
const GlassSpikeDialog = import.meta.env.DEV
  ? defineAsyncComponent(() => import("./ui/glass/GlassSpikeDialog.vue"))
  : null;
// #2612 wave 2b: the controls-showcase — same DEV gate; it is the first
// consumer of the vue entry, so its async chunk carries the 257 kB sheet.
const GlassControlsShowcase = import.meta.env.DEV
  ? defineAsyncComponent(() => import("./ui/glass/GlassControlsShowcase.vue"))
  : null;
const ExtensionPanelDialog = defineAsyncComponent(
  () => import("./ui/sdui/ExtensionPanelDialog.vue"),
);
const NewFolderDialog = defineAsyncComponent(
  () => import("./ui/NewFolderDialog.vue"),
);
const ReauthPasswordDialog = defineAsyncComponent(
  () => import("./ui/ReauthPasswordDialog.vue"),
);
const NewConnectionDialog = defineAsyncComponent(
  () => import("./ui/NewConnectionDialog.vue"),
);
// #2101: the New-connection-from-URL dialog — same on-demand pattern.
const NewConnectionUrlDialog = defineAsyncComponent(
  () => import("./ui/NewConnectionUrlDialog.vue"),
);
// #2104: the shared confirm dialog (destructive-run + dirty-close guards).
const ConfirmDialog = defineAsyncComponent(
  () => import("./ui/ConfirmDialog.vue"),
);
// #2107: the startup recovery screen — only a corrupt/locked querya.db
// mounts it, so it stays out of the boot chunk like the other dialogs.
const StartupRecovery = defineAsyncComponent(
  () => import("./ui/StartupRecovery.vue"),
);
// #2087: the DML preview dialog — staged grid edits are reviewed (and
// editable) before they apply.
const DmlPreviewDialog = defineAsyncComponent(
  () => import("./ui/DmlPreviewDialog.vue"),
);
import type {
  ExtensionDriverConnectPayload,
  MongoConnectPayload,
  MysqlConnectPayload,
  PostgresConnectPayload,
  RedisConnectPayload,
  SqliteConnectPayload,
} from "./ui/NewConnectionDialog.vue";
import type { ParsedConnection } from "./api/connectionUrl";
import type { ConnectionEnvironment } from "./api/environment";

const shell = useShellStore();
const status = useShellStatusStore();
const connections = useConnectionsStore();
const folders = useFoldersStore();
const nav = useShellNavStore();
const confirmStore = useConfirmStore();
const dmlPreview = useDmlPreviewStore();
const preferences = usePreferencesStore(); // hydrate prefs + --q-ui-scale on boot
const themeStore = useThemeStore(); // #2439: the applied theme selection hydrates at setup
const updates = useUpdatesStore();
// #2099: the palette commands drive the same stores the mounted surfaces use.
const workspace = useWorkspaceStore();
const queryResult = useQueryResultStore();
const gridStaging = useGridStagingStore();
const gridFilter = useGridFilterStore();
const { surface } = storeToRefs(nav);

const prefsOpen = ref(false);
const paletteOpen = ref(false);
/** #2390: the Theme Studio dialog mount. */
const themeStudioOpen = ref(false);
/** #2099: the rail section "Open Extension Manager" lands on. */
const prefsInitialCategory = ref<string | undefined>(undefined);

// #2379: the palette contributions of the discovered extensions — the
// sync surface. Reloaded on boot AND every palette open (the scan is
// cheap; the palette is always fresh).
const extensionCommands = ref<PaletteCommandEntry[]>([]);
async function loadExtensionCommands() {
  try {
    extensionCommands.value = await extPaletteCommands();
  } catch {
    // A broken scan must not block the palette — core commands stay.
  }
}

// #2379: command-result feedback — the flutter toast equivalent
// (showAppToast): errors and the none-target hint show, success is silent.
type AppToast = { id: number; text: string; variant: "info" | "error" };
const toasts = ref<AppToast[]>([]);
let toastSeq = 0;
function showToast(text: string, variant: "info" | "error" = "error") {
  const id = ++toastSeq;
  toasts.value.push({ id, text, variant });
  window.setTimeout(() => {
    toasts.value = toasts.value.filter((toast) => toast.id !== id);
  }, 4000);
}

// #2379: the ambiguous-target picker state (#892 parity).
const pickerOpen = ref(false);
const pickerTarget = ref<{
  entry: PaletteCommandEntry;
  candidates: { connectionId: string; name: string }[];
} | null>(null);

function connectionName(connectionId: string): string {
  return connections.byId.get(connectionId)?.name ?? connectionId;
}

/// The flutter `_messageFor` parity: the failure class is named, the
/// driver's message never swallowed.
function commandErrorText(entry: PaletteCommandEntry, err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes("timed out")) return `“${entry.title}” timed out.`;
  if (message.includes("died") || message.includes("crashed")) {
    return `The extension plugin crashed while running “${entry.title}”.`;
  }
  return `“${entry.title}” failed: ${message}`;
}

async function runExtensionCommand(
  connectionId: string,
  entry: PaletteCommandEntry,
) {
  try {
    await extCommandExecute(connectionId, entry.extensionId, entry.commandId);
    // Success is silent (flutter parity) — the result rides the grid.
  } catch (err) {
    showToast(commandErrorText(entry, err));
  }
}

async function onRunExtensionCommand(entry: PaletteCommandEntry) {
  try {
    const targets = await extCommandTargets(entry.extensionId);
    if (targets.length === 0) {
      showToast(
        `Connect a ${entry.extensionName} session to run “${entry.title}”.`,
        "info",
      );
      return;
    }
    // Flutter's preferred-connection rule (resolveExtensionCommandTarget):
    // when the SELECTED connection is live for the extension, execute on
    // it directly — the picker is the fallback, not the default (#892).
    const preferred = nav.selectedConnectionId;
    if (preferred) {
      const selected = targets.find((t) => t.connectionId === preferred);
      if (selected) {
        await runExtensionCommand(selected.connectionId, entry);
        return;
      }
    }
    if (targets.length === 1) {
      await runExtensionCommand(targets[0].connectionId, entry);
      return;
    }
    // Ambiguous (#892): the picker over the live sessions.
    pickerTarget.value = {
      entry,
      candidates: targets.map((target) => ({
        connectionId: target.connectionId,
        name: connectionName(target.connectionId),
      })),
    };
    pickerOpen.value = true;
  } catch {
    showToast(`Could not run “${entry.title}”.`);
  }
}

function onPickConnection(connectionId: string) {
  const target = pickerTarget.value;
  pickerOpen.value = false;
  if (!target) return;
  void runExtensionCommand(connectionId, target.entry);
}
const switcherOpen = ref(false);
/** #2099: the palette's `#`/`@` hand-off pre-fills the switcher query. */
const switcherInitialQuery = ref("");
const tourOpen = ref(false);
const aboutOpen = ref(false);
const tosOpen = ref(false);
const sduiSampleOpen = ref(false);
const glassSpikeOpen = ref(false);
const glassShowcaseOpen = ref(false);
// #2374: one generic extension-panel dialog — the id it mounts is state;
// null = closed. The hello sample and any sduiPanels extension share it.
const extensionPanelId = ref<string | null>(null);

function openExtensionPanel(id: string) {
  extensionPanelId.value = id;
}
const newFolderOpen = ref(false);
const newConnectionOpen = ref(false);
const newConnectionUrlOpen = ref(false);

const motion = provideQueryaMotion();
// #2612 wave 1: the app-level glass bridge — the package's frost sink
// follows the motion level (Reduced/Off → frost 0, glass.css lesson).
bindGlassMotionBridge(motion.level);

// #2667: the lens's WebGL2 context + shader programs compile lazily on
// the first draw — the one-time cost (~50 ms of the 63.5 ms worst connect
// frame, measured by probe/diagnose-2667.mjs) used to ride the first
// glass surface's mount frame. Warm it in boot idle so the first surface
// pays its draw only (same idle idiom as the objectTree relations sweep).
const idle: (cb: () => void) => void =
  typeof requestIdleCallback === "function"
    ? (cb) => requestIdleCallback(cb)
    : (cb) => setTimeout(cb, 0);
idle(() => void glassLensSupported());

const showEmpty = computed(() => surface.value === "empty");
const showHome = computed(() => surface.value === "connectionHome");
const showTable = computed(() => surface.value === "tableObject");
const showPgObject = computed(() => surface.value === "pgObject");

async function onOpenSqlite() {
  try {
    const selected = await pickSqliteFile({
      multiple: false,
      directory: false,
      title: "Open SQLite database",
      filters: [
        { name: "SQLite", extensions: ["db", "sqlite", "sqlite3"] },
        { name: "All files", extensions: ["*"] },
      ],
    });
    if (!selected || Array.isArray(selected)) return;
    await connections.connectSqlite(selected);
  } catch (err) {
    if (String(err).includes("cancel")) return;
  }
}

/* C18: a folder menu's new-connection opens the dialog scoped to that
   folder; root menus open it unscoped. */
const newConnectionFolderId = ref<string | null>(null);

/* #2103: the row the dialog edits — null = create mode. The context-menu
   Edit opens the SAME dialog prefilled (Flutter promptEditConnection). */
const editConnectionTarget = ref<LiveConnection | null>(null);

function onNewConnection(folderId?: string) {
  editConnectionTarget.value = null;
  newConnectionFolderId.value = folderId ?? null;
  newConnectionOpen.value = true;
}

function onEditConnection(connectionId: string) {
  const conn = connections.byId.get(connectionId) ?? null;
  if (!conn) return;
  editConnectionTarget.value = conn;
  newConnectionOpen.value = true;
}

/** #2103: the folder a dialog write lands in — an EDIT carries its row's
   own folder (null = root); a create follows the folder-scoped menu (C18).
   `undefined` (create payloads) falls back, an explicit null (edit of a
   root connection) does not. */
function dialogFolderId(payload: { folderId?: string | null }): string | null {
  return payload.folderId === undefined
    ? newConnectionFolderId.value
    : payload.folderId;
}

/* #2101: the from-URL dialog honours the same C18 folder scope. */
function onNewConnectionFromUrl(folderId?: string) {
  newConnectionFolderId.value = folderId ?? null;
  newConnectionUrlOpen.value = true;
}

/** #2105: the Connection menu's environment tag — it lands on the
 * SELECTED connection (the menu's write path); the store persists it and
 * the badge/tint surfaces read it back. */
function onSetEnvironment(environment: ConnectionEnvironment | null) {
  const id = nav.selectedConnectionId;
  if (!id) return;
  void connections.setEnvironment(id, environment);
}

/** #2105: the Connection menu's Disconnect — the selected row's session. */
function onDisconnectActive() {
  const id = nav.selectedConnectionId;
  if (id) void connections.disconnect(id);
}

async function onConnectSqliteFromDialog(payload: SqliteConnectPayload) {
  try {
    await connections.connectSqlite(payload.path, {
      name: payload.name,
      readOnly: payload.readOnly,
      folderId: dialogFolderId(payload),
      id: payload.id ?? null,
      connectionString: payload.connectionString,
    });
  } catch {
    // status already set in store
  }
}

async function onConnectPostgresFromDialog(payload: PostgresConnectPayload) {
  try {
    await connections.connectPostgres({
      name: payload.name,
      host: payload.host,
      port: payload.port,
      database: payload.database,
      user: payload.user,
      password: payload.password,
      clearPassword: payload.clearPassword,
      ssh: payload.ssh,
      sslMode: payload.sslMode ?? null,
      folderId: dialogFolderId(payload),
      id: payload.id ?? null,
      connectionString: payload.connectionString,
    });
  } catch {
    // status already set in store
  }
}

async function onConnectDriverFromDialog(
  payload: ExtensionDriverConnectPayload,
) {
  try {
    await connections.connectExtensionDriver({
      driverId: payload.driverId,
      extensionId: payload.extensionId,
      name: payload.name,
      host: payload.host,
      port: payload.port,
      database: payload.database,
      user: payload.user,
      password: payload.password,
      safeMode: payload.safeMode,
      folderId: dialogFolderId(payload),
      id: payload.id ?? null,
    });
  } catch {
    // status already set in store
  }
}

async function onConnectMysqlFromDialog(payload: MysqlConnectPayload) {
  try {
    await connections.connectMysql({
      name: payload.name,
      host: payload.host,
      port: payload.port,
      database: payload.database,
      user: payload.user,
      password: payload.password,
      clearPassword: payload.clearPassword,
      ssh: payload.ssh,
      sslMode: payload.sslMode ?? null,
      folderId: dialogFolderId(payload),
      id: payload.id ?? null,
      connectionString: payload.connectionString,
    });
  } catch {
    // status already set in store
  }
}

async function onConnectRedisFromDialog(payload: RedisConnectPayload) {
  try {
    await connections.connectRedis({
      name: payload.name,
      host: payload.host,
      port: payload.port,
      database: payload.database,
      username: payload.username || null,
      password: payload.password || null,
      clearPassword: payload.clearPassword,
      ssh: payload.ssh,
      folderId: dialogFolderId(payload),
      id: payload.id ?? null,
      connectionString: payload.connectionString,
    });
  } catch {
    // status already set in store
  }
}

async function onConnectMongoFromDialog(payload: MongoConnectPayload) {
  try {
    await connections.connectMongo({
      name: payload.name,
      host: payload.host,
      port: payload.port,
      database: payload.database,
      username: payload.username || null,
      password: payload.password || null,
      clearPassword: payload.clearPassword,
      authSource: payload.authSource || "admin",
      ssh: payload.ssh,
      folderId: dialogFolderId(payload),
      id: payload.id ?? null,
      connectionString: payload.connectionString,
    });
  } catch {
    // status already set in store
  }
}

/* #2101: a from-URL create — the parsed row dispatches to the driver's
   connect helper under its canonical #1257 name. A hostless URI never
   reaches here (the dialog's Create gate); the field defaults match
   `ensureConnected`'s for a URI that omits database/user. */
async function onConnectFromUrl(payload: ParsedConnection) {
  const folderId = newConnectionFolderId.value;
  const name = payload.name;
  const host = payload.host ?? "";
  try {
    // #2101 follow-up: the raw URI rides the create — the persisted
    // `connection_string` keeps its query parameters (`replicaSet`, …)
    // the decomposed fields cannot carry.
    const uri = payload.connectionString;
    switch (payload.type) {
      case "sqlite":
        await connections.connectSqlite(host, {
          name,
          folderId,
          connectionString: uri,
        });
        break;
      case "postgresql":
        await connections.connectPostgres({
          name,
          host,
          port: payload.port ?? 5432,
          database: payload.databaseName ?? "postgres",
          user: payload.username ?? "postgres",
          password: payload.password ?? null,
          sslMode: payload.sslMode,
          folderId,
          connectionString: uri,
        });
        break;
      case "mysql":
        await connections.connectMysql({
          name,
          host,
          port: payload.port ?? 3306,
          database: payload.databaseName ?? "mysql",
          user: payload.username ?? "root",
          password: payload.password ?? null,
          sslMode: payload.sslMode,
          folderId,
          connectionString: uri,
        });
        break;
      case "redis":
        await connections.connectRedis({
          name,
          host,
          port: payload.port ?? 6379,
          database: payload.databaseName ?? "0",
          username: payload.username ?? null,
          password: payload.password ?? null,
          // #2101 review: a `rediss://` or `?ssl=true` URI persists its
          // TLS intent instead of dropping it on the floor.
          sslMode: payload.sslMode,
          folderId,
          connectionString: uri,
        });
        break;
      case "mongodb":
        await connections.connectMongo({
          name,
          host,
          port: payload.port ?? 27017,
          database: payload.databaseName ?? "querya",
          username: payload.username ?? null,
          password: payload.password ?? null,
          authSource: payload.authSource,
          sslMode: payload.sslMode,
          folderId,
          connectionString: uri,
        });
        break;
    }
  } catch {
    // status already set in store
  }
}

function onNewFolder() {
  newFolderOpen.value = true;
}

function onReauthSubmit(password: string) {
  // The dialog closes itself after submitting; read the target first
  // (#2133) — the credential it failed on decides which slot the
  // retry writes.
  const target = connections.reauthTarget;
  if (target) {
    void connections.submitReauthPassword(
      target.conn.id,
      password,
      target.credential,
    );
  }
}

function onCreateFolder(name: string) {
  try {
    folders.create(name);
    status.setDone(`Folder “${name}” created`);
  } catch (err) {
    status.setError(err instanceof Error ? err.message : String(err));
  }
}

function onLaunchDemo() {
  connections.launchDemo();
}

function onOpenTour() {
  tourOpen.value = true;
}

/** #2100: every close path (Done, ✕, scrim, Launch Demo — the dialog
 * emits `close` for all of them) marks the tour seen, so the first-run
 * auto-open below fires once per install (Flutter
 * `setHasCompletedWelcomeTour` parity). */
function onTourClose() {
  tourOpen.value = false;
  preferences.state.hasCompletedWelcomeTour = true;
}

function onOpenPreferences() {
  prefsInitialCategory.value = undefined;
  prefsOpen.value = true;
}

/** #2099: the palette's Extension Manager entry — Preferences opens on
 * the extensions rail section (the manager lives there, #2319). */
function onOpenExtensions() {
  prefsInitialCategory.value = "extensions";
  prefsOpen.value = true;
}

function onOpenPalette() {
  paletteOpen.value = true;
  void loadExtensionCommands();
}

function onOpenQuickSwitcher(query?: string) {
  switcherInitialQuery.value = query ?? "";
  switcherOpen.value = true;
}

function onOpenAbout() {
  aboutOpen.value = true;
}

/* #2691: the Help log items — Flutter `log_actions.dart` parity: open the
   persistent log's folder in the file manager, or copy the diagnostics
   report (version/OS + the end of the log) to the clipboard. */
async function onOpenLogsFolder() {
  try {
    await openLogsFolder();
  } catch (err) {
    showToast(
      `Could not open the logs folder: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function onCopyDiagnostics() {
  try {
    await copyDiagnostics();
    showToast("Diagnostics copied to the clipboard.", "info");
  } catch (err) {
    showToast(
      `Could not copy diagnostics: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function onOpenToS() {
  tosOpen.value = true;
}

function onOpenSduiSample() {
  sduiSampleOpen.value = true;
}

function onOpenGlassSpike() {
  glassSpikeOpen.value = true;
}

function onOpenGlassShowcase() {
  glassShowcaseOpen.value = true;
}

function onOpenHelloPanel() {
  // The palette command keeps its handler name (commands/registry.ts
  // mirrors the manifest contribution id); it now opens the GENERIC
  // dialog for the sample extension (#2374).
  openExtensionPanel(HELLO_PANEL_ID);
}

/* C79: the menu/palette entry used to print a stub line while the
   updater already worked from the About dialog — same store, same result. */
async function onCheckUpdates() {
  const updates = useUpdatesStore();
  status.setBusy("Checking for updates…");
  let version = "";
  try {
    const info = await invoke<{ version: string }>("app_info");
    version = info.version;
  } catch {
    // A failed app_info must not fabricate a version (#2136).
  }
  await updates.runCheck(version);
  const r = updates.lastCheck;
  if (r?.kind === "up-to-date") status.setDone(`Querya ${r.currentVersion} is up to date`);
  else if (r?.kind === "available")
    status.setDone(`Update available: Querya ${r.version}`);
  else status.setError(r?.kind === "unavailable" ? r.detail : "Update check failed");
}

function onGoHome() {
  if (nav.selectedConnectionId) nav.clearObject();
  else nav.reset();
}

function onOpenRecent(id: string) {
  connections.select(id);
}

// The table/object surfaces mount on demand — glide, react and the
// chart/flow vendors stay out of the boot chunk (#2048).
const TableObjectView = defineAsyncComponent(
  () => import("./ui/TableObjectView.vue"),
);
const PgObjectView = defineAsyncComponent(
  () => import("./ui/PgObjectView.vue"),
);

/* #2099: the Flutter-coverage handlers — each delegates to the store
   action the matching mounted surface already uses. */
function onCloseWorkspace() {
  if (nav.selectedObject) nav.clearObject();
  else nav.reset();
}

function onConnectSelected() {
  const id = nav.selectedConnectionId;
  if (id) void connections.ensureConnected(id);
}

function onDisconnectSelected() {
  const id = nav.selectedConnectionId;
  if (id) void connections.disconnect(id);
}

function onReconnectSelected() {
  const id = nav.selectedConnectionId;
  if (!id) return;
  void connections.disconnect(id).then(() => connections.ensureConnected(id));
}

/** Flutter host parity: flip the persisted flag and recreate a live
 * session under the new mode (#2236 — only sqlite carries the flag). */
async function onToggleReadOnly() {
  const id = nav.selectedConnectionId;
  const conn = id ? connections.byId.get(id) : null;
  // #2471: no connection selected ≠ a non-SQLite one — the SQLite voice
  // only belongs to the second case.
  if (conn == null) {
    status.setError("Select a connection to toggle read-only");
    return;
  }
  // `"path" in conn` ⇔ the sqlite variant — the extension variant's wide
  // driver string would not narrow the literal comparison (#2448).
  if (!("path" in conn)) {
    status.setError("Read-only applies to SQLite connections");
    return;
  }
  conn.readOnly = !conn.readOnly;
  connections.byId.set(conn.id, conn);
  const wasConnected = conn.connected;
  try {
    await profilesUpsert(toProfile(conn));
  } catch (err) {
    status.setError(err instanceof Error ? err.message : String(err));
  }
  if (wasConnected) {
    await connections.disconnect(conn.id);
    await connections.ensureConnected(conn.id);
  }
  status.setDone(`Read-only ${conn.readOnly ? "on" : "off"} · ${conn.name}`);
}

function onShowRelations() {
  nav.objectTab = "relations";
}

function onShowData() {
  nav.objectTab = "data";
}

/** #2590: the palette's Execute Query — the Flutter `invokeExecute()`
 * whole-script parity. Split the tab's text first: a multi-statement script
 * goes through `runScript` (the statement at a time loop, k-of-n), because
 * the drivers only prepare a single statement — pg rejects the whole text
 * with «cannot insert multiple commands into a prepared statement» and
 * rusqlite silently drops everything after the first statement. Single
 * text keeps the one-shot `run` path untouched.
 * shortcut: no statement-at-caret mode here — the palette always runs the
 * whole scope, like Flutter; the editor's Ctrl/Cmd+Enter covers the caret. */
function onExecuteQuery() {
  const id = workspace.activeId;
  const text = id ? workspace.sqlFor(id) : "";
  const conn = nav.selectedConnectionId
    ? connections.byId.get(nav.selectedConnectionId)
    : null;
  const backslashEscapes = conn?.driver === "mysql";
  const spans = splitStatements(text, backslashEscapes);
  if (spans.length === 0) {
    void queryResult.run(text); // the store reports "SQL is empty"
    return;
  }
  const statements = spans.map((s) => ({
    sql: text.slice(s.start, s.end),
    line: s.line,
  }));
  if (statements.length === 1) {
    void queryResult.run(statements[0].sql);
    return;
  }
  void queryResult.runScript(statements, text);
}

function onNewQueryTab() {
  workspace.addTab();
}

function onCloseQueryTab() {
  workspace.requestClose(workspace.activeId);
}

function onClearEditor() {
  const id = workspace.activeId;
  if (id) workspace.setSql(id, "");
}

/** #2080: the palette's Format SQL Query — the same store action the
 * SqlWorkspace toolbar/Shift+Alt+F use, with the selected connection's
 * dialect axis. */
function onFormatSql() {
  const id = nav.selectedConnectionId;
  const conn = id ? (connections.byId.get(id) ?? null) : null;
  void workspace.formatActiveSql(conn);
}

/* #2082: the palette's Copy/Save commands and the grid's context menu
   share one implementation (`useGridExport`) — no duplicated wire. */
const gridExport = useGridExport();

/* #2079: Open/Save .sql — the palette commands and Ctrl/Cmd+O share this
   one implementation (dialog + read/write_text_file wire). */
const sqlFile = useSqlFileActions();
function onOpenSqlFile() {
  void sqlFile.open();
}
function onSaveSqlFile() {
  void sqlFile.save();
}
function onSaveSqlFileAs() {
  void sqlFile.saveAs();
}

function onCopyResult(format: ResultExportFormat) {
  void gridExport.copyAs(format);
}

/** Save Export File — CSV through the native dialog + the Rust write. */
function onSaveResultExport() {
  void gridExport.saveAs("csv");
}

function onApplyStagedEdits() {
  // #2087: the reviewed apply — the preview dialog (editable script) gates
  // the statements; an open dialog owns the scope and no-ops. #2539: the
  // table reload rides gridStaging's appliedCount token (TableObjectView
  // watches it), so the discarded result no longer loses the refresh.
  void gridStaging.applyChangesReviewed();
}

/** #2084: the palette's Toggle Quick Filter — the grid filter bar toggle. */
function onToggleFilter() {
  gridFilter.toggleBar();
}

/** Flutter parity: the light↔dark toggle behind the preferences fade gate. */
function onToggleTheme() {
  const next = readStoredTheme() === "light" ? "dark" : "light";
  withThemeFade(
    themeFadeDuration(
      motion.level.value,
      preferences.state.animateThemeChanges,
    ),
    () => applyTheme(next),
  );
}

const commands = computed<AppCommand[]>(() =>
  mergeCommands(
    buildCoreCommands({
    openPreferences: onOpenPreferences,
    toggleSidebar: () => shell.toggleSidebar(),
    openTour: onOpenTour,
    openAbout: onOpenAbout,
    openToS: onOpenToS,
    openSduiSample: onOpenSduiSample,
    openGlassSpike: onOpenGlassSpike,
    openGlassShowcase: onOpenGlassShowcase,
    openHelloPanel: onOpenHelloPanel,
    openPalette: onOpenPalette,
    openQuickSwitcher: onOpenQuickSwitcher,
    launchDemo: onLaunchDemo,
    openSqlite: () => void onOpenSqlite(),
    newConnection: onNewConnection,
    checkUpdates: onCheckUpdates,
    goHome: onGoHome,
    closeWorkspace: onCloseWorkspace,
    connectSelected: onConnectSelected,
    disconnectSelected: onDisconnectSelected,
    reconnectSelected: onReconnectSelected,
    toggleReadOnly: onToggleReadOnly,
    showRelations: onShowRelations,
    showData: onShowData,
    executeQuery: onExecuteQuery,
    newQueryTab: onNewQueryTab,
    closeQueryTab: onCloseQueryTab,
    clearEditor: onClearEditor,
    openSqlFile: onOpenSqlFile,
    saveSqlFile: onSaveSqlFile,
    saveSqlFileAs: onSaveSqlFileAs,
    formatSql: onFormatSql,
    copyResult: onCopyResult,
    saveResultExport: onSaveResultExport,
    applyStagedEdits: onApplyStagedEdits,
    toggleFilter: onToggleFilter,
    openExtensions: onOpenExtensions,
    toggleTheme: onToggleTheme,
  }),
    buildExtensionCommands(extensionCommands.value, onRunExtensionCommand),
  ),
);

/** #2466: an open dialog owns the keyboard — mod keys behind it stacked
 * a second overlay (two focus traps eating Arrow/Enter) and re-entering
 * the connection dialogs clobbered the folder id they captured (#2253).
 * #2543: single-sourced from useFocusTrap's open-trap registry — every
 * overlay this gate used to enumerate registers a trap there, so this and
 * ConnectionHome's workspace-hotkey gate read the SAME counter and can
 * never disagree (the registry also covers dialogs the old enumeration
 * missed: DDL, SQL history, cell inspector, ERD prompt, Mongo dialogs). */
function dialogOpen() {
  return anyTrapOpen();
}

function onKeydown(e: KeyboardEvent) {
  const mod = e.metaKey || e.ctrlKey;
  if (!mod) return;
  // #2466: early return while any dialog is open — the hotkeys below
  // target the workspace, not the dialog stack.
  if (dialogOpen()) return;
  const key = e.key.toLowerCase();
  if (key === "b") {
    e.preventDefault();
    shell.toggleSidebar();
  } else if (e.key === ",") {
    e.preventDefault();
    onOpenPreferences();
  } else if (key === "n") {
    e.preventDefault();
    // A dialog already open owns its scope — re-entering would clobber
    // the folder id it captured at open time (#2253 review; #2466
    // extends the guard to the URL dialog, which the gate above also
    // covers — kept for the clobber semantics).
    if (newConnectionOpen.value || newConnectionUrlOpen.value) return;
    onNewConnection();
  } else if (key === "p") {
    e.preventDefault();
    onOpenPalette();
  } else if (key === "k") {
    e.preventDefault();
    onOpenQuickSwitcher();
  } else if (key === "s") {
    // #2087: the palette's «Ctrl/Cmd+S» subtitle on Apply Staged Edits
    // becomes true — apply the reviewed staged edits.
    e.preventDefault();
    onApplyStagedEdits();
  } else if (key === "o") {
    // #2079: Open SQL File — the palette's «Ctrl/Cmd+O» subtitle.
    e.preventDefault();
    onOpenSqlFile();
  }
}

/** #2107: the error that put startup on the recovery screen — while set,
 * the StartupRecovery overlay owns the launch. */
const recoveryError = ref<string | null>(null);
/** The app version for the update check — re-runs bootMain after a
 * recovery action (#2107). */
const bootAppVersion = ref("");

/** The post-`app_info` boot steps — a normal startup runs them once, and
 * they re-run after a recovery action opened the database (#2107). */
async function bootMain() {
  // #2108: folders hydrate before connections — launchDemo's
  // ensureDemoFolder and the panel's folder-scoped dialogs read the
  // store; a failed read names itself on the status bar inside.
  await folders.hydrate();
  await connections.hydrate();
  // #2100: first launch — nothing saved and the tour never seen
  // (Flutter main_screen's post-frame auto-open, minus the file-launch
  // gate this app does not have).
  if (
    !preferences.state.hasCompletedWelcomeTour &&
    connections.items.length === 0
  ) {
    tourOpen.value = true;
  }
  void loadExtensionCommands();
  // #2439: the persisted theme selection re-loads against the current
  // scan — non-blocking; the preset pair paints until it lands (or names
  // its fallback voice on a miss).
  void themeStore.restoreSelection();
  if (preferences.state.checkUpdatesOnStartup) {
    void updates.runCheck(bootAppVersion.value);
  }
}

/** #2107: a recovery action opened the database — hand startup back. */
async function onRecovered() {
  recoveryError.value = null;
  try {
    await bootMain();
  } catch {
    status.setError("IPC unavailable");
  }
}

onMounted(async () => {
  // #2293 H13: main.ts already ran initTheme() before the app mounts —
  // the second call re-read storage and re-applied the same theme.
  window.addEventListener("keydown", onKeydown);
  try {
    const info = await invoke<{
      name: string;
      stack: string;
      version: string;
      os?: string;
    }>("app_info");
    status.setDone(
      `${info.name} ${info.version} · UI core · ${info.stack}${info.os ? ` · ${info.os}` : ""}`,
    );
    bootAppVersion.value = info.version;
    // #2107: a corrupt/locked querya.db leaves the ProfileStore deferred —
    // the recovery screen owns startup until retry/unlock/safe mode opens
    // it (Flutter QueryaStartupRecoveryApp parity).
    const startupError = await profilesStartupError();
    if (startupError) {
      recoveryError.value = startupError;
      return;
    }
    await bootMain();
  } catch {
    status.setError("IPC unavailable");
  }
});

onUnmounted(() => {
  window.removeEventListener("keydown", onKeydown);
});
</script>

<template>
  <!-- Dialogs sit outside `.app-frame` so UI zoom cannot kill scrim blur. -->
  <div class="shell" data-testid="main-screen">
    <!-- #2729: skip link — the first focusable element; keyboard users
         skip the title bar / menubar / connections panel to <main>. -->
    <a class="skip-link sr-only" href="#workspace-main">Skip to content</a>
    <div class="app-frame">
      <TitleBar
        @open-sqlite="onOpenSqlite"
        @open-preferences="onOpenPreferences"
        @open-palette="onOpenPalette"
        @open-quick-switcher="onOpenQuickSwitcher"
        @open-tour="onOpenTour"
        @open-about="onOpenAbout"
        @check-updates="onCheckUpdates"
        @open-logs-folder="onOpenLogsFolder"
        @copy-diagnostics="onCopyDiagnostics"
        @new-connection="onNewConnection()"
        @new-connection-from-url="onNewConnectionFromUrl()"
        @set-environment="onSetEnvironment"
        @disconnect="onDisconnectActive"
      />
      <QueryaDivider />
      <div class="body">
        <ConnectionsPanel
          @new-connection="onNewConnection"
          @edit-connection="onEditConnection"
          @new-connection-from-url="onNewConnectionFromUrl"
          @new-folder="onNewFolder"
        />
        <main id="workspace-main" class="workspace" tabindex="-1">
          <div class="workspace-body">
            <WorkspaceEmptyHero
              v-if="showEmpty"
              @new-connection="onNewConnection"
              @new-connection-from-url="onNewConnectionFromUrl"
              @open-sqlite="onOpenSqlite"
              @launch-demo="onLaunchDemo"
              @open-tour="onOpenTour"
              @open-recent="onOpenRecent"
            />
            <ConnectionHome v-else-if="showHome" />
            <TableObjectView v-else-if="showTable" />
            <PgObjectView v-else-if="showPgObject" />
          </div>
        </main>
      </div>
      <StatusBar @open-preferences="onOpenPreferences" @open-about="onOpenAbout" />
    </div>

    <PreferencesDialog
      :open="prefsOpen"
      :open-extension-panel="openExtensionPanel"
      :initial-category="prefsInitialCategory"
      :obscured="themeStudioOpen"
      @close="prefsOpen = false"
      @open-theme-studio="themeStudioOpen = true"
    />
    <ThemeStudioDialog
      :open="themeStudioOpen"
      @close="themeStudioOpen = false"
    />
    <CommandPalette
      :open="paletteOpen"
      :commands="commands"
      @close="paletteOpen = false"
      @open-switcher="onOpenQuickSwitcher"
    />
    <ConnectionPickerDialog
      :open="pickerOpen"
      :extension-name="pickerTarget?.entry.extensionName ?? ''"
      :command-title="pickerTarget?.entry.title ?? ''"
      :candidates="pickerTarget?.candidates ?? []"
      @pick="onPickConnection"
      @close="pickerOpen = false"
    />
    <!-- #2655: the deduped connection-error stack — one anchored surface
         for failed connects (bottom-right), cap + «+N» fold inside. -->
    <ConnectionErrorStack />
    <!-- #2379: the flutter toast equivalent — command-result feedback. -->
    <div
      v-if="toasts.length"
      class="toast-host"
      data-testid="app-toasts"
      aria-live="polite"
    >
      <div
        v-for="toast in toasts"
        :key="toast.id"
        class="toast"
        :class="`toast--${toast.variant}`"
      >
        {{ toast.text }}
      </div>
    </div>
    <QuickSwitcher
      :open="switcherOpen"
      :initial-query="switcherInitialQuery"
      @close="switcherOpen = false"
    />
    <WelcomeTourDialog
      :open="tourOpen"
      @close="onTourClose"
      @launch-demo="onLaunchDemo"
      @open-preferences="onOpenPreferences"
    />
    <AboutDialog :open="aboutOpen" @close="aboutOpen = false" />
    <ToSDialog
      :open="tosOpen"
      @close="tosOpen = false"
      @accept="tosOpen = false"
    />
    <SduiSampleDialog :open="sduiSampleOpen" @close="sduiSampleOpen = false" />
    <!-- #2593: the glass spike — dev-only; prod has no component to render. -->
    <component
      :is="GlassSpikeDialog"
      v-if="glassSpikeOpen && GlassSpikeDialog"
      :open="glassSpikeOpen"
      @close="glassSpikeOpen = false"
    />
    <!-- #2612 wave 2b: the controls-showcase — dev-only. -->
    <component
      :is="GlassControlsShowcase"
      v-if="glassShowcaseOpen && GlassControlsShowcase"
      :open="glassShowcaseOpen"
      @close="glassShowcaseOpen = false"
    />
    <ExtensionPanelDialog
      :open="extensionPanelId !== null"
      :extension-id="extensionPanelId ?? HELLO_PANEL_ID"
      @close="extensionPanelId = null"
    />
    <NewFolderDialog
      :open="newFolderOpen"
      @close="newFolderOpen = false"
      @create="onCreateFolder"
    />
    <!-- Re-auth prompt for an auth-class connect failure (#2133). -->
    <ReauthPasswordDialog
      :open="connections.reauthTarget != null"
      :connection-name="connections.reauthTarget?.conn.name ?? ''"
      :credential="connections.reauthTarget?.credential"
      @close="connections.dismissReauth()"
      @submit="onReauthSubmit"
    />
    <!-- #2104: the shared confirm dialog — the destructive-run confirm and
         the dirty-tab-close guard replaced their window.confirm calls. -->
    <ConfirmDialog
      :key="confirmStore.request?.id ?? 'idle'"
      :open="confirmStore.request != null"
      :title="confirmStore.request?.title ?? ''"
      :message="confirmStore.request?.message ?? ''"
      :preview="confirmStore.request?.preview ?? null"
      :confirm-label="confirmStore.request?.confirmLabel ?? 'Confirm'"
      :cancel-label="confirmStore.request?.cancelLabel ?? 'Cancel'"
      :hold-seconds="confirmStore.request?.holdSeconds ?? 3"
      @confirm="confirmStore.settle(true)"
      @cancel="confirmStore.settle(false)"
    />
    <!-- #2087: the DML preview dialog — the staging apply is reviewed
         (and editable) before it ships. -->
    <DmlPreviewDialog
      :key="dmlPreview.request?.id ?? 'idle'"
      :open="dmlPreview.request != null"
      :plan="dmlPreview.request?.plan ?? null"
      :error="dmlPreview.request?.error ?? null"
      :applying="dmlPreview.request?.applying ?? false"
      @apply="dmlPreview.confirm"
      @cancel="dmlPreview.settle(false)"
    />
    <NewConnectionDialog
      v-model:open="newConnectionOpen"
      :initial="editConnectionTarget"
      @connect-sqlite="onConnectSqliteFromDialog"
      @connect-postgres="onConnectPostgresFromDialog"
      @connect-mysql="onConnectMysqlFromDialog"
      @connect-redis="onConnectRedisFromDialog"
      @connect-mongo="onConnectMongoFromDialog"
      @connect-driver="onConnectDriverFromDialog"
    />
    <!-- #2101: the from-URL dialog — paste a URI, create the connection. -->
    <NewConnectionUrlDialog
      v-model:open="newConnectionUrlOpen"
      @create="onConnectFromUrl"
    />
    <!-- #2107: the startup recovery screen — a corrupt/locked querya.db
         hands the launch to the recovery actions (Flutter parity). -->
    <StartupRecovery
      v-if="recoveryError"
      :error="recoveryError"
      @recovered="onRecovered"
    />
  </div>
</template>

<style scoped>
/* #2379: the toast host — bottom-center, above everything, auto-dismiss. */
.toast-host {
  position: fixed;
  bottom: 48px;
  /* RTL-safe centring: auto inline margins + max-content width (the
     translateX(-50%) of a 50% start inset centres wrong in RTL). */
  inset-inline: 0;
  margin-inline: auto;
  width: max-content;
  display: flex;
  flex-direction: column;
  gap: 8px;
  z-index: var(--q-z-toast);
  pointer-events: none;
}

.toast {
  /* #2655: the fixed toast scale — the one token width every popup card
     rides; long messages wrap inside instead of resizing per instance. */
  width: var(--q-toast-w, 320px);
  max-width: min(480px, 90vw);
  padding: 10px 14px;
  border-radius: var(--q-radius-md);
  font-size: 13px;
  line-height: 1.4;
  box-shadow: 0 4px 16px rgb(0 0 0 / 0.18);
  /* Glass overlay material (#2612 wave 1) — the toast is a popup over
     content; strong tint + the glass.css @supports-not fallback keep it
     readable on both paths. */
  background: var(--q-glass-bg-strong, #fff);
  color: var(--q-fg, #1a1a1a);
  border: 1px solid var(--q-glass-border, rgb(0 0 0 / 0.12));
  backdrop-filter: blur(var(--q-glass-blur)) saturate(var(--q-glass-saturate));
  -webkit-backdrop-filter: blur(var(--q-glass-blur)) saturate(var(--q-glass-saturate));
}

/* Same no-backdrop fallback contract as glass.css: solid card when the
   engine cannot blur (the semi-transparent tint needs the blur to read). */
@supports not ((-webkit-backdrop-filter: blur(1px)) or (backdrop-filter: blur(1px))) {
  .toast {
    background: var(--q-surface, #fff);
  }
}

.toast--error {
  border-color: var(--q-danger, #d33);
}

.toast--info {
  border-color: var(--q-accent, #36c);
}
.shell {
  height: 100%;
  min-height: 100%;
}

/* #2729: the skip link's focused state — sr-only until :focus-visible,
   then a floating chip above the title bar (outside the zoomed frame,
   so fixed positioning is viewport-truth). */
.skip-link:focus-visible {
  position: fixed;
  top: var(--q-space-2);
  /* RTL-safe centring (see .toast-host): auto inline margins. */
  inset-inline: 0;
  width: max-content;
  height: auto;
  margin: 0 auto;
  clip: auto;
  clip-path: none;
  overflow: visible;
  white-space: nowrap;
  padding: 6px 12px;
  border: 1px solid var(--q-border-hairline);
  border-radius: var(--q-radius-control);
  background: var(--q-card);
  color: var(--q-foreground);
  font-size: 12px;
  font-weight: 600;
  z-index: var(--q-z-drop);
  outline: var(--q-focus-ring);
  outline-offset: -2px;
}

.app-frame {
  height: 100%;
  min-height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--q-canvas);
  color: var(--q-foreground);
  /* Flutter ui_scale — keep off modal ancestors (backdrop-filter / bokeh).
     #2288 H5: zoom is a layout property — transitioning it rebuilt the
     whole subtree's layout per frame. The scale change now lands in one
     layout pass (no transition); the theme cross-fade keeps the smooth
     channel where it is composited. */
  zoom: var(--q-ui-scale);
}

.body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: row;
  /* Collapse contract (#2636): .body is the container the sidebar and the
     workspace collapse against. A CONTAINER, not a viewport media query:
     the UI-scale zoom on .app-frame shrinks the layout width while the
     viewport stays 900px, and only container size sees it. */
  position: relative;
  container: app-body / inline-size;
}

/* Below --q-bp-wide (900px — the scale step AND the window minimum) the
   sidebar OVERLAYS the workspace instead of squeezing it: a 500px sidebar
   in a 720px body would leave the pane ~214px. It keeps its inline width,
   the SplitHandle and its .q-glass-bar material — narrow reads as the
   same surface (#2612 parity). */
@container app-body (width < 900px) {
  .body > .connections {
    position: absolute;
    inset-block: 0;
    inset-inline-start: 0;
    z-index: var(--q-z-bar);
  }
}

.workspace {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--q-canvas);
}

.workspace-body {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
</style>
