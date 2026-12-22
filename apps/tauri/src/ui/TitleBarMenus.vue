<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import QueryaMenuSurface from "./QueryaMenuSurface.vue";
import { QueryaIcon } from "./icons";
import { modKey } from "../preferences/shortcutsCatalog";
import { useConnectionsStore } from "../stores/connections";
import { useShellNavStore } from "../stores/shellNav";
import {
  ENVIRONMENT_OPTIONS,
  type ConnectionEnvironment,
} from "../api/environment";

/** Shortcut hints, mirroring the Flutter menus' trailing
 * `Text(…).xSmall().muted()` hints (querya_window_title_bar.dart:159-189). */
const KBD = {
  palette: `${modKey}+P`,
  goto: `${modKey}+K`,
  preferences: `${modKey}+,`,
  sidebar: `${modKey}+B`,
} as const;

const emit = defineEmits<{
  openSqlite: [];
  openPreferences: [];
  openPalette: [];
  openQuickSwitcher: [];
  toggleSidebar: [];
  openTour: [];
  openAbout: [];
  checkUpdates: [];
  /** #2691: the Help log items — Flutter `log_actions.dart` parity
   * (open the persistent log's folder / copy the diagnostics report). */
  openLogsFolder: [];
  copyDiagnostics: [];
  /** #2105: the Connection menu — the dialog opens and the environment
   * tag write ride the app's handlers (the menu is the tag's write
   * path; the badge/tint surfaces read it back). */
  newConnection: [];
  newConnectionFromUrl: [];
  setEnvironment: [environment: ConnectionEnvironment | null];
  disconnect: [];
}>();

type MenuId = "file" | "edit" | "view" | "connection" | "help" | null;

const TOP_IDS: Exclude<MenuId, null>[] = [
  "file",
  "edit",
  "view",
  "connection",
  "help",
];

const nav = useShellNavStore();
const connections = useConnectionsStore();

/** #2105: the selected connection — the environment items tag IT, and the
 * check marks its current tag. */
const activeConn = computed(() => {
  const id = nav.selectedConnectionId;
  return id ? (connections.byId.get(id) ?? null) : null;
});
const activeEnvironment = computed(
  () => activeConn.value?.environment ?? null,
);

const openMenu = ref<MenuId>(null);

/** Roving focus: opening a menu focuses its first enabled item (#2142). */
watch(openMenu, async (id) => {
  if (!id) return;
  await nextTick();
  document
    .querySelector<HTMLElement>(
      "[data-menubar] .drop [role='menuitem']:not([disabled])",
    )
    ?.focus();
});

function toggle(id: Exclude<MenuId, null>) {
  openMenu.value = openMenu.value === id ? null : id;
}

function close(restoreFocus = false) {
  const id = openMenu.value;
  openMenu.value = null;
  if (!restoreFocus || !id) return;
  // Menu-bar pattern: Escape/act returns focus to the top button that
  // opened the menu instead of dropping it on <body> (#2142 review).
  const tops = document.querySelectorAll<HTMLElement>(
    "[data-menubar] button.top",
  );
  const topIdx = TOP_IDS.indexOf(id);
  if (topIdx >= 0) tops[topIdx]?.focus();
}

function act(fn: () => void) {
  close(true);
  fn();
}

function onDoc(e: PointerEvent) {
  if (!openMenu.value) return;
  const t = e.target;
  if (t instanceof Element && t.closest("[data-menubar]")) return;
  close();
}

function menuItems(): HTMLElement[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>(
      "[data-menubar] .drop [role='menuitem']",
    ),
  ).filter((el) => !el.hasAttribute("disabled"));
}

function onKey(e: KeyboardEvent) {
  if (e.key === "Escape") {
    close(true);
    return;
  }
  if (!openMenu.value) return;
  const items = menuItems();
  const active = document.activeElement as HTMLElement | null;
  const idx = active ? items.indexOf(active) : -1;
  const topIdx = TOP_IDS.indexOf(openMenu.value);
  switch (e.key) {
    case "ArrowDown":
      if (!items.length) return;
      e.preventDefault();
      // Focus outside the item list (e.g. the top button): start from
      // the first item instead of wrapping past the end (#2142 review).
      items[idx < 0 ? 0 : (idx + 1) % items.length]!.focus();
      break;
    case "ArrowUp":
      if (!items.length) return;
      e.preventDefault();
      items[idx < 0 ? items.length - 1 : (idx - 1 + items.length) % items.length]!.focus();
      break;
    case "ArrowRight":
      // Menu-bar pattern: move to the next top-level menu.
      e.preventDefault();
      openMenu.value = TOP_IDS[(topIdx + 1) % TOP_IDS.length]!;
      break;
    case "ArrowLeft":
      e.preventDefault();
      openMenu.value = TOP_IDS[(topIdx - 1 + TOP_IDS.length) % TOP_IDS.length]!;
      break;
    case "Home":
      if (!items.length) return;
      e.preventDefault();
      items[0]!.focus();
      break;
    case "End":
      if (!items.length) return;
      e.preventDefault();
      items[items.length - 1]!.focus();
      break;
  }
}

onMounted(() => {
  window.addEventListener("pointerdown", onDoc, true);
  window.addEventListener("keydown", onKey, true);
});
onUnmounted(() => {
  window.removeEventListener("pointerdown", onDoc, true);
  window.removeEventListener("keydown", onKey, true);
});
</script>

<template>
  <nav class="menubar" data-menubar data-testid="title-menubar" data-no-drag>
    <div class="slot">
      <button
        type="button"
        class="top"
        aria-haspopup="menu"
        :aria-expanded="openMenu === 'file'"
        @click="toggle('file')"
      >
        File
      </button>
      <Transition name="q-menu">
      <QueryaMenuSurface v-if="openMenu === 'file'" class="drop">
        <button
          type="button"
          class="q-menu-item"
          role="menuitem"
          @click="act(() => emit('openSqlite'))"
        >
          <span class="q-menu-item__label">Open SQLite File…</span>
        </button>
        <button type="button" class="q-menu-item" role="menuitem" disabled>
          <span class="q-menu-item__label">Open Recent</span>
        </button>
      </QueryaMenuSurface>
      </Transition>
    </div>

    <div class="slot">
      <button
        type="button"
        class="top"
        aria-haspopup="menu"
        :aria-expanded="openMenu === 'edit'"
        @click="toggle('edit')"
      >
        Edit
      </button>
      <Transition name="q-menu">
      <QueryaMenuSurface v-if="openMenu === 'edit'" class="drop">
        <button
          type="button"
          class="q-menu-item"
          role="menuitem"
          @click="act(() => emit('openPalette'))"
        >
          <span class="q-menu-item__label">Command Palette…</span>
          <span class="q-menu-kbd">{{ KBD.palette }}</span>
        </button>
        <button
          type="button"
          class="q-menu-item"
          role="menuitem"
          data-testid="menu-preferences"
          @click="act(() => emit('openPreferences'))"
        >
          <span class="q-menu-item__label">Preferences…</span>
          <span class="q-menu-kbd">{{ KBD.preferences }}</span>
        </button>
      </QueryaMenuSurface>
      </Transition>
    </div>

    <div class="slot">
      <button
        type="button"
        class="top"
        aria-haspopup="menu"
        :aria-expanded="openMenu === 'view'"
        @click="toggle('view')"
      >
        View
      </button>
      <Transition name="q-menu">
      <QueryaMenuSurface v-if="openMenu === 'view'" class="drop">
        <button
          type="button"
          class="q-menu-item"
          role="menuitem"
          @click="act(() => emit('openQuickSwitcher'))"
        >
          <span class="q-menu-item__label">Go to Object…</span>
          <span class="q-menu-kbd">{{ KBD.goto }}</span>
        </button>
        <button
          type="button"
          class="q-menu-item"
          role="menuitem"
          @click="act(() => emit('toggleSidebar'))"
        >
          <span class="q-menu-item__label">Toggle Sidebar</span>
          <span class="q-menu-kbd">{{ KBD.sidebar }}</span>
        </button>
      </QueryaMenuSurface>
      </Transition>
    </div>

    <div class="slot">
      <button
        type="button"
        class="top"
        aria-haspopup="menu"
        :aria-expanded="openMenu === 'connection'"
        @click="toggle('connection')"
      >
        Connection
      </button>
      <Transition name="q-menu">
      <QueryaMenuSurface v-if="openMenu === 'connection'" class="drop">
        <button
          type="button"
          class="q-menu-item"
          role="menuitem"
          @click="act(() => emit('newConnection'))"
        >
          <span class="q-menu-item__label">New Database Connection</span>
        </button>
        <button
          type="button"
          class="q-menu-item"
          role="menuitem"
          @click="act(() => emit('newConnectionFromUrl'))"
        >
          <span class="q-menu-item__label">New Connection from URL</span>
        </button>
        <div class="q-menu-divider" role="separator" />
        <!-- #2105: the environment tag list — a pick tags the selected
             connection (the store persists it); the trailing check marks
             its current tag (the Flutter Read-only check shape,
             querya_window_title_bar.dart:378-390 — trailing, so the
             labels stay aligned with the other menus' items). "None"
             untagged. -->
        <button
          type="button"
          class="q-menu-item"
          role="menuitem"
          data-testid="menu-env-none"
          :disabled="!activeConn"
          @click="act(() => emit('setEnvironment', null))"
        >
          <span class="q-menu-item__label">None</span>
          <QueryaIcon
            v-if="activeConn && activeEnvironment == null"
            class="q-menu-check"
            name="checkCircle"
            :size="16"
          />
        </button>
        <button
          v-for="option in ENVIRONMENT_OPTIONS"
          :key="option.value"
          type="button"
          class="q-menu-item"
          role="menuitem"
          :data-testid="`menu-env-${option.value}`"
          :disabled="!activeConn"
          @click="act(() => emit('setEnvironment', option.value))"
        >
          <span class="q-menu-item__label">{{ option.label }}</span>
          <QueryaIcon
            v-if="activeEnvironment === option.value"
            class="q-menu-check"
            name="checkCircle"
            :size="16"
          />
        </button>
        <div class="q-menu-divider" role="separator" />
        <!-- #2105 review round: the mock-row guard lives in the STORE —
             `disconnect` marks a demo row disconnected instead of
             removing it, so this item needs no special case and every
             surface shares the semantics. -->
        <button
          type="button"
          class="q-menu-item"
          role="menuitem"
          :disabled="!activeConn"
          @click="act(() => emit('disconnect'))"
        >
          <span class="q-menu-item__label">Disconnect</span>
        </button>
      </QueryaMenuSurface>
      </Transition>
    </div>

    <div class="slot">
      <button
        type="button"
        class="top"
        aria-haspopup="menu"
        :aria-expanded="openMenu === 'help'"
        @click="toggle('help')"
      >
        Help
      </button>
      <Transition name="q-menu">
      <QueryaMenuSurface v-if="openMenu === 'help'" class="drop">
        <button
          type="button"
          class="q-menu-item"
          role="menuitem"
          @click="act(() => emit('openTour'))"
        >
          <span class="q-menu-item__label">Welcome Tour</span>
        </button>
        <button
          type="button"
          class="q-menu-item"
          role="menuitem"
          @click="act(() => emit('checkUpdates'))"
        >
          <span class="q-menu-item__label">Check for Updates…</span>
        </button>
        <button
          type="button"
          class="q-menu-item"
          role="menuitem"
          @click="act(() => emit('openAbout'))"
        >
          <span class="q-menu-item__label">About Querya</span>
        </button>
        <div class="q-menu-divider" role="separator" />
        <!-- #2691: the log items — same Help menu shape as Flutter
             (querya_window_title_bar.dart: Open Logs Folder, Copy Diagnostics). -->
        <button
          type="button"
          class="q-menu-item"
          role="menuitem"
          data-testid="menu-open-logs-folder"
          @click="act(() => emit('openLogsFolder'))"
        >
          <span class="q-menu-item__label">Open Logs Folder</span>
        </button>
        <button
          type="button"
          class="q-menu-item"
          role="menuitem"
          data-testid="menu-copy-diagnostics"
          @click="act(() => emit('copyDiagnostics'))"
        >
          <span class="q-menu-item__label">Copy Diagnostics</span>
        </button>
      </QueryaMenuSurface>
      </Transition>
    </div>
  </nav>
</template>

<style scoped>
.menubar {
  display: inline-flex;
  align-items: center;
  gap: 0;
  height: 100%;
}

.slot {
  position: relative;
  height: 100%;
  display: flex;
  align-items: center;
}

/* SubmenuButton.styleFrom in querya_menu_bar.dart: h26 rows, 12px w500,
   accent@0.14 hover on radius 4 — not a solid accent fill. */
.top {
  appearance: none;
  border: 0;
  background: transparent;
  height: 26px;
  padding: 0 8px;
  border-radius: var(--q-radius-sm);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  color: var(--q-foreground);
  cursor: default;
}

.top:hover,
.top[aria-expanded="true"] {
  background: color-mix(in srgb, var(--q-accent) 14%, transparent);
}

/* Positioning only — the chrome (surface fill, border, radius, e2@12%
   shadow) comes from QueryaMenuSurface / styles/menu.css (#2068). */
.drop {
  position: absolute;
  top: calc(100% - 2px);
  inset-inline-start: 0;
  z-index: var(--q-z-drop);
  min-width: 220px;
}

/* #2105: the environment check rides the trailing hint slot — the
   label's flex:1 already pushes it right; the rule pins its size. */
.q-menu-check {
  flex: 0 0 auto;
  margin-inline-start: auto;
}
</style>
