<script setup lang="ts">
/**
 * The popup surface every Querya menu shares with the dropdown (#2068,
 * queryaMenuStyle in querya_menu_surface.dart): popover fill, 1px border,
 * control radius and the soft elevation-2 shadow. Positioning stays with
 * the consumer (the titlebar menus anchor under their trigger, the context
 * menu at pointer coordinates); the chrome lives in styles/menu.css.
 */
withDefaults(
  defineProps<{
    /** Inline positioning (left/top/z-index/…) — chrome comes from the class. */
    style?: Record<string, string>;
    ariaLabel?: string;
    /**
     * ARIA role — a popup surface is a menu by default; a consumer whose
     * wrapper already carries `role="menu"` passes `group` so the popup
     * nests exactly one menu container.
     */
    role?: string;
  }>(),
  { style: undefined, ariaLabel: undefined, role: "menu" },
);
</script>

<template>
  <div class="q-menu-surface" :role="role" :aria-label="ariaLabel" :style="style">
    <slot />
  </div>
</template>