<script setup lang="ts">
import { ref, watch, shallowRef, computed } from "vue";
import { dbErdSchema, type ErdSchema } from "../../api/connection";
import { useConnectionsStore } from "../../stores/connections";
import { demoErdSchema } from "../../mock/demoCatalog";
import ErdCanvas from "./ErdCanvas.vue";

const props = defineProps<{
  connectionId: string;
  /** When set, load only FK neighbourhood (depth hops). */
  focus?: string | null;
  /** #2702: the schema the focused node lives in — disambiguates a bare
   * focus name that exists in several schemas (PG). */
  focusSchema?: string | null;
  depth?: number;
  /** Offline demo connection — no IPC. */
  mock?: boolean;
  schema?: string | null;
  /** #2109: the focused object's tree id — routes the catalog load to
   * that object's PG database. Absent (ConnectionHome's workspace ERD) →
   * the connection's own database. */
  objectId?: string | null;
  /** #2094: the export save dialog's default name (`<database>-erd`). */
  fileStem?: string | null;
}>();

// #2587: the row's tunnel-death surface — a mock row short-circuits
// inside surfaceTunnelDeath, and an absent row fails open to formatConnectionError.
const connections = useConnectionsStore();

// #2287 G6: the catalog is replaced wholesale, never mutated in place —
// a deep ref would proxy the whole schema (every column read through the
// proxy trap) before ErdCanvas even sees it.
const catalog = shallowRef<ErdSchema | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);

/** Where the diagram's layout persists (#2093): one `erd_layouts` row per
 * connection + scope. The demo connection has no store, and a neighbourhood
 * view is the table's own diagram — Flutter `_persists` parity. The scope
 * names the database and the schema the diagram is limited to. */
const layoutKey = computed(() => {
  if (props.mock || props.focus != null) return null;
  const scope = [props.schema ?? "", props.objectId ?? ""].join("|");
  return { connectionId: props.connectionId, scope };
});

/* C44 pattern (#2249 review), shared with PgObjectView/ConnectionHome:
 * the catalog load races when the selection moves fast — #2109 added the
 * objectId prop to the watch, so database switches race too. One token:
 * the newest run writes, stragglers drop, and a superseded run's finally
 * cannot clear the busy flag a newer run just raised. */
let loadGen = 0;

async function load() {
  const gen = ++loadGen;
  loading.value = true;
  error.value = null;
  try {
    if (props.mock) {
      // Synchronous demo path — no await, so the token cannot move.
      catalog.value = demoErdSchema({
        focus: props.focus ?? null,
        depth: props.depth ?? 1,
      });
      return;
    }
    const res = await dbErdSchema(props.connectionId, {
      schema: props.schema ?? null,
      focus: props.focus ?? null,
      focusSchema: props.focusSchema ?? null,
      depth: props.focus ? (props.depth ?? 1) : null,
      objectId: props.objectId ?? null,
    });
    if (gen !== loadGen) return;
    catalog.value = res;
  } catch (err) {
    if (gen !== loadGen) return;
    // #2587: a dead tunnel un-marks the row and replaces the driver error.
    const death = await connections.surfaceDriverError(
      err,
      props.connectionId,
    );
    // #2587 review: the liveness await can let a newer selection in —
    // the #2577 precedent re-checks the token BEFORE the stale write.
    if (gen !== loadGen) return;
    catalog.value = null;
    error.value = death;
  } finally {
    if (gen === loadGen) loading.value = false;
  }
}

watch(
  () =>
    [
      props.connectionId,
      props.focus,
      props.depth,
      props.mock,
      props.schema,
      props.objectId,
    ] as const,
  () => {
    void load();
  },
  { immediate: true },
);

defineExpose({ reload: load });
</script>

<template>
  <div class="erd-view" data-testid="erd-view">
    <ErdCanvas
      :schema="catalog"
      :loading="loading"
      :error="error"
      :file-stem="props.fileStem ?? undefined"
      :layout-key="layoutKey"
    />
  </div>
</template>

<style scoped>
.erd-view {
  height: 100%;
  min-height: 0;
}
</style>
