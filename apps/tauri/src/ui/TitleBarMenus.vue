<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref, watch } from "vue";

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
      <div v-if="openMenu === 'file'" class="drop" role="menu">
        <button
          type="button"
          role="menuitem"
          @click="act(() => emit('openSqlite'))"
        >
          Open SQLite File…
        </button>
        <button type="button" role="menuitem" disabled>Open Recent</button>
      </div>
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
      <div v-if="openMenu === 'edit'" class="drop" role="menu">
        <button
          type="button"
          role="menuitem"
          @click="act(() => emit('openPalette'))"
        >
          Command Palette…
        </button>
        <button
          type="button"
          role="menuitem"
          @click="act(() => emit('openQuickSwitcher'))"
        >
          Go to Object…
        </button>
        <button
          type="button"
          role="menuitem"
          data-testid="menu-preferences"
          @click="act(() => emit('openPreferences'))"
        >
          Preferences…
        </button>
      </div>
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
      <div v-if="openMenu === 'view'" class="drop" role="menu">
        <button
          type="button"
          role="menuitem"
          @click="act(() => emit('toggleSidebar'))"
        >
          Toggle Sidebar
        </button>
      </div>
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
      <div v-if="openMenu === 'help'" class="drop" role="menu">
        <button
          type="button"
          role="menuitem"
          @click="act(() => emit('openTour'))"
        >
          Welcome Tour
        </button>
        <button
          type="button"
          role="menuitem"
          @click="act(() => emit('checkUpdates'))"
        >
          Check for Updates…
        </button>
        <button
          type="button"
          role="menuitem"
          @click="act(() => emit('openAbout'))"
        >
          About Querya
        </button>
      </div>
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

.top {
  appearance: none;
  border: 0;
  background: transparent;
  height: 22px;
  padding: 0 8px;
  border-radius: 4px;
  font: inherit;
  font-size: 12px;
  color: var(--q-foreground);
  cursor: default;
}

.top:hover,
.top[aria-expanded="true"] {
  background: var(--q-accent);
}

.drop {
  position: absolute;
  top: calc(100% - 2px);
  left: 0;
  z-index: 50;
  min-width: 220px;
  padding: 4px;
  border-radius: var(--q-radius-control);
  background: var(--q-surface);
  border: 1px solid var(--q-border);
  box-shadow: 0 10px 28px color-mix(in srgb, #000 40%, transparent);
}

.drop button {
  appearance: none;
  border: 0;
  background: transparent;
  width: 100%;
  text-align: left;
  padding: 6px 10px;
  border-radius: var(--q-radius-sm);
  font: inherit;
  font-size: 12px;
  color: var(--q-foreground);
  cursor: pointer;
}

.drop button:hover:not(:disabled) {
  background: var(--q-accent);
}

.drop button:disabled {
  opacity: 0.4;
  cursor: default;
}
</style>
