<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { open as pickSqliteFile } from "@tauri-apps/plugin-dialog";
import { storeToRefs } from "pinia";
import { useShellStore } from "./stores/shell";
import { useShellStatusStore } from "./stores/shellStatus";
import { useConnectionsStore } from "./stores/connections";
import { useShellNavStore } from "./stores/shellNav";
import { usePreferencesStore } from "./stores/preferences";
import { useUpdatesStore } from "./stores/updates";
import { useFoldersStore } from "./stores/folders";
import { provideQueryaMotion } from "./motion";
import { HELLO_PANEL_ID } from "./api/extensions";
import { buildCoreCommands, type AppCommand } from "./commands/registry";
import TitleBar from "./ui/TitleBar.vue";
import ConnectionsPanel from "./ui/ConnectionsPanel.vue";
import StatusBar from "./ui/StatusBar.vue";
import WorkspaceEmptyHero from "./ui/WorkspaceEmptyHero.vue";
import QueryaDivider from "./ui/QueryaDivider.vue";
import ConnectionHome from "./ui/ConnectionHome.vue";
// #2290 H3/B4: the ten dialogs render on action, not on boot — async
// them out of the entry chunk (the defineAsyncComponent pattern already
// used by TableObjectView/ConnectionHome). Type-only imports stay: they
// pull no runtime code.
const PreferencesDialog = defineAsyncComponent(
  () => import("./ui/PreferencesDialog.vue"),
);
const CommandPalette = defineAsyncComponent(() => import("./ui/CommandPalette.vue"));
const QuickSwitcher = defineAsyncComponent(
  () => import("./ui/QuickSwitcher.vue"),
);
const WelcomeTourDialog = defineAsyncComponent(
  () => import("./ui/WelcomeTourDialog.vue"),
);
const AboutDialog = defineAsyncComponent(() => import("./ui/AboutDialog.vue"));
const SduiSampleDialog = defineAsyncComponent(
  () => import("./ui/sdui/SduiSampleDialog.vue"),
);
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
import type {
  MongoConnectPayload,
  MysqlConnectPayload,
  PostgresConnectPayload,
  RedisConnectPayload,
  SqliteConnectPayload,
} from "./ui/NewConnectionDialog.vue";

const shell = useShellStore();
const status = useShellStatusStore();
const connections = useConnectionsStore();
const folders = useFoldersStore();
const nav = useShellNavStore();
const preferences = usePreferencesStore(); // hydrate prefs + --q-ui-scale on boot
const updates = useUpdatesStore();
const { surface } = storeToRefs(nav);

const prefsOpen = ref(false);
const paletteOpen = ref(false);
const switcherOpen = ref(false);
const tourOpen = ref(false);
const aboutOpen = ref(false);
const sduiSampleOpen = ref(false);
// #2374: one generic extension-panel dialog — the id it mounts is state;
// null = closed. The hello sample and any sduiPanels extension share it.
const extensionPanelId = ref<string | null>(null);

function openExtensionPanel(id: string) {
  extensionPanelId.value = id;
}
const newFolderOpen = ref(false);
const newConnectionOpen = ref(false);

provideQueryaMotion();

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

function onNewConnection(folderId?: string) {
  newConnectionFolderId.value = folderId ?? null;
  newConnectionOpen.value = true;
}

async function onConnectSqliteFromDialog(payload: SqliteConnectPayload) {
  try {
    await connections.connectSqlite(payload.path, {
      name: payload.name,
      readOnly: payload.readOnly,
      folderId: newConnectionFolderId.value,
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
      ssh: payload.ssh,
      sslMode: payload.sslMode ?? null,
      folderId: newConnectionFolderId.value,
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
      ssh: payload.ssh,
      sslMode: payload.sslMode ?? null,
      folderId: newConnectionFolderId.value,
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
      ssh: payload.ssh,
      folderId: newConnectionFolderId.value,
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
      authSource: payload.authSource || "admin",
      ssh: payload.ssh,
      folderId: newConnectionFolderId.value,
    });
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

function onOpenPreferences() {
  prefsOpen.value = true;
}

function onOpenPalette() {
  paletteOpen.value = true;
}

function onOpenQuickSwitcher() {
  switcherOpen.value = true;
}

function onOpenAbout() {
  aboutOpen.value = true;
}

function onOpenSduiSample() {
  sduiSampleOpen.value = true;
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

const commands = computed<AppCommand[]>(() =>
  buildCoreCommands({
    openPreferences: onOpenPreferences,
    toggleSidebar: () => shell.toggleSidebar(),
    openTour: onOpenTour,
    openAbout: onOpenAbout,
    openSduiSample: onOpenSduiSample,
    openHelloPanel: onOpenHelloPanel,
    openPalette: onOpenPalette,
    openQuickSwitcher: onOpenQuickSwitcher,
    launchDemo: onLaunchDemo,
    openSqlite: () => void onOpenSqlite(),
    newConnection: onNewConnection,
    checkUpdates: onCheckUpdates,
    goHome: onGoHome,
  }),
);

function onKeydown(e: KeyboardEvent) {
  const mod = e.metaKey || e.ctrlKey;
  if (!mod) return;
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
    // the folder id it captured at open time (#2253 review).
    if (newConnectionOpen.value) return;
    onNewConnection();
  } else if (key === "p") {
    e.preventDefault();
    onOpenPalette();
  } else if (key === "k") {
    e.preventDefault();
    onOpenQuickSwitcher();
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
    await connections.hydrate();
    if (preferences.state.checkUpdatesOnStartup) {
      void updates.runCheck(info.version);
    }
  } catch {
    status.setError("IPC unavailable");
  } finally {
    shell.markReady();
  }
});

onUnmounted(() => {
  window.removeEventListener("keydown", onKeydown);
});
</script>

<template>
  <!-- Dialogs sit outside `.app-frame` so UI zoom cannot kill scrim blur. -->
  <div class="shell" data-testid="main-screen">
    <div class="app-frame">
      <TitleBar
        @open-sqlite="onOpenSqlite"
        @open-preferences="onOpenPreferences"
        @open-palette="onOpenPalette"
        @open-quick-switcher="onOpenQuickSwitcher"
        @open-tour="onOpenTour"
        @open-about="onOpenAbout"
        @check-updates="onCheckUpdates"
      />
      <QueryaDivider />
      <div class="body">
        <ConnectionsPanel
          @new-connection="onNewConnection"
          @new-folder="onNewFolder"
        />
        <main class="workspace">
          <div class="workspace-body">
            <WorkspaceEmptyHero
              v-if="showEmpty"
              @new-connection="onNewConnection"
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
      @close="prefsOpen = false"
    />
    <CommandPalette
      :open="paletteOpen"
      :commands="commands"
      @close="paletteOpen = false"
    />
    <QuickSwitcher :open="switcherOpen" @close="switcherOpen = false" />
    <WelcomeTourDialog
      :open="tourOpen"
      @close="tourOpen = false"
      @launch-demo="onLaunchDemo"
      @open-preferences="onOpenPreferences"
    />
    <AboutDialog :open="aboutOpen" @close="aboutOpen = false" />
    <SduiSampleDialog :open="sduiSampleOpen" @close="sduiSampleOpen = false" />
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
    <NewConnectionDialog
      v-model:open="newConnectionOpen"
      @connect-sqlite="onConnectSqliteFromDialog"
      @connect-postgres="onConnectPostgresFromDialog"
      @connect-mysql="onConnectMysqlFromDialog"
      @connect-redis="onConnectRedisFromDialog"
      @connect-mongo="onConnectMongoFromDialog"
    />
  </div>
</template>

<style scoped>
.shell {
  height: 100%;
  min-height: 100%;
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
