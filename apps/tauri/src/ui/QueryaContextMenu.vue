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

const style = computed(() => ({
  left: `${props.x}px`,
  top: `${props.y}px`,
}));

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
  }
}

watch(
  () => props.open,
  async (v) => {
    submenu.value = null;
    if (v) await nextTick();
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
</template>

<style scoped>
/* Positioning only — the chrome (popover fill, border, radius, e2@12%
   shadow) and the rows come from QueryaMenuSurface / styles/menu.css
   (#2068). */
.ctx {
  position: fixed;
  z-index: 1000;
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
  left: calc(100% - 4px);
  top: -4px;
  min-width: 160px;
}
</style>
