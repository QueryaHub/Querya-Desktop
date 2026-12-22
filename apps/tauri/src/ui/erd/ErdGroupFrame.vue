<script setup lang="ts">
/**
 * A group's frame on the canvas (#2093 — erd_group_frame.dart parity):
 * a tinted box that takes no pointer, and its title, which drags the whole
 * group and carries the group's menu. The frame geometry is the node's own
 * position + size (layout.ts frameOf); this component only draws and forwards
 * the title's gestures through the node data's callbacks.
 */
import { computed } from "vue";
import type { NodeProps } from "@vue-flow/core";
import { QueryaIcon } from "../icons";
import { chartPalette } from "../../charts/toEchartsOption";
import { HEADER_SLOTS, type ErdSlot } from "./erdModel";
import type { ErdGroupNodeData } from "./layout";

const props = defineProps<NodeProps<ErdGroupNodeData>>();

const group = computed(() => props.data.group);
const isSchema = computed(() => props.data.isSchema);
const palette = chartPalette();

/** The slot's palette colour; the frame tint and the title read it. */
const color = computed(() => {
  const idx = HEADER_SLOTS.indexOf(group.value.color as ErdSlot);
  return (idx >= 0 ? palette[idx] : palette[0]) ?? "var(--q-primary)";
});

// ---- Title drag: the canvas moves the members by the screen deltas -------

let dragging = false;
let lastX = 0;
let lastY = 0;

function onTitleDown(e: PointerEvent) {
  if (isSchema.value || !props.data.onTitleDrag) return;
  dragging = true;
  lastX = e.clientX;
  lastY = e.clientY;
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  props.data.onTitleDragStart?.();
}
function onTitleMove(e: PointerEvent) {
  if (!dragging) return;
  props.data.onTitleDrag?.(e.clientX - lastX, e.clientY - lastY);
  lastX = e.clientX;
  lastY = e.clientY;
}
function onTitleUp(e: PointerEvent) {
  if (!dragging) return;
  dragging = false;
  (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
  props.data.onTitleDragEnd?.();
}
function onTitleMenu(e: MouseEvent) {
  e.preventDefault();
  props.data.onTitleMenu?.(e.clientX, e.clientY);
}
</script>

<template>
  <div class="erd-group-frame" data-testid="erd-group-frame">
    <div class="frame" :style="{ borderColor: `color-mix(in srgb, ${color} 55%, transparent)`, background: `color-mix(in srgb, ${color} 5%, transparent)` }" />
    <div
      class="title"
      :class="{ schema: isSchema }"
      :style="{ color, width: 'calc(100% - 20px)' }"
      data-testid="erd-group-title"
      @pointerdown="onTitleDown"
      @pointermove="onTitleMove"
      @pointerup="onTitleUp"
      @pointercancel="onTitleUp"
      @contextmenu="onTitleMenu"
    >
      <QueryaIcon
        :name="isSchema ? 'erdSchemaGlyph' : 'folderOpen'"
        :size="13"
        aria-hidden="true"
      />
      <span class="name">{{ group.name }}</span>
      <QueryaIcon
        v-if="group.note"
        name="erdGroupNote"
        :size="12"
        :title="group.note"
        aria-hidden="true"
      />
    </div>
  </div>
</template>

<style scoped>
.erd-group-frame {
  position: relative;
  width: 100%;
  height: 100%;
}

/* The tinted box takes no pointer — the cards under it stay clickable. */
.frame {
  position: absolute;
  inset: 0;
  border-radius: var(--q-radius-md);
  border: 1px solid;
  pointer-events: none;
}

.title {
  position: absolute;
  inset-inline-start: 10px;
  top: 3px;
  inset-inline-end: 10px;
  display: flex;
  align-items: center;
  gap: 5px;
  height: 18px;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  cursor: grab;
  user-select: none;
  /* Only the title (and the note icon) take the pointer. */
  overflow: hidden;
}

.title:active {
  cursor: grabbing;
}

.title .name {
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>