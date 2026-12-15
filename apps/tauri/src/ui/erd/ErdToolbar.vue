<script setup lang="ts">
/**
 * The row above the ERD canvas (#2094 — erd_toolbar.dart parity for the
 * two buttons the Tauri canvas lacks): Auto layout, which re-runs the
 * layered layout, and the Export menu (erd_export_menu.dart entries).
 * Both are off while there is no diagram.
 */
import { onMounted, onUnmounted, ref } from "vue";
import QueryaButton from "../QueryaButton.vue";
import QueryaMenuSurface from "../QueryaMenuSurface.vue";
import type { ErdExportAction } from "./erdActions";

defineProps<{ ready: boolean }>();
const emit = defineEmits<{
  autoLayout: [];
  exportAction: [action: ErdExportAction];
}>();

const open = ref(false);

const ITEMS: ReadonlyArray<{ action: ErdExportAction; label: string }> = [
  { action: "mermaid", label: "Mermaid (.mmd)" },
  { action: "svg", label: "SVG" },
  { action: "png", label: "PNG" },
  { action: "pdfA4", label: "PDF (A4)" },
  { action: "pdfA3", label: "PDF (A3)" },
  { action: "dbml", label: "DBML (.dbml)" },
  { action: "copyDbml", label: "Copy DBML" },
  { action: "copyMermaid", label: "Copy Mermaid" },
];

function act(action: ErdExportAction) {
  open.value = false;
  emit("exportAction", action);
}

/** Click outside closes the menu (the TitleBarMenus pattern). */
function onDoc(e: PointerEvent) {
  if (!open.value) return;
  const t = e.target;
  if (t instanceof Element && t.closest("[data-erd-export]")) return;
  open.value = false;
}

onMounted(() => document.addEventListener("pointerdown", onDoc));
onUnmounted(() => document.removeEventListener("pointerdown", onDoc));
</script>

<template>
  <div class="erd-toolbar" data-testid="erd-toolbar">
    <QueryaButton
      size="sm"
      :disabled="!ready"
      title="Arrange the tables again (undoes manual moves)"
      data-testid="erd-auto-layout"
      @click="emit('autoLayout')"
    >
      Auto layout
    </QueryaButton>
    <span data-erd-export class="export-wrap">
      <QueryaButton
        size="sm"
        :disabled="!ready"
        aria-haspopup="menu"
        :aria-expanded="open"
        title="Export the diagram"
        data-testid="erd-export"
        @click="open = !open"
      >
        Export
      </QueryaButton>
      <QueryaMenuSurface v-if="open" class="drop">
        <button
          v-for="item in ITEMS"
          :key="item.action"
          type="button"
          class="q-menu-item"
          role="menuitem"
          :data-testid="`erd-export-${item.action}`"
          @click="act(item.action)"
        >
          <span class="q-menu-item__label">{{ item.label }}</span>
        </button>
      </QueryaMenuSurface>
    </span>
  </div>
</template>

<style scoped>
.erd-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
  padding: 6px 8px;
  border-bottom: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
  background: var(--q-surface);
}

.export-wrap {
  position: relative;
}

.drop {
  position: absolute;
  z-index: 30;
  top: calc(100% + 4px);
  left: 0;
  min-width: 190px;
}
</style>