<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import QueryaMenuSurface from "./QueryaMenuSurface.vue";
import { modKey } from "../preferences/shortcutsCatalog";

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
}>();

type MenuId = "file" | "edit" | "view" | "help" | null;

const TOP_IDS: Exclude<MenuId, null>[] = ["file", "edit", "view", "help"];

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
          @click="act(() => emit('openQuickSwitcher'))"
        >
          <span class="q-menu-item__label">Go to Object…</span>
          <span class="q-menu-kbd">{{ KBD.goto }}</span>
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
      <QueryaMenuSurface v-if="openMenu === 'view'" class="drop">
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
      </QueryaMenuSurface>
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
  border-radius: 4px;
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
  left: 0;
  z-index: 50;
  min-width: 220px;
}
</style>
