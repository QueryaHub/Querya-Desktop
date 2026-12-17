<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { storeToRefs } from "pinia";
import { useShellNavStore } from "../stores/shellNav";
import { useConnectionsStore } from "../stores/connections";
import { useShellStatusStore } from "../stores/shellStatus";
import {
  dbMysqlObjectDetail,
  dbPostgresObjectDetail,
  type MysqlObjectDetail,
  type PostgresObjectDetail,
} from "../api/connection";
import { QueryaIcon } from "./icons";

const nav = useShellNavStore();
const connections = useConnectionsStore();
const status = useShellStatusStore();
const { selectedObject } = storeToRefs(nav);

const loading = ref(false);
const error = ref<string | null>(null);
/* The PG detail surface carries MySQL routine details too (#2109 —
   Flutter routes MysqlRoutineView through the same workspace pane). */
const detail = ref<PostgresObjectDetail | MysqlObjectDetail | null>(null);

const conn = computed(() => {
  const id = selectedObject.value?.connectionId;
  return id ? (connections.byId.get(id) ?? null) : null;
});

const title = computed(() => {
  const d = detail.value;
  const obj = selectedObject.value;
  if (!d) return obj?.name ?? "Object";
  /* #2109 — mysql_routine_view.dart:128,153: the routine pane title
     leads with the kind word — 'Function · <db>.<routine>' /
     'Procedure · <db>.<routine>'. */
  if (d.kind === "routine") {
    return `${d.routine_type === "function" ? "Function" : "Procedure"} · ${d.schema}.${d.name}`;
  }
  if (d.kind === "function" || d.kind === "sequence" || d.kind === "type") {
    return `${d.schema}.${d.name}`;
  }
  if (d.kind === "index" || d.kind === "trigger") {
    return `${d.schema}.${d.table}.${d.name}`;
  }
  /* #2109 — database-level tool rows: 'Extensions · <database>' /
     'Foreign data · <database>' (postgres_browser_views.dart:599,750). */
  if (d.kind === "extensions") {
    return `Extensions · ${d.database}`;
  }
  if (d.kind === "foreign_data") {
    return `Foreign data · ${d.database}`;
  }
  const schemaFolderLabel: Record<
    "schema_indexes" | "schema_triggers" | "schema_types",
    string
  > = {
    schema_indexes: "Indexes",
    schema_triggers: "Triggers",
    schema_types: "Types",
  };
  return `${d.schema} · ${schemaFolderLabel[d.kind]}`;
});

/* C44: detail loads race when the selection moves fast — a run token
   keeps the newest response and drops the stragglers. */
let loadGen = 0;

async function load() {
  const obj = selectedObject.value;
  const c = conn.value;
  const gen = ++loadGen;
  // #2109: MySQL routine details ride this surface (function/procedure
  // kinds) — the driver decides which detail command answers.
  if (
    !obj?.objectId ||
    !c ||
    c.mock ||
    (c.driver !== "postgres" && c.driver !== "mysql")
  ) {
    if (gen === loadGen) {
      detail.value = null;
      // A superseded run's finally was skipped by its own token — clear
      // the busy state it left behind (#2249 review).
      loading.value = false;
      status.setDone(title.value);
    }
    return;
  }
  loading.value = true;
  error.value = null;
  status.setBusy(`Loading ${obj.name}…`);
  try {
    const detailRes =
      c.driver === "mysql"
        ? await dbMysqlObjectDetail(c.id, obj.objectId)
        : await dbPostgresObjectDetail(c.id, obj.objectId);
    if (gen !== loadGen) return;
    detail.value = detailRes;
    status.setDone(title.value);
  } catch (err) {
    if (gen !== loadGen) return;
    // #2587: a dead tunnel un-marks the row and replaces the driver error.
    const death = await connections.surfaceDriverError(err, c.id);
    // #2587 review: the liveness await can let a newer selection in —
    // the #2577 precedent re-checks the token BEFORE the stale write.
    if (gen !== loadGen) return;
    detail.value = null;
    error.value = death;
    status.setError(death);
  } finally {
    if (gen === loadGen) loading.value = false;
  }
}

watch(
  () => [selectedObject.value?.objectId, selectedObject.value?.connectionId],
  () => {
    void load();
  },
  { immediate: true },
);

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}
</script>

<template>
  <section class="pg-object" data-testid="pg-object-view">
    <header class="head">
      <div class="titles">
        <h2>{{ title }}</h2>
        <p class="sub">{{ selectedObject?.kind }}</p>
      </div>
      <button type="button" class="ghost" @click="nav.clearObject()">
        Back
      </button>
    </header>

    <div v-if="loading" class="state muted">Loading…</div>
    <div v-else-if="error" class="state err">{{ error }}</div>
    <template v-else-if="detail">
      <div v-if="detail.kind === 'function'" class="stack">
        <article
          v-for="(o, i) in detail.overloads"
          :key="i"
          class="card q-glass-card"
        >
          <h3>{{ o.signature }}</h3>
          <pre class="ddl">{{ o.definition }}</pre>
        </article>
      </div>

      <div v-else-if="detail.kind === 'sequence'" class="stack">
        <dl class="meta">
          <div><dt>Last value</dt><dd>{{ detail.last_value }}</dd></div>
          <div><dt>Start</dt><dd>{{ detail.start_value }}</dd></div>
          <div><dt>Min / Max</dt><dd>{{ detail.min_value }} / {{ detail.max_value }}</dd></div>
          <div><dt>Increment</dt><dd>{{ detail.increment_by }}</dd></div>
          <div><dt>Cache</dt><dd>{{ detail.cache_size }}</dd></div>
          <div><dt>Cycle</dt><dd>{{ detail.cycle ? "yes" : "no" }}</dd></div>
        </dl>
        <pre class="ddl">{{ detail.ddl }}</pre>
      </div>

      <div v-else-if="detail.kind === 'index'" class="stack">
        <p class="meta-line">
          Table <strong>{{ detail.table }}</strong>
          · {{ formatBytes(detail.size_bytes) }}
        </p>
        <pre class="ddl">{{ detail.definition }}</pre>
      </div>

      <div v-else-if="detail.kind === 'trigger'" class="stack">
        <p class="meta-line">
          Table <strong>{{ detail.table }}</strong>
        </p>
        <pre class="ddl">{{ detail.definition }}</pre>
      </div>

      <div v-else-if="detail.kind === 'type'" class="stack">
        <p class="meta-line">Kind: <strong>{{ detail.type_kind }}</strong></p>
      </div>

      <!-- #2109: MySQL routine — Flutter MysqlRoutineView parity,
           read-only code view with the ROUTINES type as the pill. -->
      <div v-else-if="detail.kind === 'routine'" class="stack">
        <p class="meta-line">
          <span class="pill">{{ detail.routine_type }}</span>
          {{ detail.schema }}.{{ detail.name }}
        </p>
        <pre class="ddl">{{ detail.definition }}</pre>
      </div>

      <div v-else-if="detail.kind === 'schema_indexes'" class="list">
        <article v-for="(r, i) in detail.rows" :key="i" class="card q-glass-card">
          <h3>{{ r.table_name }}.{{ r.index_name }}</h3>
          <p class="meta-line">{{ formatBytes(r.size_bytes) }}</p>
          <pre class="ddl">{{ r.definition }}</pre>
        </article>
        <p v-if="!detail.rows.length" class="muted">No indexes in this schema.</p>
      </div>

      <div v-else-if="detail.kind === 'schema_triggers'" class="list">
        <article v-for="(r, i) in detail.rows" :key="i" class="card q-glass-card">
          <h3>{{ r.table_name }}.{{ r.trigger_name }}</h3>
          <pre class="ddl">{{ r.definition }}</pre>
        </article>
        <p v-if="!detail.rows.length" class="muted">No triggers in this schema.</p>
      </div>

      <div v-else-if="detail.kind === 'schema_types'" class="list">
        <article v-for="(r, i) in detail.rows" :key="i" class="card row q-glass-card">
          <h3>{{ r.name }}</h3>
          <span class="pill">{{ r.type_kind }}</span>
        </article>
        <p v-if="!detail.rows.length" class="muted">No user types in this schema.</p>
      </div>

      <!-- #2109 — Extensions tool row: a PLAIN row, Flutter parity
           (postgres_browser_views.dart:616-637) — leading extension glyph
           16 primary, mono w600 name, muted lower-case 'v<version>'.
           #2109 review: the bordered card and the uppercasing pill were
           chrome Flutter never paints here. -->
      <div v-else-if="detail.kind === 'extensions'" class="list">
        <article v-for="(r, i) in detail.rows" :key="i" class="ext-row">
          <QueryaIcon class="ext-ico" name="extension" :size="16" />
          <span class="mono-name">{{ r.name }}</span>
          <span class="ext-ver">v{{ r.version }}</span>
        </article>
        <p v-if="!detail.rows.length" class="muted">No extensions installed.</p>
      </div>

      <!-- #2109 — Foreign data tool row: two sections, wrapper rows show
           ' · <handler>' when present, servers read 'server → fdw'
           (postgres_browser_views.dart:768-808). -->
      <div v-else-if="detail.kind === 'foreign_data'" class="list">
        <p class="section-title">Foreign-data wrappers</p>
        <article v-for="(r, i) in detail.fdws" :key="`fdw-${i}`" class="card q-glass-card">
          <p class="mono-line">
            {{ r.name }}{{ r.handler != null ? ` · ${r.handler}` : "" }}
          </p>
        </article>
        <p v-if="!detail.fdws.length" class="muted">
          No foreign-data wrappers.
        </p>
        <p class="section-title">Foreign servers</p>
        <article v-for="(r, i) in detail.servers" :key="`srv-${i}`" class="card q-glass-card">
          <p class="mono-line">{{ r.server_name }} → {{ r.fdw_name }}</p>
        </article>
        <p v-if="!detail.servers.length" class="muted">No foreign servers.</p>
      </div>
    </template>
  </section>
</template>

<style scoped>
.pg-object {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  padding: 16px 20px 24px;
  gap: 12px;
}

.head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.titles h2 {
  margin: 0;
  font-size: 18px;
  font-weight: var(--q-weight-semibold);
}

.sub {
  margin: 2px 0 0;
  font-size: 11px;
  text-transform: uppercase;
  color: var(--q-muted-foreground);
}

.ghost {
  appearance: none;
  /* Kit secondary glass recipe (#2726) — flat-outline retired. */
  border: 1px solid var(--q-border-hairline);
  background: var(--q-glass-bg);
  box-shadow: var(--q-vibrancy-edge);
  color: var(--q-foreground);
  border-radius: var(--q-radius-control);
  padding: 6px 10px;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.ghost:hover {
  background: var(--q-glass-bg-strong);
}

.stack,
.list {
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow: auto;
  min-height: 0;
}

.card {
  border: 1px solid var(--q-border);
  border-radius: var(--q-radius-md);
  padding: var(--q-space-3);
  /* Glass card (#2626): the material rides `.q-glass-card` — the scoped
     fill would outrank the class, so it stays off. */
}

.card.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.card h3 {
  margin: 0 0 8px;
  font-size: 13px;
  font-weight: var(--q-weight-semibold);
}

.card.row h3 {
  margin: 0;
}

.ddl {
  margin: 0;
  padding: 10px 12px;
  border-radius: var(--q-radius-control);
  background: color-mix(in srgb, var(--q-muted) 35%, transparent);
  font-family: var(--q-font-mono);
  font-size: 12px;
  line-height: 1.45;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.meta {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
  gap: 8px 16px;
  margin: 0;
}

.meta dt {
  font-size: 10px;
  text-transform: uppercase;
  color: var(--q-muted-foreground);
}

.meta dd {
  margin: 2px 0 0;
  font-size: 13px;
  font-weight: var(--q-weight-medium);
}

.meta-line {
  margin: 0 0 8px;
  font-size: 12px;
  color: var(--q-muted-foreground);
}

.pill {
  font-size: 11px;
  color: var(--q-muted-foreground);
  text-transform: uppercase;
}

/* #2109 — extension rows: a plain Padding+Row in Flutter
   (postgres_browser_views.dart:616-637) — extension glyph 16 primary,
   mono 12 w600 foreground name (Expanded), muted 'v<version>' xSmall. */
.ext-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 0;
}

.ext-ico {
  flex: 0 0 auto;
  color: var(--q-primary);
}

.mono-name {
  flex: 1;
  min-width: 0;
  font-family: var(--q-font-mono);
  font-size: 12px;
  font-weight: var(--q-weight-semibold);
  color: var(--q-foreground);
}

.ext-ver {
  flex: 0 0 auto;
  font-size: 11px;
  color: var(--q-muted-foreground);
}

/* #2109 — FDW / server rows: mono 12px foreground
   (postgres_browser_views.dart:781-789,812-818). */
.mono-line {
  margin: 0;
  font-family: var(--q-font-mono);
  font-size: 12px;
  color: var(--q-foreground);
}

/* #2109 — FDW section headers: small + semiBold (querya_text small). */
.section-title {
  margin: 4px 0 0;
  font-size: 12px;
  font-weight: var(--q-weight-semibold);
}

.state {
  padding: 24px 0;
  font-size: 13px;
}

.muted {
  color: var(--q-muted-foreground);
}

.err {
  color: var(--q-destructive);
}
</style>
