<script setup lang="ts">
/**
 * Vue-Flow edge for ERD relations (#2070): the Flutter relation painter's
 * geometry — a muted 1.4px orthogonal route with r8 corners, crow's feet /
 * bars / optional circle at the ends and the dbdiagram-style cardinality
 * labels (erd_relation_painter.dart:73-122). The route is the H-V-H elbow
 * between the two handles; the source end is the referenced card, the
 * target end the foreign-key card.
 */
import { computed } from "vue";
import type { EdgeProps } from "@vue-flow/core";
import {
  crowFoot,
  endLabel,
  optionalCircle,
  oneBar,
  roundedPathD,
  type Pt,
} from "./erdGeometry";

const props = defineProps<
  EdgeProps<{ oneToOne?: boolean; optional?: boolean }>
>();

const ONE_TO_ONE = computed(() => props.data?.oneToOne === true);
const OPTIONAL = computed(() => props.data?.optional === true);

const route = computed<Pt[]>(() => {
  const src: Pt = { x: props.sourceX, y: props.sourceY };
  const tgt: Pt = { x: props.targetX, y: props.targetY };
  const mid = (src.x + tgt.x) / 2;
  return [src, { x: mid, y: src.y }, { x: mid, y: tgt.y }, tgt];
});

const d = computed(() => roundedPathD(route.value));

const strokes = computed<[Pt, Pt][]>(() => {
  const pts = route.value;
  const fkEnd = pts[pts.length - 1]!;
  const fkNext = pts[pts.length - 2]!;
  const refEnd = pts[0]!;
  const refNext = pts[1]!;
  const segs: [Pt, Pt][] = ONE_TO_ONE.value
    ? [oneBar(fkEnd, fkNext)]
    : crowFoot(fkEnd, fkNext);
  if (!OPTIONAL.value) segs.push(oneBar(fkEnd, fkNext, 17));
  segs.push(oneBar(refEnd, refNext));
  return segs;
});

const circle = computed(() =>
  OPTIONAL.value
    ? optionalCircle(
        route.value[route.value.length - 1]!,
        route.value[route.value.length - 2]!,
      )
    : null,
);

const labels = computed(() => {
  const pts = route.value;
  const fkEnd = pts[pts.length - 1]!;
  const fkNext = pts[pts.length - 2]!;
  const refEnd = pts[0]!;
  const refNext = pts[1]!;
  return [
    { at: endLabel(fkEnd, fkNext), text: ONE_TO_ONE.value ? "1" : "*" },
    { at: endLabel(refEnd, refNext), text: "1" },
  ];
});
</script>

<template>
  <g class="erd-edge">
    <path :d="d" />
    <line
      v-for="(seg, i) in strokes"
      :key="i"
      :x1="seg[0].x"
      :y1="seg[0].y"
      :x2="seg[1].x"
      :y2="seg[1].y"
    />
    <circle v-if="circle" :cx="circle.c.x" :cy="circle.c.y" :r="circle.r" />
    <text
      v-for="(label, i) in labels"
      :key="`t${i}`"
      :x="label.at.x"
      :y="label.at.y"
      text-anchor="middle"
      dominant-baseline="middle"
    >
      {{ label.text }}
    </text>
  </g>
</template>

<style scoped>
/* mutedForeground @ 0.85, 1.4px, round caps/joins — the unfocused pass of
   the Flutter painter (erd_relation_painter.dart:79-84). */
.erd-edge {
  stroke: color-mix(in srgb, var(--q-muted-foreground) 85%, transparent);
  stroke-width: 1.4;
  stroke-linecap: round;
  stroke-linejoin: round;
  fill: none;
}

.erd-edge text {
  stroke: none;
  fill: color-mix(in srgb, var(--q-muted-foreground) 85%, transparent);
  font-size: 10px;
}
</style>