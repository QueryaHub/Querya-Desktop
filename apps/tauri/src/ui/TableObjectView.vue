<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from "vue";
import { storeToRefs } from "pinia";
import { useShellNavStore } from "../stores/shellNav";
import { useConnectionsStore } from "../stores/connections";
import { useQueryResultStore } from "../stores/queryResult";
import { useGridStagingStore } from "../stores/gridStaging";
import { useShellStatusStore } from "../stores/shellStatus";
import { findDemoObject } from "../mock/demoCatalog";
import { dbExecuteQuery } from "../api/query";
import {
  dbDescribeObject,
  dbListColumns,
  dbObjectDdl,
  formatConnectionError,
} from "../api/connection";
import ResultViewPane from "./ResultViewPane.vue";
import DdlDialog from "./DdlDialog.vue";
import QueryaButton from "./QueryaButton.vue";
import { sqlIdent } from "./sqlIdent";
import { QueryaIcon } from "./icons";
// vue-flow + dagre load only for the relations view (#2048).
const ErdView = defineAsyncComponent(() => import("./erd/ErdView.vue"));

const nav = useShellNavStore();
const connections = useConnectionsStore();
const query = useQueryResultStore();
const staging = useGridStagingStore();
const status = useShellStatusStore();
const { selectedObject, objectTab } = storeToRefs(nav);
const { columns, running, error, rowCount } = storeToRefs(query);

const conn = computed(() => {
  const id = selectedObject.value?.connectionId;
  return id ? (connections.byId.get(id) ?? null) : null;
});

/* #2104: the DDL dialog (Flutter sqlite_table_view `_showDdlDialog`
   parity) — the header button fetches the object's CREATE text and opens
   the viewer. Only the SQL drivers have a DDL source; the demo catalog
   has none. */
const ddlOpen = ref(false);
const ddlLoading = ref(false);
const ddlText = ref<string | null>(null);

const canShowDdl = computed(() => {
  const c = conn.value;
  const obj = selectedObject.value;
  return Boolean(
    c &&
      obj?.objectId &&
      !c.mock &&
      (c.driver === "sqlite" ||
        c.driver === "postgres" ||
        c.driver === "mysql"),
  );
});

const ddlTitle = computed(() => {
  const kind = selectedObject.value?.kind;
  const label =
    kind === "view"
      ? "View DDL"
      : kind === "materialized_view"
        ? "Materialized view DDL"
        : "Table DDL";
  return `${label} · ${selectedObject.value?.name ?? ""}`;
});

async function openDdl() {
  const c = conn.value;
  const objectId = selectedObject.value?.objectId;
  const connectionId = c?.id;
  if (!c || !objectId || ddlLoading.value) return;
  ddlLoading.value = true;
  try {
    const ddl = await dbObjectDdl(c.id, objectId);
    // A selection that moved on mid-fetch owns its own DDL (#2033 pattern)
    // — the stale text must not open under the new object's title. Both
    // segments matter: two connections can carry the SAME object id
    // (`sqlite:table:main:users` on two files).
    const moved =
      selectedObject.value?.objectId !== objectId ||
      selectedObject.value?.connectionId !== connectionId;
    if (moved) return;
    ddlText.value = ddl;
    ddlOpen.value = true;
  } catch (err) {
    status.setError(formatConnectionError(err));
  } finally {
    ddlLoading.value = false;
  }
}

async function resolvePrimaryKeys(
  connectionId: string,
  tableName: string,
  objectId?: string,
): Promise<string[]> {
  // No catch here (#2130): a failed describe/list propagates to
  // loadTableData's handler, so the status bar names the real cause
  // instead of the toolbar blaming a missing primary key. A genuinely
  // PK-less schema still resolves to [] and keeps that wording.
  if (objectId) {
    const schema = await dbDescribeObject(connectionId, objectId);
    return schema.primary_keys ?? [];
  }
  const schema = await dbListColumns(connectionId, tableName);
  return schema.primary_keys ?? [];
}

async function loadTableData() {
  const obj = selectedObject.value;
  const c = conn.value;
  if (!obj || !c) return;

  query.reset();
  // This load's run token (#2033): reset() bumped `generation`, so a newer
  // selection invalidates every await continuation below.
  const gen = query.generation;
  staging.setTarget(null);

  if (c.mock) {
    const demo = findDemoObject(obj.name);
    if (!demo) {
      query.setSnapshot({ columns: [], rows: [] });
      status.setDone(`No mock data for ${obj.name}`);
      return;
    }
    const pks = demo.columns
      .filter((col) => col.name === "id")
      .map((col) => col.name);
    staging.setTarget({
      connectionId: c.id,
      tableName: obj.name,
      schema: obj.schema ?? null,
      // #2109: the demo catalog has no tree id — the mock apply path
      // keeps the connection's main pool.
      objectId: null,
      primaryKeys: pks,
    });
    query.setSnapshot({
      columns: demo.columns.map((col) => col.name),
      rows: demo.rows,
      message: `${demo.rows.length} rows · demo`,
    });
    return;
  }

  query.running = true;
  status.setBusy(`Loading ${obj.name}…`);
  try {
    const pks = await resolvePrimaryKeys(c.id, obj.name, obj.objectId);
    if (query.generation !== gen) return; // a newer table took over (#2033)
    staging.setTarget({
      connectionId: c.id,
      tableName: obj.name,
      schema: obj.schema ?? null,
      // #2109: apply routes through the object's database (a sibling PG
      // database's table must not stage against the main pool).
      objectId: obj.objectId ?? null,
      primaryKeys: pks,
    });
    const ident = (s: string) => sqlIdent(c.driver, s);
    const sql =
      (c.driver === "postgres" || c.driver === "mysql") && obj.schema
        ? `SELECT * FROM ${ident(obj.schema)}.${ident(obj.name)} LIMIT 200`
        : `SELECT * FROM ${ident(obj.name)} LIMIT 200`;
    // #2109: the object id routes the preview to the selected database's
    // pool — without it a sibling-database table would query the
    // connection's own database and fail.
    await dbExecuteQuery(c.id, sql, query.guardFeed(gen), {
      objectId: obj.objectId ?? null,
    });
    if (query.generation !== gen) return; // stale stream finished late (#2033)
    status.setDone(
      `${query.rowCount} rows · ${query.columns.length} cols`,
      { rows: query.rowCount, cols: query.columns.length, durationMs: query.elapsedMs },
    );
  } catch (err) {
    if (query.generation !== gen) return; // stale failure (#2033)
    status.setError(formatConnectionError(err));
  } finally {
    if (query.generation === gen) query.running = false;
  }
}

function onStagingApplied() {
  void loadTableData();
}

watch(
  () =>
    [
      selectedObject.value?.name,
      selectedObject.value?.connectionId,
      objectTab.value,
    ] as const,
  () => {
    if (objectTab.value === "data") void loadTableData();
  },
  { immediate: true },
);
</script>

<template>
  <div
    v-if="selectedObject"
    class="table-view"
    data-testid="table-object-view"
  >
    <header class="chrome">
      <button type="button" class="back" aria-label="Back" @click="nav.clearObject()">
        <QueryaIcon name="arrowLeft" :size="16" />
      </button>
      <div class="titles">
        <h1>{{ selectedObject.name }}</h1>
        <p class="sub">
          {{ conn?.name }} · {{ selectedObject.kind }}
          <span v-if="conn?.mock" class="badge">demo</span>
        </p>
      </div>
      <QueryaButton
        v-if="canShowDdl"
        variant="secondary"
        size="sm"
        :loading="ddlLoading"
        :disabled="ddlLoading"
        data-testid="object-ddl-button"
        @click="openDdl"
      >
        DDL
      </QueryaButton>
      <div class="strip" role="tablist" aria-label="Table object sections">
        <button
          type="button"
          class="tab"
          role="tab"
          :aria-selected="objectTab === 'data'"
          :class="{ active: objectTab === 'data' }"
          data-testid="object-tab-data"
          @click="nav.objectTab = 'data'"
        >
          Data
        </button>
        <button
          type="button"
          class="tab"
          role="tab"
          :aria-selected="objectTab === 'relations'"
          :class="{ active: objectTab === 'relations' }"
          data-testid="object-tab-relations"
          @click="nav.objectTab = 'relations'"
        >
          Relations
        </button>
      </div>
    </header>

    <div v-if="objectTab === 'data'" class="data-pane">
      <div class="meta">
        <template v-if="running">Loading…</template>
        <template v-else-if="error">{{ error }}</template>
        <template v-else>
          {{ rowCount }} rows
          <template v-if="columns.length"> · {{ columns.length }} cols</template>
        </template>
      </div>
      <div v-if="!error && columns.length" class="grid-host">
        <ResultViewPane @applied="onStagingApplied" />
      </div>
      <p v-else-if="!running && !error" class="empty">No rows</p>
    </div>

    <div v-else class="relations" data-testid="object-relations">
      <ErdView
        v-if="conn"
        :connection-id="conn.id"
        :focus="selectedObject.name"
        :depth="1"
        :mock="!!conn.mock"
        :schema="selectedObject.schema"
        :object-id="selectedObject.objectId ?? null"
      />
    </div>

    <DdlDialog
      :open="ddlOpen"
      :title="ddlTitle"
      :ddl="ddlText"
      @close="ddlOpen = false"
    />
  </div>
</template>

<style scoped>
.table-view {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.chrome {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  border-bottom: 1px solid
    color-mix(
      in srgb,
      var(--q-border) calc(var(--q-hairline-alpha) * 100%),
      transparent
    );
  background: var(--q-sidebar-bg);
}

.back {
  appearance: none;
  border: 0;
  background: transparent;
  width: 28px;
  height: 28px;
  border-radius: var(--q-radius-sm);
  color: var(--q-muted-foreground);
  cursor: pointer;
  font-size: 14px;
}

.back:hover {
  background: var(--q-accent);
  color: var(--q-foreground);
}

.titles {
  flex: 1;
  min-width: 0;
}

.titles h1 {
  margin: 0;
  font-size: 14px;
  font-weight: 650;
}

.sub {
  margin: 2px 0 0;
  font-size: 11px;
  color: var(--q-muted-foreground);
  font-family: var(--q-font-mono);
}

.badge {
  margin-left: 6px;
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--q-primary) 22%, transparent);
  color: var(--q-primary);
  font-weight: 700;
}

.strip {
  display: flex;
  gap: 2px;
}

.tab {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--q-muted-foreground);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  padding: 6px 10px;
  border-radius: var(--q-radius-control);
  cursor: pointer;
}

.tab.active {
  color: var(--q-foreground);
  background: color-mix(in srgb, var(--q-primary) 16%, transparent);
}

.data-pane {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 8px 10px 10px;
}

.meta {
  font-size: 11px;
  color: var(--q-muted-foreground);
  font-family: var(--q-font-mono);
  margin-bottom: 6px;
}

.grid-host {
  flex: 1;
  min-height: 0;
}

.relations {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
</style>
