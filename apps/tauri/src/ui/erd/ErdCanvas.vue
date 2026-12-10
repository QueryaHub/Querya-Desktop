<script setup lang="ts">
import { computed, markRaw, nextTick, shallowRef, watch } from "vue";
import { VueFlow, useVueFlow } from "@vue-flow/core";
import { Controls } from "@vue-flow/controls";
import type { Edge, EdgeTypesObject, Node } from "@vue-flow/core";
import "@vue-flow/core/dist/style.css";
import "@vue-flow/core/dist/theme-default.css";
import "@vue-flow/controls/dist/style.css";
import type { ErdSchema } from "../../api/connection";
import { useQueryaMotion } from "../../motion";
import ErdEdge from "./ErdEdge.vue";
import ErdTableNode from "./ErdTableNode.vue";
import { schemaToFlow, type ErdTableNodeData } from "./layout";

const props = defineProps<{
  schema: ErdSchema | null;
  loading?: boolean;
  error?: string | null;
}>();

const FLOW_ID = "erd-canvas";
// #2287 G6: shallow — Vue Flow mutates node.position per drag frame; a
// deep ref turned every frame into proxy churn over the whole catalog.
// The flow store drives the transform; these refs carry the data.
const nodes = shallowRef<Node<ErdTableNodeData>[]>([]);
const edges = shallowRef<Edge[]>([]);
const nodeTypes = { erdTable: markRaw(ErdTableNode) };
/* The relation edge is a custom component: the Flutter relation painter's
   route, crow's feet and cardinality labels (#2070). */
const edgeTypes: EdgeTypesObject = { erdEdge: markRaw(ErdEdge) };

const { fitView, onNodesInitialized } = useVueFlow({ id: FLOW_ID });
// The fitView pan duration follows the motion level: 200 full / 100
// reduced / 0 off — a hard-coded 200 ignored the preference (#2147).
const motion = useQueryaMotion();

// #2287 G12: one fitView per schema load. onNodesInitialized and the
// schema watch both race to fit the first paint (and the fit-view-on-init
// prop fit a third time with default padding) — fitOnce dedupes: whichever
// timing fires first wins, later ones no-op for the same schema.
let fittedFor: ErdSchema | null = null;
function fitOnce(schema: ErdSchema | null) {
  if (!schema || fittedFor === schema) return;
  fittedFor = schema;
  void fitView({ padding: 0.15, duration: motion.duration("standard") });
}

onNodesInitialized(() => {
  fitOnce(props.schema);
});

const empty = computed(
  () => !props.loading && !props.error && (props.schema?.tables.length ?? 0) === 0,
);

watch(
  () => props.schema,
  async (schema) => {
    if (!schema) {
      nodes.value = [];
      edges.value = [];
      return;
    }
    const mapped = schemaToFlow(schema);
    nodes.value = mapped.nodes;
    edges.value = mapped.edges;
    await nextTick();
    fitOnce(schema);
  },
  { immediate: true },
);
</script>

<template>
  <div class="erd-canvas" data-testid="erd-canvas">
    <div v-if="loading" class="banner">Loading schema…</div>
    <div v-else-if="error" class="banner err">{{ error }}</div>
    <div v-else-if="empty" class="banner">No tables to diagram.</div>
    <VueFlow
      :id="FLOW_ID"
      v-model:nodes="nodes"
      v-model:edges="edges"
      :node-types="nodeTypes"
      :edge-types="edgeTypes"
      :nodes-draggable="true"
      :nodes-connectable="false"
      :elements-selectable="true"
      :min-zoom="0.2"
      :max-zoom="2"
      :only-render-visible-elements="true"
      class="flow"
    >
      <!-- No dot grid: the Flutter canvas is a plain surface (#2070 — the
           Tauri-only Background pattern had no counterpart). -->
      <Controls position="bottom-left" />
    </VueFlow>
  </div>
</template>

<style scoped>
.erd-canvas {
  position: relative;
  height: 100%;
  min-height: 0;
  background: var(--q-canvas);
}

.flow {
  width: 100%;
  height: 100%;
}

.banner {
  position: absolute;
  z-index: 5;
  top: 12px;
  left: 50%;
  transform: translateX(-50%);
  padding: 6px 12px;
  border-radius: var(--q-radius-sm);
  background: var(--q-surface);
  border: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
  color: var(--q-muted-foreground);
  font-size: var(--q-text-sm);
  pointer-events: none;
}

.banner.err {
  color: var(--q-destructive);
}

:deep(.vue-flow__controls) {
  box-shadow: var(--q-shadow-sm);
  border-radius: var(--q-radius-sm);
  overflow: hidden;
  border: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
}

:deep(.vue-flow__controls-button) {
  background: var(--q-surface);
  border: 0;
  border-bottom: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
  fill: var(--q-foreground);
}

:deep(.vue-flow__edge-path) {
  stroke: var(--q-primary);
}

:deep(.vue-flow__edge-textbg) {
  fill: var(--q-canvas);
}
</style>
