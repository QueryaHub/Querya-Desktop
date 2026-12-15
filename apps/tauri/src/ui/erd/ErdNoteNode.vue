<script setup lang="ts">
/**
 * A sticky note on the canvas (#2093 — erd_note_card.dart parity):
 * Markdown-light text (`**bold**`, `- ` lists), an optional palette tint,
 * and a resize corner. The node drag is Vue Flow's own; the resize handle
 * and the menu forward through the node data's callbacks, so this component
 * stays a view.
 */
import { computed } from "vue";
import type { NodeProps } from "@vue-flow/core";
import { chartPalette } from "../../charts/toEchartsOption";
import { HEADER_SLOTS, parseErdNote, type ErdSlot } from "./erdModel";
import type { ErdNoteNodeData } from "./layout";

const props = defineProps<NodeProps<ErdNoteNodeData>>();

const note = computed(() => props.data.note);
const lines = computed(() => parseErdNote(note.value.text));
const palette = chartPalette();

/** Tint of a coloured note over the card: the slot @ 0.10 (the neutral
 * note keeps the card surface, `_noteTint` in erd_view.dart). */
const background = computed(() => {
  const slot = note.value.color;
  if (slot == null) return "var(--q-card)";
  const idx = HEADER_SLOTS.indexOf(slot as ErdSlot);
  const color = ((idx >= 0 ? palette[idx] : palette[0]) ??
    "var(--q-primary)") as string;
  return `color-mix(in srgb, ${color} 10%, var(--q-card))`;
});

let resizing = false;
let lastX = 0;
let lastY = 0;

function onResizeDown(e: PointerEvent) {
  resizing = true;
  lastX = e.clientX;
  lastY = e.clientY;
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  props.data.onResizeStart?.();
}
function onResizeMove(e: PointerEvent) {
  if (!resizing) return;
  props.data.onResize?.(e.clientX - lastX, e.clientY - lastY);
  lastX = e.clientX;
  lastY = e.clientY;
}
function onResizeUp(e: PointerEvent) {
  if (!resizing) return;
  resizing = false;
  (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
  props.data.onResizeEnd?.();
}
function onMenu(e: MouseEvent) {
  e.preventDefault();
  props.data.onMenu?.(e.clientX, e.clientY);
}
</script>

<template>
  <div
    class="erd-note"
    :style="{ background }"
    data-testid="erd-note"
    @contextmenu="onMenu"
  >
    <div class="body">
      <div v-for="(line, i) in lines" :key="i" class="line">
        <span v-if="line.bullet" class="bullet" aria-hidden="true">•</span>
        <span class="text">
          <template v-for="(run, j) in line.runs" :key="j">
            <strong v-if="run.bold">{{ run.text }}</strong>
            <template v-else>{{ run.text }}</template>
          </template>
        </span>
      </div>
    </div>
    <span
      class="resize"
      data-testid="erd-note-resize"
      aria-hidden="true"
      @pointerdown.stop="onResizeDown"
      @pointermove="onResizeMove"
      @pointerup="onResizeUp"
      @pointercancel="onResizeUp"
    />
  </div>
</template>

<style scoped>
.erd-note {
  position: relative;
  width: 100%;
  height: 100%;
  border: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100% + 30%),
      transparent
    );
  border-radius: var(--q-radius-md);
  box-shadow: var(--q-shadow-sm);
  color: var(--q-card-foreground);
  overflow: hidden;
  cursor: grab;
}

.body {
  padding: 8px 10px;
  font-size: 12px;
  line-height: 1.45;
  overflow: hidden;
  height: 100%;
}

.line {
  display: flex;
  gap: 4px;
}

.bullet {
  flex: 0 0 auto;
}

.text {
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.resize {
  position: absolute;
  right: 0;
  bottom: 0;
  width: 14px;
  height: 14px;
  cursor: nwse-resize;
  /* The visible corner grip. */
  background: linear-gradient(
    135deg,
    transparent 50%,
    color-mix(
      in srgb,
      var(--q-muted-foreground) calc(var(--q-hairline-alpha) * 100% + 30%),
      transparent
    ) 50%
  );
}
</style>