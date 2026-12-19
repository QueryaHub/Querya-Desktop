<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  detectPlatformFromUa,
  resolvePlatform,
  usesNativeTrafficLights,
  windowControlsSide,
  type QueryaPlatform,
} from "./platform";
import { useQueryaMotion } from "../motion";
import { useShellStore } from "../stores/shell";
import { useShellNavStore } from "../stores/shellNav";
import { useConnectionsStore } from "../stores/connections";
import {
  environmentChromeTint,
  type ConnectionEnvironment,
} from "../api/environment";
import TitleBarMenus from "./TitleBarMenus.vue";
import EnvironmentBadge from "./EnvironmentBadge.vue";
import { QueryaIcon } from "./icons";

const props = withDefaults(
  defineProps<{
    title?: string;
  }>(),
  { title: "Querya" },
);

const emit = defineEmits<{
  openSqlite: [];
  openPreferences: [];
  openPalette: [];
  openQuickSwitcher: [];
  openTour: [];
  openAbout: [];
  checkUpdates: [];
  /** #2691: the Help log items ride through to the app (log_actions parity). */
  openLogsFolder: [];
  copyDiagnostics: [];
  /** #2105: the Connection menu rides through — the app owns the dialog
   * opens, the environment tag write and the disconnect. */
  newConnection: [];
  newConnectionFromUrl: [];
  setEnvironment: [environment: ConnectionEnvironment | null];
  disconnect: [];
}>();

const motion = useQueryaMotion();
const shell = useShellStore();
const nav = useShellNavStore();
const connections = useConnectionsStore();
const platform = ref<QueryaPlatform>(detectPlatformFromUa());
const maximized = ref(false);

/** #2105: the selected connection's environment tag — the badge and the
 * chrome tint read it (the Flutter `activeConnection?.environment`
 * parity, querya_window_title_bar.dart:117). */
const activeEnvironment = computed(() => {
  const id = nav.selectedConnectionId;
  return id ? (connections.byId.get(id)?.environment ?? null) : null;
});

/** #2105: the chrome tint — production blends its accent @0.2 into the
 * glass base, staging @0.1 (the `environmentChromeColor` parity);
 * development and untagged keep the bar as-is. */
const tintStyle = computed(() => {
  const tint = environmentChromeTint(
    activeEnvironment.value,
    "var(--q-glass-bg)",
  );
  return tint ? { backgroundColor: tint } : {};
});

/** macOS: left (native). Win/Linux: right caption buttons. */
const controlsSide = computed(() => windowControlsSide(platform.value));
const nativeTrafficLights = computed(() =>
  usesNativeTrafficLights(platform.value),
);

const barStyle = computed(() => ({
  transitionDuration: `${motion.duration("fast")}ms`,
  transitionTimingFunction: motion.easing("standard"),
}));

function isChromeInteractive(target: EventTarget | null): boolean {
  return Boolean(
    (target as HTMLElement | null)?.closest("button, a, input, [data-no-drag]"),
  );
}

async function refreshMaximized() {
  try {
    maximized.value = await getCurrentWindow().isMaximized();
  } catch {
    maximized.value = false;
  }
}

async function onMinimize() {
  await getCurrentWindow().minimize();
}

async function onToggleMaximize() {
  await getCurrentWindow().toggleMaximize();
  await refreshMaximized();
}

async function onClose() {
  await getCurrentWindow().close();
}

async function onDrag(e: MouseEvent) {
  if (e.button !== 0 || isChromeInteractive(e.target)) return;
  try {
    await getCurrentWindow().startDragging();
  } catch {
    // Permissions / non-Tauri preview — ignore.
  }
}

function onDblClick(e: MouseEvent) {
  if (isChromeInteractive(e.target)) return;
  void onToggleMaximize();
}

let unlistenResize: (() => void) | undefined;

onMounted(async () => {
  platform.value = await resolvePlatform();
  await refreshMaximized();
  try {
    unlistenResize = await getCurrentWindow().onResized(() => {
      void refreshMaximized();
    });
  } catch {
    // non-Tauri
  }
});

onUnmounted(() => {
  unlistenResize?.();
});
</script>

<template>
  <header
    class="titlebar q-glass"
    data-testid="title-bar"
    :data-platform="platform"
    :data-controls="controlsSide"
    :data-native-traffic="String(nativeTrafficLights)"
    :style="[barStyle, tintStyle]"
    @mousedown="onDrag"
    @dblclick="onDblClick"
  >
    <!-- Three regions keep Win/Linux caption buttons pinned right. -->
    <div class="region region--start" data-no-drag>
      <!-- macOS Overlay: reserve inset so sidebar/brand clear system lights. -->
      <span
        v-if="nativeTrafficLights"
        class="mac-inset"
        aria-hidden="true"
      />
      <button
        type="button"
        class="sidebar-toggle"
        data-testid="sidebar-toggle"
        :aria-pressed="shell.sidebarOpen"
        :aria-label="shell.sidebarOpen ? 'Hide sidebar' : 'Show sidebar'"
        :data-tip="shell.sidebarOpen ? 'Hide sidebar (Ctrl+B)' : 'Show sidebar (Ctrl+B)'"
        @click="shell.toggleSidebar()"
      >
        <QueryaIcon name="sidebar" :size="16" />
      </button>
      <div class="brand" data-tauri-drag-region>
        <!-- Flutter brand: Icons.storage_rounded 18px accent + semibold
             «Querya» (querya_window_title_bar.dart:132-138). -->
        <QueryaIcon name="database" :size="18" class="brand-ico" aria-hidden="true" />
        <span class="title">{{ props.title }}</span>
      </div>
      <TitleBarMenus
        @open-sqlite="emit('openSqlite')"
        @open-preferences="emit('openPreferences')"
        @open-palette="emit('openPalette')"
        @open-quick-switcher="emit('openQuickSwitcher')"
        @toggle-sidebar="shell.toggleSidebar()"
        @open-tour="emit('openTour')"
        @open-about="emit('openAbout')"
        @check-updates="emit('checkUpdates')"
        @open-logs-folder="emit('openLogsFolder')"
        @copy-diagnostics="emit('copyDiagnostics')"
        @new-connection="emit('newConnection')"
        @new-connection-from-url="emit('newConnectionFromUrl')"
        @set-environment="emit('setEnvironment', $event)"
        @disconnect="emit('disconnect')"
      />
    </div>

    <div class="region region--center" data-tauri-drag-region />

    <div class="region region--end" data-no-drag>
      <!-- #2105: the environment badge rides left of the window controls
           (the Flutter titlebar layout, querya_window_title_bar.dart:445-460
           — badge, Gap(8), then the caption buttons). -->
      <EnvironmentBadge
        v-if="activeEnvironment"
        :environment="activeEnvironment"
      />
      <div v-if="!nativeTrafficLights" class="controls controls--caption">
        <button
          type="button"
          class="caption minimize"
          aria-label="Minimize"
          data-tip="Minimize"
          @click="onMinimize"
        >
          <svg class="glyph" viewBox="0 0 10 10" width="10" height="10" aria-hidden="true">
            <path d="M1 5h8" />
          </svg>
        </button>
        <button
          type="button"
          class="caption maximize"
          :aria-label="maximized ? 'Restore' : 'Maximize'"
          :data-tip="maximized ? 'Restore' : 'Maximize'"
          @click="onToggleMaximize"
        >
          <!-- Restore: overlapping squares (Win 10/11). Maximize: single square. -->
          <svg
            v-if="maximized"
            class="glyph glyph--join"
            viewBox="0 0 10 10"
            width="10"
            height="10"
            aria-hidden="true"
          >
            <path d="M3 2.5h4.5V7M2.5 3.5H7v4.5H2.5z" />
          </svg>
          <svg
            v-else
            class="glyph"
            viewBox="0 0 10 10"
            width="10"
            height="10"
            aria-hidden="true"
          >
            <rect x="1.5" y="1.5" width="7" height="7" />
          </svg>
        </button>
        <button
          type="button"
          class="caption close"
          aria-label="Close"
          data-tip="Close"
          data-tip-pos="bottom-end"
          @click="onClose"
        >
          <svg
            class="glyph glyph--close"
            viewBox="0 0 10 10"
            width="10"
            height="10"
            aria-hidden="true"
          >
            <path d="M2 2l6 6M8 2l-6 6" />
          </svg>
        </button>
      </div>
      <!-- Balance the macOS traffic-light inset so the drag column stays even. -->
      <span v-else class="mac-inset" aria-hidden="true" />
    </div>
  </header>
</template>

<style scoped>
.titlebar {
  display: grid;
  grid-template-columns: minmax(7rem, 1fr) auto minmax(7rem, 1fr);
  align-items: center;
  height: var(--q-titlebar-h);
  min-height: var(--q-titlebar-h);
  padding: 0 var(--q-space-1);
  border-radius: 0;
  border-inline-start: 0;
  border-inline-end: 0;
  border-top: 0;
  user-select: none;
  transition-property: background-color, border-color, backdrop-filter;
  z-index: var(--q-z-bar);
}

.region {
  display: flex;
  align-items: center;
  min-width: 0;
  height: 100%;
}

.region--start {
  justify-content: flex-start;
  gap: 6px;
  padding-inline-start: var(--q-space-2);
  overflow: visible;
}

.region--center {
  justify-content: center;
}

.region--end {
  justify-content: flex-end;
  padding-inline-end: 0;
  /* The Flutter Gap(8) between the environment badge and the controls. */
  gap: 8px;
}

.sidebar-toggle {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--q-muted-foreground);
  width: 1.75rem;
  height: 1.75rem;
  border-radius: var(--q-radius-sm);
  cursor: pointer;
  font-size: 0.9rem;
  line-height: 1;
  flex: 0 0 auto;
}

.sidebar-toggle:hover,
.sidebar-toggle[aria-pressed="true"] {
  background: var(--q-accent);
  color: var(--q-foreground);
}

.brand {
  display: inline-flex;
  align-items: center;
  gap: var(--q-space-2);
  min-width: 0;
  padding-block: 0;
  padding-inline: 2px 4px;
  flex: 0 0 auto;
}

.brand-ico {
  color: var(--q-primary);
}

.title {
  font-size: var(--q-text-sm);
  font-weight: 600;
  letter-spacing: -0.02em;
  color: var(--q-foreground);
}

.controls {
  display: inline-flex;
  align-items: center;
  flex: 0 0 auto;
}

/* Reserved width for system traffic lights (Overlay titlebar on macOS).
   Native lights use window coords; counter-scale so UI zoom does not shrink the gap. */
.mac-inset {
  display: inline-block;
  width: calc(var(--q-mac-traffic-inset) / var(--q-ui-scale, 1));
  height: 1px;
  flex: 0 0 auto;
  pointer-events: none;
}

/* Windows / Linux — Fluent-style caption buttons (min / max / close). */
.controls--caption {
  gap: 0;
  height: 100%;
}

.caption {
  appearance: none;
  width: 46px;
  height: 100%;
  min-height: 32px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--q-muted-foreground);
  cursor: default;
  display: grid;
  place-items: center;
}

/* WindowButtonColors in querya_window_title_bar.dart:68-79 — hover is
   surface@0.85, press borderSubtle@0.55, never a solid accent fill. */
.caption:hover {
  background: color-mix(in srgb, var(--q-surface) 85%, transparent);
  color: var(--q-foreground);
}

.caption:active {
  background: var(--q-border-strong);
}

/* closeButtonColors — close hover floods with destructive, glyph onAccent. */
.caption.close:hover {
  background: var(--q-destructive);
  color: var(--q-primary-foreground);
}

.caption.close:active {
  background: color-mix(in srgb, var(--q-destructive) 85%, transparent);
}

.glyph {
  display: block;
  fill: none;
  stroke: currentColor;
  stroke-width: 1;
  stroke-linecap: round;
}

.glyph--join {
  stroke-linejoin: round;
}

.glyph--close {
  stroke-width: 1.1;
}

/* macOS Overlay: content starts after the system lights. */
.titlebar[data-native-traffic="true"] .region--start {
  padding-inline-start: 0;
}
</style>
