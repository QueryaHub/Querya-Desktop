<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from "vue";
import { useWorkspaceStore } from "../stores/workspace";
import { useQueryaMotion } from "../motion";
import { useSlidingPill } from "./slidingPill";

const workspace = useWorkspaceStore();
const motion = useQueryaMotion();

const tabsEl = ref<HTMLElement | null>(null);
const pillEl = ref<HTMLElement | null>(null);

/* Sliding pill indicator (#2072): spring when Full, duration cubic under
   Reduced, snap when Off — the Flutter indicator's motion culture
   (querya_tab_strip.dart). */
const { glide } = useSlidingPill(
  pillEl,
  () => motion.level.value,
  () => motion.duration("fast"),
);

function measurePill() {
  const active = tabsEl.value?.querySelector<HTMLElement>(
    '[role="tab"][aria-selected="true"]',
  );
  if (!active) return null;
  return { left: active.offsetLeft, width: active.offsetWidth };
}
function syncPill() {
  glide(measurePill());
}

let pillRo: ResizeObserver | null = null;
onMounted(() => {
  syncPill();
  pillRo = new ResizeObserver(syncPill);
  if (tabsEl.value) pillRo.observe(tabsEl.value);
});
onBeforeUnmount(() => pillRo?.disconnect());
watch(
  () => [workspace.activeId, workspace.tabs.length],
  () => {
    void nextTick(syncPill);
  },
);

const stripStyle = computed(() => ({
  transitionDuration: `${motion.duration("fast")}ms`,
  transitionTimingFunction: motion.easing("standard"),
}));

async function onClose(id: string) {
  // Unsaved-changes guard (#2076); the promise resolves with the tab that
  // takes over (closeTab's fallback, workspace.ts).
  const landed = await workspace.requestClose(id);
  if (landed == null) return;
  await nextTick();
  // #2471: closing the focused tab drops focus to <body> — keyboard users
  // lose their place in the strip. Only restore when focus actually left
  // the tabs (a background-tab close keeps it where it was).
  const el = document.activeElement;
  if (el && tabsEl.value?.contains(el)) return;
  tabsEl.value
    ?.querySelector<HTMLElement>(`[data-testid="tab-${CSS.escape(landed)}"]`)
    ?.focus();
}

/**
 * Roving-tabindex keyboard pattern for the tablist (#2146): the strip is
 * one Tab stop (the active tab), arrows walk it and move the selection
 * with focus, Home/End jump to the ends.
 */
function onTabKey(e: KeyboardEvent, id: string) {
  const tabs = workspace.tabs;
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx < 0) return;
  let next: number | null = null;
  if (e.key === "ArrowRight") next = (idx + 1) % tabs.length;
  else if (e.key === "ArrowLeft") next = (idx - 1 + tabs.length) % tabs.length;
  else if (e.key === "Home") next = 0;
  else if (e.key === "End") next = tabs.length - 1;
  if (next === null) return;
  e.preventDefault();
  const target = tabs[next]!;
  workspace.activate(target.id);
  void nextTick(() => {
    tabsEl.value
      ?.querySelector<HTMLElement>(
        `[data-testid="tab-${CSS.escape(target.id)}"]`,
      )
      ?.focus();
  });
}
</script>

<template>
  <div class="tabstrip q-glass-bar" data-testid="tab-strip" :style="stripStyle">
    <div ref="tabsEl" class="tabs" role="tablist" aria-label="Workspace tabs">
      <span ref="pillEl" class="q-tab-pill" aria-hidden="true" />
      <div v-for="tab in workspace.tabs" :key="tab.id" class="tab-wrap">
        <button
          type="button"
          class="tab"
          role="tab"
          :aria-selected="tab.id === workspace.activeId"
          :tabindex="tab.id === workspace.activeId ? 0 : -1"
          :class="{ active: tab.id === workspace.activeId }"
          :data-testid="`tab-${tab.id}`"
          @click="workspace.activate(tab.id)"
          @keydown="onTabKey($event, tab.id)"
        >
          <span
            v-if="workspace.isDirty(tab.id)"
            class="dirty"
            aria-label="Unsaved changes"
            data-testid="tab-dirty"
            >●</span
          >
          <span class="title">{{ tab.title }}</span>
        </button>
        <!-- Sibling of the tab button, not nested inside it (#2146): a
             real <button> so Enter/Space work natively, the × glyph gets
             a 24px hit target, and the tab's accessible name stays the
             tab title. Only the active tab's close is in the Tab order —
             arrows + Tab cover the strip. -->
        <button
          type="button"
          class="close"
          :tabindex="tab.id === workspace.activeId ? 0 : -1"
          :aria-label="`Close ${tab.title}`"
          data-testid="tab-close"
          @click="onClose(tab.id)"
        >
          ×
        </button>
      </div>
    </div>
    <button
      type="button"
      class="add"
      data-testid="tab-add"
      aria-label="New tab"
      @click="workspace.addTab()"
    >
      +
    </button>
  </div>
</template>

<style scoped>
.tabstrip {
  display: flex;
  align-items: stretch;
  gap: var(--q-space-1);
  min-height: 36px;
  padding: var(--q-space-1) var(--q-space-2) 0;
  border-bottom: 1px solid var(--q-glass-border);
  /* Glass chrome (#2612 wave 1) — material rides `.q-glass-bar`
     (--q-glass-* tokens + backdrop fallback). */
  transition-property: background-color, border-color;
}

.tabs {
  position: relative;
  display: flex;
  align-items: stretch;
  gap: 2px;
  min-width: 0;
  overflow-x: auto;
  flex: 1;
}

/* The tab button + its close cross share one wrapper (#2146). */
.tab-wrap {
  display: inline-flex;
  align-items: stretch;
  flex: 0 1 auto;
  min-width: 0;
}

.tab {
  appearance: none;
  position: relative;
  /* #2767: the absolutely-positioned .q-tab-pill paints over in-flow
     content — lift the button (and its label) above the pill, mirroring
     .q-tab-btn in tabs.css. */
  z-index: 1;
  border: 1px solid transparent;
  border-bottom: 0;
  background: transparent;
  color: var(--q-muted-foreground);
  font: inherit;
  font-size: var(--q-text-sm);
  padding-block: 0.35rem 0.45rem;
  padding-inline: 0.75rem 0.55rem;
  border-radius: var(--q-radius-md) var(--q-radius-md) 0 0;
  display: inline-flex;
  align-items: center;
  gap: var(--q-space-2);
  cursor: pointer;
  max-width: 12rem;
  transition:
    background-color var(--q-motion-fast) var(--q-motion-ease),
    color var(--q-motion-fast) var(--q-motion-ease);
}

.tab:hover {
  background: var(--q-accent);
  color: var(--q-foreground);
}

/* The sliding pill paints the selected background; the label only
   changes weight and tone (querya_tab_strip.dart:373-382). */
.tab.active {
  font-weight: 600;
  color: var(--q-foreground);
}

.title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dirty {
  flex: none;
  font-size: 0.5rem;
  line-height: 1;
  color: var(--q-primary);
}

.close {
  appearance: none;
  display: grid;
  place-items: center;
  /* 24px hit-target floor (#2146) — the × glyph keeps its size inside
     the larger box. */
  width: 24px;
  height: 24px;
  align-self: center;
  flex: 0 0 auto;
  border: 0;
  border-radius: var(--q-radius-sm);
  background: transparent;
  color: inherit;
  font: inherit;
  opacity: 0.55;
  font-size: 0.95rem;
  line-height: 1;
  cursor: pointer;
}

.close:hover {
  /* Kit ghost hover (#2726): foreground@8%, not the solid accent. */
  opacity: 1;
  background: color-mix(in srgb, var(--q-foreground) 8%, transparent);
}

.close:focus-visible {
  outline: var(--q-focus-ring);
  outline-offset: 1px;
  opacity: 1;
}

.add {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--q-muted-foreground);
  width: 2rem;
  border-radius: var(--q-radius-sm);
  cursor: pointer;
  font-size: 1.1rem;
  margin-bottom: 2px;
}

.add:hover {
  background: var(--q-accent);
  color: var(--q-foreground);
}
</style>
