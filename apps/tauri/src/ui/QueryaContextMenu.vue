<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { QueryaIcon, type QueryaIconName } from "./icons";
import QueryaMenuSurface from "./QueryaMenuSurface.vue";

export type CtxItem = {
  id: string;
  label: string;
  disabled?: boolean;
  /** Leading 16px icon — QueryaMenuItem.leading (querya_menu_surface.dart). */
  icon?: QueryaIconName;
  /** Separator drawn before this item — QueryaMenuDivider. */
  divider?: boolean;
  /** Trailing shortcut hint — the Flutter menus' `.xSmall().muted()`. */
  kbd?: string;
  children?: CtxItem[];
};

const props = defineProps<{
  open: boolean;
  x: number;
  y: number;
  items: CtxItem[];
}>();

const emit = defineEmits<{
  close: [];
  select: [id: string];
}>();

const root = ref<HTMLDivElement | null>(null);
const submenu = ref<string | null>(null);
const subLeft = ref(false);
const pos = ref({ x: 0, y: 0 });
let restoreFocus: HTMLElement | null = null;

const style = computed(() => ({
  /* Physical on purpose: pos.x is a raw clientX cursor coordinate —
     the popover anchors where the pointer is, not an inline edge. */
  left: `${pos.value.x}px`,
  top: `${pos.value.y}px`,
}));

/** The two row lists keyboard navigation walks (C120): the top-level
 * buttons and, when a submenu is open, its children. */
function topLevelButtons(): HTMLElement[] {
  return Array.from(
    root.value?.querySelectorAll<HTMLButtonElement>(
      ".row > button.q-menu-item:not(:disabled)",
    ) ?? [],
  );
}
function subButtons(): HTMLElement[] {
  return Array.from(
    root.value?.querySelectorAll<HTMLButtonElement>(
      ".sub > button.q-menu-item:not(:disabled)",
    ) ?? [],
  );
}
function activeList(): HTMLElement[] {
  const active = document.activeElement as HTMLElement | null;
  const inSub =
    active != null &&
    root.value?.querySelector(".sub")?.contains(active) === true;
  return inSub ? subButtons() : topLevelButtons();
}

/** C121: raw pointer coords can sit against an edge with nothing
 * measuring the result — clamp the popup into the viewport. */
function clampToViewport() {
  const el = root.value;
  if (!el) return;
  const r = el.getBoundingClientRect();
  pos.value = {
    x: Math.min(Math.max(props.x, 8), window.innerWidth - r.width - 8),
    y: Math.min(Math.max(props.y, 8), window.innerHeight - r.height - 8),
  };
}

/** C121: a submenu whose trailing edge leaves the window opens the other
 * way — the trailing edge is the inline END, so the check follows the
 * resolved direction (RTL mirrors: it overflows LEFT and flips right). */
watch(submenu, async (id) => {
  subLeft.value = false;
  if (!id) return;
  await nextTick();
  const sub = root.value?.querySelector<HTMLElement>(".sub");
  if (!sub) return;
  const rect = sub.getBoundingClientRect();
  const rtl =
    getComputedStyle(root.value ?? document.documentElement).direction ===
    "rtl";
  const overflow = rtl
    ? 8 - rect.left
    : rect.right - (window.innerWidth - 8);
  if (overflow > 0) subLeft.value = true;
});

function onSelect(item: CtxItem) {
  if (item.disabled) return;
  if (item.children?.length) {
    submenu.value = submenu.value === item.id ? null : item.id;
    return;
  }
  emit("select", item.id);
  emit("close");
}

function onDocPointer(e: PointerEvent) {
  if (!props.open) return;
  const el = root.value;
  if (el && e.target instanceof Node && el.contains(e.target)) return;
  emit("close");
}

function onKey(e: KeyboardEvent) {
  if (!props.open) return;
  if (e.key === "Escape") {
    e.preventDefault();
    emit("close");
    return;
  }
  // C120: roving focus inside the open menu — arrows walk it, Home/End
  // jump, ArrowRight opens a submenu, ArrowLeft backs out of one.
  const btns = activeList();
  if (!btns.length) return;
  const active = document.activeElement as HTMLElement | null;
  const idx = active ? btns.indexOf(active) : -1;
  switch (e.key) {
    case "ArrowDown":
      e.preventDefault();
      btns[(idx + 1) % btns.length]?.focus();
      break;
    case "ArrowUp":
      e.preventDefault();
      btns[(idx - 1 + btns.length) % btns.length]?.focus();
      break;
    case "Home":
      e.preventDefault();
      btns[0]?.focus();
      break;
    case "End":
      e.preventDefault();
      btns[btns.length - 1]?.focus();
      break;
    case "ArrowRight": {
      const item = btns[idx];
      const id = item?.dataset.ctxId;
      if (id && !submenu.value) {
        submenu.value = id;
        item?.focus();
      }
      break;
    }
    case "ArrowLeft": {
      if (!submenu.value) return;
      const parent = root.value?.querySelector<HTMLElement>(
        `[data-ctx-id="${submenu.value}"]`,
      );
      submenu.value = null;
      parent?.focus();
      break;
    }
  }
}

watch(
  () => props.open,
  async (v) => {
    submenu.value = null;
    if (v) {
      pos.value = { x: props.x, y: props.y };
      restoreFocus =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      await nextTick();
      clampToViewport();
      // C120: the menu is keyboard-operable from the moment it opens.
      topLevelButtons()[0]?.focus();
    } else {
      restoreFocus?.focus();
      restoreFocus = null;
    }
  },
);

onMounted(() => {
  window.addEventListener("pointerdown", onDocPointer, true);
  window.addEventListener("keydown", onKey, true);
});
onUnmounted(() => {
  window.removeEventListener("pointerdown", onDocPointer, true);
  window.removeEventListener("keydown", onKey, true);
});
</script>

<template>
  <Teleport to="body">
  <Transition name="q-menu">
  <div
    v-if="open"
    ref="root"
    class="ctx"
    data-testid="querya-context-menu"
    :style="style"
  >
    <!-- The surface carries the single role="menu"; this wrapper only
         positions (nested menu containers confuse AT — #2068 review). -->
    <QueryaMenuSurface>
    <template v-for="item in items" :key="item.id">
      <div v-if="item.divider" class="q-menu-divider" role="separator" />
      <div class="row">
        <button
          type="button"
          class="q-menu-item"
          role="menuitem"
          :data-ctx-id="item.id"
          :disabled="item.disabled"
          :aria-haspopup="item.children ? 'menu' : undefined"
          :aria-expanded="item.children ? submenu === item.id : undefined"
          @click="onSelect(item)"
          @mouseenter="item.children ? (submenu = item.id) : (submenu = null)"
        >
          <QueryaIcon
            v-if="item.icon"
            class="q-menu-item__icon"
            :name="item.icon"
            :size="16"
          />
          <span class="q-menu-item__label">{{ item.label }}</span>
          <span v-if="item.kbd" class="q-menu-kbd">{{ item.kbd }}</span>
          <QueryaIcon
            v-if="item.children"
            class="caret"
            name="chevronRight"
            :size="12"
          />
        </button>
        <QueryaMenuSurface
          v-if="item.children && submenu === item.id"
          class="sub"
          :class="{ 'sub--left': subLeft }"
        >
          <button
            v-for="child in item.children"
            :key="child.id"
            type="button"
            class="q-menu-item"
            role="menuitem"
            :disabled="child.disabled"
            @click="onSelect(child)"
          >
            <QueryaIcon
              v-if="child.icon"
              class="q-menu-item__icon"
              :name="child.icon"
              :size="16"
            />
            <span class="q-menu-item__label">{{ child.label }}</span>
            <span v-if="child.kbd" class="q-menu-kbd">{{ child.kbd }}</span>
          </button>
        </QueryaMenuSurface>
      </div>
    </template>
    </QueryaMenuSurface>
  </div>
  </Transition>
  </Teleport>
</template>

<style scoped>
/* Positioning only — the chrome (popover fill, border, radius, e2@12%
   shadow) and the rows come from QueryaMenuSurface / styles/menu.css
   (#2068). */
.ctx {
  position: fixed;
  z-index: var(--q-z-menu);
  min-width: 168px;
}

.row {
  position: relative;
}

.caret {
  color: var(--q-muted-foreground);
  font-size: 10px;
}

.sub {
  position: absolute;
  inset-inline-start: calc(100% - 4px);
  top: -4px;
  min-width: 160px;
}

/* C121: near the right edge the submenu opens leftward instead. */
.sub--left {
  inset-inline-start: auto;
  inset-inline-end: calc(100% - 4px);
}
</style>
