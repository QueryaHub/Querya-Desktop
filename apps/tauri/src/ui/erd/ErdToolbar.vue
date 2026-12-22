<script setup lang="ts">
/**
 * The row above the diagram (#2093 + #2094 — erd_toolbar.dart parity):
 * the detail level, the views menu, the sticky-note and group actions, the
 * hidden-tables way out, and #2477's Auto layout + Export menu. The
 * buttons that need a diagram are off without one.
 */
import { computed, onMounted, onUnmounted, ref } from "vue";
import QueryaButton from "../QueryaButton.vue";
import QueryaIcon from "../icons/QueryaIcon.vue";
import QueryaMenuSurface from "../QueryaMenuSurface.vue";
import { ERD_DETAILS, type ErdDetail, type ErdSavedViewDoc } from "./erdModel";
import type { ErdExportAction } from "./erdActions";

const props = defineProps<{
  /** Whether there is a diagram to act on. */
  ready: boolean;
  detail: ErdDetail;
  markedCount: number;
  hiddenCount: number;
  views: ErdSavedViewDoc[];
  activeViewId: string | null;
  /** Views need a layout store — off where the diagram does not persist. */
  canManageViews: boolean;
}>();

const emit = defineEmits<{
  detail: [detail: ErdDetail];
  showAll: [];
  switchView: [id: string | null];
  newView: [];
  renameView: [];
  deleteView: [];
  addNote: [];
  groupMarked: [];
  showHidden: [];
  openSearch: [];
  /** #2094: the Auto layout re-run and the export flows. */
  autoLayout: [];
  exportAction: [action: ErdExportAction];
}>();

/** [name] cut to 28 characters with an ellipsis (ErdViewsMenu.shortName). */
function shortName(name: string): string {
  return name.length <= 28 ? name : `${name.slice(0, 27)}…`;
}

/** The dynamic labels — QueryaButton's `label` prop, not its slot: a stable
 * slot is cached and the button text would go stale (#2093). */
const activeViewLabel = computed(() => {
  // Both props are read unconditionally: with an empty views list a
  // `find` callback never runs, so reading the id only inside it would
  // leave the computed untracked and stale (#2093).
  const id = props.activeViewId;
  const active = props.views.find((v) => v.id === id);
  return active == null ? "All tables" : shortName(active.name);
});

const groupLabel = computed(() => {
  const n = props.markedCount;
  return `Group ${n} ${n === 1 ? "table" : "tables"}`;
});

const hiddenLabel = computed(() => `Show ${props.hiddenCount} hidden`);

// ---- The views dropdown -----------------------------------------------------

const viewsOpen = ref(false);

function pick(value: string) {
  viewsOpen.value = false;
  if (value === "all") emit("showAll");
  else if (value === "new") emit("newView");
  else if (value === "rename") emit("renameView");
  else if (value === "delete") emit("deleteView");
  else if (value.startsWith("view:")) emit("switchView", value.slice(5));
}

/** Click outside closes the menus (the TitleBarMenus pattern). */
function onDoc(e: PointerEvent) {
  const t = e.target;
  const inside = (selector: string) =>
    t instanceof Element && t.closest(selector) != null;
  if (viewsOpen.value && !inside("[data-erd-views]")) viewsOpen.value = false;
  if (exportOpen.value && !inside("[data-erd-export]")) exportOpen.value = false;
}
onMounted(() => document.addEventListener("pointerdown", onDoc));
onUnmounted(() => document.removeEventListener("pointerdown", onDoc));

// ---- The export menu (#2094 — erd_export_menu.dart entries) ----------------

const exportOpen = ref(false);

const EXPORT_ITEMS: ReadonlyArray<{
  action: ErdExportAction;
  label: string;
}> = [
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
  exportOpen.value = false;
  emit("exportAction", action);
}

const detailLabels: Record<ErdDetail, string> = {
  names: "Names",
  keys: "Keys",
  all: "All",
};
</script>

<template>
  <div class="erd-toolbar q-glass-bar" data-testid="erd-toolbar">
    <!-- Detail level for every card; a card collapsed by hand stays
         collapsed (#1278 parity). -->
    <div
      class="detail"
      role="tablist"
      aria-label="Table detail level"
      data-testid="erd-detail"
      :class="{ inert: !ready }"
    >
      <QueryaButton
        v-for="d in ERD_DETAILS"
        :key="d"
        size="sm"
        :active="detail === d"
        :disabled="!ready"
        :data-testid="`erd-detail-${d}`"
        @click="emit('detail', d)"
      >
        {{ detailLabels[d] }}
      </QueryaButton>
    </div>

    <span v-if="canManageViews" data-erd-views class="views-wrap">
      <QueryaButton
        size="sm"
        :disabled="!ready"
        aria-haspopup="menu"
        :aria-expanded="viewsOpen"
        title="The saved views of this diagram"
        :label="activeViewLabel"
        data-testid="erd-views"
        @click="viewsOpen = !viewsOpen"
      >
        <QueryaIcon name="erdViews" :size="14" aria-hidden="true" />
      </QueryaButton>
      <QueryaMenuSurface v-if="viewsOpen" class="drop">
        <button
          type="button"
          class="q-menu-item"
          role="menuitemradio"
          :aria-checked="activeViewId == null"
          data-testid="erd-views-all"
          @click="pick('all')"
        >
          <span class="q-menu-item__label">All tables</span>
        </button>
        <button
          v-for="v in views"
          :key="v.id"
          type="button"
          class="q-menu-item"
          role="menuitemradio"
          :aria-checked="v.id === activeViewId"
          :data-testid="`erd-views-${v.id}`"
          @click="pick(`view:${v.id}`)"
        >
          <span class="q-menu-item__label"
            >{{ shortName(v.name) }} ({{ v.tables.length }})</span
          >
        </button>
        <button
          type="button"
          class="q-menu-item"
          role="menuitem"
          data-testid="erd-views-new"
          @click="pick('new')"
        >
          <QueryaIcon
            name="erdViewAdd"
            :size="14"
            class="q-menu-item__icon"
            aria-hidden="true"
          />
          <span class="q-menu-item__label">Save as new view…</span>
        </button>
        <template v-if="activeViewId != null">
          <button
            type="button"
            class="q-menu-item"
            role="menuitem"
            data-testid="erd-views-rename"
            @click="pick('rename')"
          >
            <QueryaIcon
              name="erdViewEdit"
              :size="14"
              class="q-menu-item__icon"
              aria-hidden="true"
            />
            <span class="q-menu-item__label">Rename view…</span>
          </button>
          <button
            type="button"
            class="q-menu-item"
            role="menuitem"
            data-testid="erd-views-delete"
            @click="pick('delete')"
          >
            <QueryaIcon
              name="erdViewDelete"
              :size="14"
              class="q-menu-item__icon"
              aria-hidden="true"
            />
            <span class="q-menu-item__label">Delete view</span>
          </button>
        </template>
      </QueryaMenuSurface>
    </span>

    <QueryaButton
      size="sm"
      :disabled="!ready"
      title="Find a table (Ctrl/Cmd+F)"
      data-testid="erd-search"
      @click="emit('openSearch')"
    >
      <QueryaIcon name="search" :size="14" aria-hidden="true" />
      Find
    </QueryaButton>

    <QueryaButton
      size="sm"
      :disabled="!ready"
      title="Add a sticky note to the diagram"
      data-testid="erd-add-note"
      @click="emit('addNote')"
    >
      <QueryaIcon name="erdNote" :size="14" aria-hidden="true" />
      Note
    </QueryaButton>

    <QueryaButton
      v-if="markedCount > 0"
      size="sm"
      title="Shift / Ctrl + click marks more tables"
      :label="groupLabel"
      data-testid="erd-group-marked"
      @click="emit('groupMarked')"
    >
      <QueryaIcon name="folderOpen" :size="14" aria-hidden="true" />
    </QueryaButton>

    <QueryaButton
      v-if="hiddenCount > 0"
      size="sm"
      :label="hiddenLabel"
      data-testid="erd-show-hidden"
      @click="emit('showHidden')"
    >
      <QueryaIcon name="erdVisibility" :size="14" aria-hidden="true" />
    </QueryaButton>

    <!-- #2094: Auto layout + the export menu — off without a diagram. -->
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
        :aria-expanded="exportOpen"
        title="Export the diagram"
        data-testid="erd-export"
        @click="exportOpen = !exportOpen"
      >
        Export
      </QueryaButton>
      <QueryaMenuSurface v-if="exportOpen" class="drop">
        <button
          v-for="item in EXPORT_ITEMS"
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
/* Glass chrome (#2624): the material rides `.q-glass-bar`; the scoped
   box keeps only the layout/border. */
.erd-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
  padding: 6px 8px;
  border-bottom: 1px solid var(--q-border-hairline);
  /* #2624 review: backdrop-filter turns the bar into a stacking context,
     and the later `.erd-canvas` sibling (position:relative) would paint
     over it — trapping `.drop`'s z-index inside the bar. A positioned
     toolbar with a local z paints above the canvas; 1 stays within the
     #2726 component-local literal band (1–5). */
  position: relative;
  z-index: 1;
}

.detail {
  display: flex;
  gap: 2px;
}

.detail.inert {
  opacity: 0.5;
  pointer-events: none;
}

.views-wrap,
.export-wrap {
  position: relative;
}

.drop {
  position: absolute;
  z-index: var(--q-z-drop);
  top: calc(100% + 4px);
  inset-inline-start: 0;
  min-width: 190px;
}
</style>