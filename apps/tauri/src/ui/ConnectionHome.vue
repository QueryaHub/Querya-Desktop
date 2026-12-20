<script setup lang="ts">
import {
  computed,
  defineAsyncComponent,
  onMounted,
  onUnmounted,
  ref,
  watch,
} from "vue";
import { storeToRefs } from "pinia";
import {
  dbMysqlOverview,
  dbPostgresOverview,
  dbSqliteOverview,
  formatConnectionError,
  type MySqlOverview,
  type PostgresOverview,
  type SqliteOverview,
} from "../api/connection";
import { useConnectionsStore } from "../stores/connections";
import { useShellNavStore } from "../stores/shellNav";
import { useObjectTreeStore, type TreeUiNode } from "../stores/objectTree";
import { formatBytes, formatPagesValue } from "../lib/format";
import { useRedisDbStore } from "../stores/redisDb";
import { useWorkspaceStore } from "../stores/workspace";
import QueryaButton from "./QueryaButton.vue";
// #2612 wave 2b: the home strip re-seats on the kit GlassTabs — the strip
// keeps its house layout (`.strip` flex + hairline) and the kit renders
// the tablist/panels inside it. Async: the bitoflab vue entry's CSS sheet
// rides the strip's own chunk, not the boot chunk.
const HomeTabStrip = defineAsyncComponent(
  () => import("./HomeTabStrip.vue"),
);
import "./glass/glassShowcase.css";
// CodeMirror / driver panes load on demand — the home surface must not
// carry them in the initial chunk (#2048).
const SqlWorkspace = defineAsyncComponent(
  () => import("./SqlWorkspace.vue"),
);
import TabStrip from "./TabStrip.vue";
const RedisBrowserView = defineAsyncComponent(
  () => import("./RedisBrowserView.vue"),
);
const MongoBrowserView = defineAsyncComponent(
  () => import("./MongoBrowserView.vue"),
);
import { QueryaIcon } from "./icons";
import { anyTrapOpen } from "./useFocusTrap";
// vue-flow + dagre load only when the ERD tab opens (#2273 — the #2048
// pattern; TableObjectView.vue already asyncs the same component).
const ErdView = defineAsyncComponent(() => import("./erd/ErdView.vue"));

const connections = useConnectionsStore();
const nav = useShellNavStore();
const tree = useObjectTreeStore();
const redisDb = useRedisDbStore();
const workspace = useWorkspaceStore();
const { homeTab, selectedConnectionId } = storeToRefs(nav);

const conn = computed(() =>
  selectedConnectionId.value
    ? (connections.byId.get(selectedConnectionId.value) ?? null)
    : null,
);

/** Narrowed SQL-server variant for the info chips (#2118 union). The
 * extension variant's open driver id defeats literal narrowing — the
 * `in` exclusion restores it (#2448). */
const serverConn = computed(() => {
  const c = conn.value;
  return c &&
    !("extensionId" in c) &&
    (c.driver === "postgres" || c.driver === "mysql")
    ? c
    : null;
});

/* #2705: ONE pass over the relations index — the tables and views
   computeds used to filter the same list twice per sweep step. */
const relationChips = computed(() => {
  const tables: TreeUiNode[] = [];
  const views: TreeUiNode[] = [];
  for (const o of tree.relations) {
    if (o.kind === "table") tables.push(o);
    else if (o.kind === "view" || o.kind === "materialized_view") views.push(o);
  }
  return { tables, views };
});
const tables = computed(() => relationChips.value.tables);
const views = computed(() => relationChips.value.views);

/* #2109 review: relationsOf spans every branch — on a multi-root server
   (PG databases / MySQL schemas, #2109) same-named relations are
   ambiguous, so the chips carry the qualifier: the node's database (PG)
   or schema (mysql, whose database field is null). Single-root servers
   render exactly as before. */
const multiRoot = computed(() =>
  selectedConnectionId.value
    ? tree.hasMultipleRootBranches(selectedConnectionId.value)
    : false,
);
function qualifier(o: {
  database?: string | null;
  schema?: string | null;
}): string | null {
  if (!multiRoot.value) return null;
  return o.database ?? o.schema ?? null;
}
function chipTitle(o: {
  name: string;
  database?: string | null;
  schema?: string | null;
}): string {
  const q = qualifier(o);
  return `Open ${q ? `${q}.${o.name}` : o.name}`;
}

const overview = ref<SqliteOverview | null>(null);
/* #2109: the PG/MySQL overview stats — the same generation token
   guards them as the SQLite overview. */
const pgOverview = ref<PostgresOverview | null>(null);
const mysqlOverview = ref<MySqlOverview | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);

function humanDuration(secs: number): string {
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60);
  if (m < 60) return `${m}m ${secs % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/* #2109 — postgres_stats_view.dart:636-642 _hitRatio parity:
   blks_hit/(blks_hit+blks_read) as a percentage, '—' when the total is 0. */
function hitRatio(reads: number, hits: number): string {
  const total = hits + reads;
  if (total === 0) return "—";
  return `${((hits / total) * 100).toFixed(1)}%`;
}


const sizeLabel = computed(() => {
  const info = overview.value;
  if (!info) return "—";
  const disk = info.file_size_bytes ?? 0;
  if (disk > 0) return formatBytes(disk);
  return formatBytes(info.page_count * info.page_size);
});

/* #2805 — the «N pages · X page size» port of flutter's
   formatPagesValue (#2769/#2782): the broken "0 / 0 B" fraction is gone
   and each value carries its own unit. */
const pagesLabel = computed(() => {
  const info = overview.value;
  if (!info) return "—";
  return formatPagesValue(info.page_count, info.page_size);
});

/* C15: a slow overview from the old connection used to land after the
   new one's and render under the wrong header — one token, one writer. */
let overviewGen = 0;

async function loadOverview() {
  const c = conn.value;
  const gen = ++overviewGen;
  pgOverview.value = null;
  mysqlOverview.value = null;
  if (!c) return;
  // #2109: PG/MySQL stats fill the static-chips gap — Flutter's
  // PostgresStatsView / MysqlStatsView carry the server settings and
  // the per-database tables.
  if (c.driver === "postgres" || c.driver === "mysql") {
    if (c.mock) {
      error.value = null;
      loading.value = false;
      return;
    }
    loading.value = true;
    error.value = null;
    try {
      if (c.driver === "postgres") {
        const res = await dbPostgresOverview(c.id);
        if (gen !== overviewGen) return;
        pgOverview.value = res;
      } else {
        const res = await dbMysqlOverview(c.id);
        if (gen !== overviewGen) return;
        mysqlOverview.value = res;
      }
    } catch (err) {
      if (gen !== overviewGen) return;
      error.value = formatConnectionError(err);
    } finally {
      if (gen === overviewGen) loading.value = false;
    }
    return;
  }
  if (c.driver !== "sqlite") {
    overview.value = null;
    error.value = null;
    loading.value = false;
    return;
  }
  if (c.mock) {
    overview.value = {
      version: "demo",
      page_count: 0,
      page_size: 0,
      journal_mode: "—",
      table_count: tables.value.length,
      file_size_bytes: null,
    };
    error.value = null;
    loading.value = false;
    return;
  }
  loading.value = true;
  error.value = null;
  /* Clear the stale chips up front — the template's loading branch
     keys off `loading && !overview` (#2253). */
  overview.value = null;
  try {
    const res = await dbSqliteOverview(c.id);
    if (gen !== overviewGen) return;
    overview.value = res;
  } catch (err) {
    if (gen !== overviewGen) return;
    overview.value = null;
    error.value = formatConnectionError(err);
  } finally {
    if (gen === overviewGen) loading.value = false;
  }
}

const isSqlite = computed(() => conn.value?.driver === "sqlite");
const isRedis = computed(() => conn.value?.driver === "redis");
const isMongo = computed(() => conn.value?.driver === "mongo");
const isNosqlBrowser = computed(() => isRedis.value || isMongo.value);
const driverLabel = computed(() => {
  const d = conn.value?.driver;
  if (d === "sqlite") return "SQLite";
  if (d === "postgres") return "PostgreSQL";
  if (d === "mysql") return "MySQL";
  if (d === "redis") return "Redis";
  if (d === "mongo") return "MongoDB";
  return d ?? "";
});
const endpointLabel = computed(() => {
  const c = conn.value;
  if (!c) return "";
  // `"path" in c` ⇔ the sqlite variant — the extension variant's wide
  // driver string would not narrow the literal comparison (#2448).
  if ("path" in c) return c.path;
  const port =
    c.port ??
    (c.driver === "mysql"
      ? 3306
      : c.driver === "redis"
        ? 6379
        : c.driver === "mongo"
          ? 27017
          : 5432);
  // #2270: for redis the database part is the db the browser targets —
  // the sidebar's pick when there is one, the profile's own db otherwise
  // (the head must not keep showing the profile's db after a pick).
  const database =
    c.driver === "redis"
      ? String(redisDb.selectedDb(c.id, Number(c.database) || 0))
      : c.database;
  return `${c.host ?? "localhost"}:${port}/${database}`;
});

watch(
  selectedConnectionId,
  () => {
    void loadOverview();
  },
  { immediate: true },
);

function openRelation(o: { id: string; name: string; kind: string; schema?: string | null }) {
  if (!conn.value) return;
  if (
    o.kind !== "table" &&
    o.kind !== "view" &&
    o.kind !== "materialized_view"
  )
    return;
  /* #2109 review: no await needed here — the connection is ALREADY
   * selected (this home renders for nav.selectedConnectionId, so
   * connections.select ran and settled before the chips existed); the
   * handler only sets selectedObject, which nothing clears afterwards. */
  nav.selectObject({
    connectionId: conn.value.id,
    name: o.name,
    kind: o.kind,
    objectId: o.id,
    schema: o.schema,
  });
}

// Workspace tab keyboard (#2076, Flutter parity): Ctrl/Cmd+T opens,
// Ctrl/Cmd+W closes through the unsaved-changes guard, Ctrl/Cmd+Tab (Shift
// reverses) cycles. Only while the SQL workspace is on screen.
function onWorkspaceKeydown(e: KeyboardEvent) {
  if (!(e.ctrlKey || e.metaKey) || homeTab.value !== "sql") return;
  // #2543: an open dialog owns the keyboard (App.vue's #2466 rule) —
  // Ctrl+T must not stack a tab behind the scrim and Ctrl+W must not drag
  // the dirty guard from under the open overlay.
  if (anyTrapOpen()) return;
  const key = e.key.toLowerCase();
  if (key === "t") {
    e.preventDefault();
    workspace.addTab();
  } else if (key === "w") {
    e.preventDefault();
    workspace.requestClose(workspace.activeId);
  } else if (e.key === "Tab") {
    const ids = workspace.tabs.map((t) => t.id);
    if (ids.length < 2) return;
    e.preventDefault();
    const cur = ids.indexOf(workspace.activeId);
    const step = e.shiftKey ? -1 : 1;
    workspace.activate(ids[(cur + step + ids.length) % ids.length]);
  }
}

onMounted(() => window.addEventListener("keydown", onWorkspaceKeydown));
onUnmounted(() => window.removeEventListener("keydown", onWorkspaceKeydown));
</script>

<template>
  <div v-if="conn" class="home" data-testid="connection-home">
    <div
      v-if="isRedis"
      class="redis-host"
      data-testid="redis-workspace"
    >
      <header class="redis-head q-glass-bar">
        <h1>{{ conn.name }}</h1>
        <span class="driver-pill">Redis</span>
        <p class="path">{{ endpointLabel }}</p>
      </header>
      <div class="redis-body">
        <RedisBrowserView />
      </div>
    </div>

    <div
      v-else-if="isMongo"
      class="redis-host"
      data-testid="mongo-workspace"
    >
      <header class="redis-head q-glass-bar">
        <h1>{{ conn.name }}</h1>
        <span class="driver-pill">MongoDB</span>
        <p class="path">{{ endpointLabel }}</p>
      </header>
      <div class="redis-body">
        <MongoBrowserView />
      </div>
    </div>

    <div
      v-else
      class="strip q-glass-bar q-glass-kit"
      data-testid="home-strip"
    >
      <HomeTabStrip
        :model-value="homeTab"
        @update:model-value="nav.homeTab = $event"
      />
    </div>

    <div
      v-if="!isNosqlBrowser && homeTab === 'overview'"
      class="overview q-glass-card"
      data-testid="home-overview"
    >
      <header class="head">
        <div class="mark" aria-hidden="true">
          <QueryaIcon name="database" :size="22" />
        </div>
        <div class="titles">
          <div class="title-row">
            <h1>{{ conn.name }}</h1>
            <span class="driver-pill">{{ driverLabel }}</span>
            <span v-if="conn.mock" class="badge">demo</span>
          </div>
          <p class="path">{{ endpointLabel }}</p>
        </div>
        <QueryaButton
          v-if="isSqlite || serverConn"
          variant="secondary"
          size="md"
          :disabled="loading"
          @click="loadOverview"
        >
          Refresh
        </QueryaButton>
      </header>

      <template v-if="serverConn">
        <section class="chips" aria-label="Database info">
          <div class="chip">
            <QueryaIcon class="chip-ico" name="server" :size="16" />
            <div class="chip-body">
              <span class="chip-l">Host</span>
              <span class="chip-v">{{ serverConn.host }}:{{ serverConn.port }}</span>
            </div>
          </div>
          <div class="chip">
            <QueryaIcon class="chip-ico" name="database" :size="16" />
            <div class="chip-body">
              <span class="chip-l">Database</span>
              <span class="chip-v">{{ serverConn.database || "—" }}</span>
            </div>
          </div>
          <div class="chip">
            <QueryaIcon class="chip-ico" name="user" :size="16" />
            <div class="chip-body">
              <span class="chip-l">User</span>
              <span class="chip-v">{{ serverConn.user || "—" }}</span>
            </div>
          </div>
          <div class="chip">
            <QueryaIcon class="chip-ico" name="tableGroup" :size="16" />
            <div class="chip-body">
              <!-- #2109 review: the counts read the LOADED tree — for PG
                   they span every database (the tree's roots are the
                   databases now), MySQL roots are databases and SQLite is
                   single-file, so the chip was already server-wide
                   there. Deliberate: the chip mirrors the sidebar. -->
              <span class="chip-l">Schemas / tables</span>
              <span class="chip-v"
                >{{ tables.length }} table{{
                  tables.length === 1 ? "" : "s"
                }}
                · {{ views.length }} view{{ views.length === 1 ? "" : "s" }}</span
              >
            </div>
          </div>
        </section>

        <!-- #2109 review: the stats fetch gets the same loading
             affordance the SQLite overview has — the header Refresh
             re-runs loadOverview (generation-guarded, #2253). -->
        <p v-if="loading && !pgOverview && !mysqlOverview" class="status">
          Loading database stats…
        </p>

        <!-- #2109: the stats tables — Flutter PostgresStatsView /
             MysqlStatsView parity (the static snapshot; the history
             charts stay Flutter-side for now). -->
        <section v-if="pgOverview" class="stats" aria-label="Postgres stats">
          <h2 class="stats-h">Server</h2>
          <dl class="stats-grid">
            <div><dt>Version</dt><dd>{{ pgOverview.version }}</dd></div>
            <div><dt>Uptime</dt><dd>{{ humanDuration(pgOverview.uptime_seconds) }}</dd></div>
            <div>
              <dt>Backends</dt>
              <dd>{{ pgOverview.backends_active }} active /
                {{ pgOverview.backends_total }} ({{ pgOverview.backends_idle }} idle)</dd>
            </div>
            <div><dt>This database</dt><dd>{{ formatBytes(pgOverview.current_db_size_bytes) }}</dd></div>
            <div><dt>max_connections</dt><dd>{{ pgOverview.max_connections }}</dd></div>
            <div><dt>shared_buffers</dt><dd>{{ pgOverview.shared_buffers }}</dd></div>
            <div><dt>work_mem</dt><dd>{{ pgOverview.work_mem }}</dd></div>
            <div><dt>effective_cache_size</dt><dd>{{ pgOverview.effective_cache_size }}</dd></div>
            <div><dt>data_directory</dt><dd class="wrap">{{ pgOverview.data_directory }}</dd></div>
            <div><dt>listen_addresses</dt><dd>{{ pgOverview.listen_addresses || "—" }}</dd></div>
            <div><dt>server_encoding</dt><dd>{{ pgOverview.server_encoding }}</dd></div>
            <div><dt>timezone</dt><dd>{{ pgOverview.timezone }}</dd></div>
          </dl>
          <h2 class="stats-h">Databases</h2>
          <table class="stats-table">
            <thead>
              <tr>
                <th>Database</th>
                <th>Size</th>
                <th>Backends</th>
                <th>Commits</th>
                <th>Rollbacks</th>
                <th>Blocks r/h</th>
                <th>Tuples r/f/i/u/d</th>
                <th>Hit ratio</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="db in pgOverview.databases" :key="db.name">
                <td>{{ db.name }}</td>
                <td>{{ formatBytes(db.size_bytes) }}</td>
                <td>{{ db.num_backends }}</td>
                <td>{{ db.xact_commit }}</td>
                <td>{{ db.xact_rollback }}</td>
                <td>{{ db.blks_read }} / {{ db.blks_hit }}</td>
                <td class="num">
                  {{ db.tup_returned }} / {{ db.tup_fetched }} /
                  {{ db.tup_inserted }} / {{ db.tup_updated }} /
                  {{ db.tup_deleted }}
                </td>
                <td class="num">{{ hitRatio(db.blks_read, db.blks_hit) }}</td>
              </tr>
            </tbody>
          </table>
        </section>

        <section v-if="mysqlOverview" class="stats" aria-label="MySQL stats">
          <h2 class="stats-h">Server</h2>
          <dl class="stats-grid">
            <div><dt>Version</dt><dd>{{ mysqlOverview.version }}</dd></div>
            <div><dt>Uptime</dt><dd>{{ humanDuration(mysqlOverview.uptime_seconds) }}</dd></div>
            <div>
              <dt>Threads</dt>
              <dd>{{ mysqlOverview.threads_connected }} connected /
                {{ mysqlOverview.threads_running }} running</dd>
            </div>
            <div>
              <dt>Max used connections</dt>
              <dd>{{ mysqlOverview.max_used_connections }} /
                {{ mysqlOverview.max_connections }}</dd>
            </div>
            <div><dt>Questions</dt><dd>{{ mysqlOverview.questions }}</dd></div>
            <div><dt>Slow queries</dt><dd>{{ mysqlOverview.slow_queries }}</dd></div>
            <div><dt>Connections</dt><dd>{{ mysqlOverview.connections }}</dd></div>
            <div><dt>Aborted</dt><dd>{{ mysqlOverview.aborted_connects }}</dd></div>
            <div><dt>Open tables</dt><dd>{{ mysqlOverview.open_tables }}</dd></div>
            <div>
              <dt>Received / sent</dt>
              <dd>{{ formatBytes(mysqlOverview.bytes_received) }} /
                {{ formatBytes(mysqlOverview.bytes_sent) }}</dd>
            </div>
            <div>
              <dt>InnoDB buffer pool</dt>
              <dd>{{ formatBytes(mysqlOverview.innodb_buffer_pool_size) }}</dd>
            </div>
            <div><dt>Character set</dt><dd>{{ mysqlOverview.character_set_server }}</dd></div>
            <!-- #2109 — mysql_stats_view.dart:561-573: the Server card's
                 Collation and Port rows. -->
            <div><dt>Collation</dt><dd>{{ mysqlOverview.collation_server }}</dd></div>
            <div><dt>Port</dt><dd>{{ mysqlOverview.port }}</dd></div>
            <div><dt>Datadir</dt><dd class="wrap">{{ mysqlOverview.datadir }}</dd></div>
          </dl>
          <h2 class="stats-h">Schemas</h2>
          <table class="stats-table">
            <thead>
              <tr>
                <th>Schema</th>
                <th>Size</th>
                <th>Tables</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="s in mysqlOverview.schemas" :key="s.name">
                <td>{{ s.name }}</td>
                <td>{{ formatBytes(s.size_bytes) }}</td>
                <td>{{ s.table_count }}</td>
              </tr>
            </tbody>
          </table>
        </section>

        <p v-if="error" class="status err">{{ error }}</p>
      </template>

      <p v-else-if="loading && !overview" class="status">
        Loading database overview…
      </p>
      <p v-else-if="error" class="status err">{{ error }}</p>

      <section
        v-else-if="isSqlite"
        class="chips"
        aria-label="Database info"
      >
        <div class="chip">
          <QueryaIcon class="chip-ico" name="info" :size="16" />
          <div class="chip-body">
            <span class="chip-l">SQLite Version</span>
            <span class="chip-v">{{ overview?.version || "—" }}</span>
          </div>
        </div>
        <div class="chip">
          <QueryaIcon class="chip-ico" name="hardDrive" :size="16" />
          <div class="chip-body">
            <span class="chip-l">Database Size</span>
            <span class="chip-v">{{ sizeLabel }}</span>
          </div>
        </div>
        <div class="chip">
          <QueryaIcon class="chip-ico" name="grid" :size="16" />
          <div class="chip-body">
            <span class="chip-l">Pages / Page Size</span>
            <span class="chip-v">{{ pagesLabel }}</span>
          </div>
        </div>
        <div class="chip">
          <QueryaIcon class="chip-ico" name="refresh" :size="16" />
          <div class="chip-body">
            <span class="chip-l">Journal Mode</span>
            <span class="chip-v">{{ overview?.journal_mode || "—" }}</span>
          </div>
        </div>
      </section>

      <section class="tables-card">
        <div class="card-head">
          <QueryaIcon class="card-ico" name="tableGroup" :size="16" />
          <h2>Tables</h2>
          <span class="count">{{ tables.length }}</span>
          <span v-if="views.length" class="count muted"
            >{{ views.length }} view{{ views.length === 1 ? "" : "s" }}</span
          >
        </div>
        <p v-if="tables.length === 0 && views.length === 0" class="empty">
          No user tables in database.
        </p>
        <div v-else class="wrap">
          <button
            v-for="o in tables"
            :key="o.id"
            type="button"
            class="table-chip"
            :title="chipTitle(o)"
            @click="openRelation(o)"
          >
            <QueryaIcon class="t-ico" name="table" :size="13" />
            <span class="t-name"
              >{{ o.name
              }}<span v-if="qualifier(o)" class="t-db"> · {{ qualifier(o) }}</span></span
            >
          </button>
          <button
            v-for="o in views"
            :key="o.id"
            type="button"
            class="table-chip view"
            :title="chipTitle(o)"
            @click="openRelation(o)"
          >
            <QueryaIcon class="t-ico" name="view" :size="13" />
            <span class="t-name"
              >{{ o.name
              }}<span v-if="qualifier(o)" class="t-db"> · {{ qualifier(o) }}</span></span
            >
          </button>
        </div>
      </section>
    </div>

    <div
      v-else-if="!isNosqlBrowser && homeTab === 'sql'"
      class="sql-park"
      data-testid="home-sql"
    >
      <TabStrip />
      <div class="sql-workspace-holder">
        <SqlWorkspace />
      </div>
    </div>

    <div
      v-else-if="!isNosqlBrowser"
      class="erd-park"
      data-testid="home-erd"
    >
      <ErdView
        :connection-id="conn.id"
        :mock="!!conn.mock"
        :file-stem="`${conn.name}-erd`"
      />
    </div>
  </div>
</template>

<style scoped>
.home {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.redis-host {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.redis-head {
  display: flex;
  align-items: baseline;
  gap: var(--q-space-2);
  flex-wrap: wrap;
  padding: var(--q-space-3) 14px var(--q-space-2);
  border-bottom: 1px solid var(--q-border-hairline);
  /* Glass chrome (#2612 wave 2a): material rides `.q-glass-bar`. */
}

.redis-head h1 {
  margin: 0;
  font-size: 16px;
  font-weight: var(--q-weight-title);
}

.redis-head .path {
  flex-basis: 100%;
  margin: 0;
  font-size: 12px;
  color: var(--q-muted-foreground);
}

.redis-body {
  flex: 1;
  min-height: 0;
}

.strip {
  display: flex;
  gap: 2px;
  padding: 6px 10px 0;
  border-bottom: 1px solid var(--q-border-hairline);
  /* Glass chrome (#2612 wave 2a): material rides `.q-glass-bar`. */
}

/* #2612 wave 2b: the tab styling moved to the kit GlassTabs — the house
   active treatment lives in glassShowcase.css (.q-glass-kit.strip rules). */

.overview {
  flex: 1;
  overflow: auto;
  padding: var(--q-space-6);
  /* Glass pane (#2612 wave 2a): material rides `.q-glass-card` — the
     strong tint keeps the info chips readable over the frosted pane. */
  /* #2583: the pane, not the window, owns the chip column count — a
    narrow window with an open sidebar leaves ~300px here. */
  container-type: inline-size;
}

.head {
  display: flex;
  align-items: center;
  gap: var(--q-space-4);
  /* #2583: narrow panes wrap the Refresh button below instead of
    crushing the title row to zero width under it. */
  flex-wrap: wrap;
}

.mark {
  width: 44px;
  height: 44px;
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  border-radius: var(--q-radius-base);
  background: color-mix(in srgb, var(--q-primary) 12%, transparent);
  color: var(--q-primary);
  font-size: 18px;
}

.titles {
  /* #2583: a min-width:0 basis shrinks to zero and lets the title row
    overflow under the Refresh button on narrow panes — the basis plus
    head's flex-wrap pushes the button to its own line instead. */
  flex: 1 1 180px;
  min-width: 180px;
}

.title-row {
  display: flex;
  align-items: center;
  gap: var(--q-space-2);
  flex-wrap: wrap;
}

h1 {
  margin: 0;
  font-size: 18px;
  font-weight: var(--q-weight-title);
  letter-spacing: -0.02em;
}

.driver-pill {
  font-size: 10px;
  font-weight: var(--q-weight-semibold);
  padding: 2px var(--q-space-2);
  border-radius: var(--q-radius-sm);
  background: var(--q-muted);
  color: var(--q-muted-foreground);
}

.badge {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--q-primary) 22%, transparent);
  color: var(--q-primary);
  font-weight: var(--q-weight-bold);
}

.path {
  margin: var(--q-space-1) 0 0;
  font-size: 13px;
  color: var(--q-muted-foreground);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.status {
  margin: var(--q-space-6) 0 0;
  font-size: 13px;
  color: var(--q-muted-foreground);
}

.status.err {
  color: var(--q-destructive);
}

.chips {
  margin-top: var(--q-space-6);
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--q-space-3);
}

/* #2583/#2636: container queries on .overview — the chips live in the
   content pane, so a 900px window with an open sidebar is NOT a wide
   pane. The literals are --q-bp-medium / --q-bp-compact scale steps
   (breakpoints.test.ts pins them). */
@container (max-width: 700px) {
  /* --q-bp-medium */
  .chips {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@container (max-width: 420px) {
  /* --q-bp-compact */
  .chips {
    grid-template-columns: minmax(0, 1fr);
  }
}

.chip {
  min-height: 88px;
  display: flex;
  gap: var(--q-space-3);
  align-items: center;
  padding: var(--q-space-3) var(--q-space-4);
  border-radius: var(--q-radius-base);
  background: var(--q-card);
  border: 1px solid var(--q-border-strong);
}

.chip-ico {
  flex: 0 0 auto;
  width: 20px;
  text-align: center;
  color: var(--q-primary);
  font-size: 16px;
  line-height: 1;
}

.chip-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 2px;
}

.chip-l {
  display: block;
  font-size: 11px;
  line-height: 1.35;
  letter-spacing: 0.01em;
  color: var(--q-muted-foreground);
}

.chip-v {
  display: block;
  font-size: 13px;
  font-weight: var(--q-weight-semibold);
  color: var(--q-foreground);
  line-height: 1.25;
  word-break: break-word;
}

/* #2109: overview stats — the card chrome mirrors .tables-card; the
   definition grid carries the server settings, the table the per-db
   rows (Flutter PostgresStatsView / MysqlStatsView parity). */
.stats {
  margin-top: var(--q-space-4);
  padding: var(--q-space-5);
  border-radius: var(--q-radius-lg);
  background: var(--q-card);
  border: 1px solid var(--q-border-strong);
}

.stats-h {
  margin: 18px 0 10px;
  font-size: 13px;
  font-weight: var(--q-weight-semibold);
  color: var(--q-foreground);
}

.stats > .stats-h:first-child {
  margin-top: 0;
}

.stats-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 6px var(--q-space-6);
  margin: 0;
}

.stats-grid > div {
  display: flex;
  justify-content: space-between;
  gap: var(--q-space-3);
  font-size: 12px;
  padding: var(--q-space-1) 0;
  border-bottom: 1px solid var(--q-border-hairline);
}

.stats-grid dt {
  color: var(--q-muted-foreground);
  white-space: nowrap;
}

.stats-grid dd {
  margin: 0;
  color: var(--q-foreground);
  text-align: end;
  word-break: break-word;
}

.stats-grid dd.wrap {
  word-break: break-all;
}

.stats-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.stats-table th {
  text-align: start;
  font-weight: var(--q-weight-semibold);
  color: var(--q-muted-foreground);
  padding: 6px var(--q-space-2);
  border-bottom: 1px solid var(--q-border-strong);
  white-space: nowrap;
}

.stats-table td {
  padding: 6px var(--q-space-2);
  border-bottom: 1px solid var(--q-border-hairline);
  color: var(--q-foreground);
}

.stats-table td.num {
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.tables-card {
  margin-top: var(--q-space-6);
  padding: var(--q-space-5);
  border-radius: var(--q-radius-lg);
  background: var(--q-card);
  border: 1px solid var(--q-border-strong);
}

.card-head {
  display: flex;
  align-items: center;
  gap: var(--q-space-2);
}

.card-ico {
  color: var(--q-primary);
}

.card-head h2 {
  margin: 0;
  font-size: 14px;
  font-weight: var(--q-weight-title);
}

.count {
  font-size: 11px;
  padding: 2px 6px;
  border-radius: var(--q-radius-sm);
  background: var(--q-muted);
  color: var(--q-muted-foreground);
}

.count.muted {
  opacity: 0.85;
}

.empty {
  margin: var(--q-space-6) 0 0;
  text-align: center;
  font-size: 13px;
  color: var(--q-muted-foreground);
}

.wrap {
  margin-top: var(--q-space-4);
  display: flex;
  flex-wrap: wrap;
  gap: var(--q-space-2);
}

.table-chip {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-radius: var(--q-radius-control);
  border: 1px solid var(--q-border-hairline);
  background: color-mix(in srgb, var(--q-muted) 40%, transparent);
  color: var(--q-foreground);
  font: inherit;
  font-size: 13px;
  line-height: 1.25;
  cursor: pointer;
  /* Apple spring lift on hover (#2626) — Reduced/Off flatten through
     --q-motion-spring (motion.css) like every other house transition. */
  transition:
    background var(--q-motion-fast) var(--q-motion-ease-enter),
    transform var(--q-motion-fast) var(--q-motion-spring);
}

.table-chip:hover {
  background: color-mix(in srgb, var(--q-muted) 70%, transparent);
  transform: translateY(-1px);
}

.table-chip.view {
  opacity: 0.95;
}

.t-ico {
  flex: 0 0 auto;
  width: 14px;
  text-align: center;
  color: var(--q-primary);
  font-size: 12px;
  line-height: 1;
}

/* #2109 review: the database/schema qualifier on multi-root servers —
 * muted, the row's own name stays foreground. */
.t-db {
  color: var(--q-muted-foreground);
}

.sql-park,
.erd-park {
  flex: 1;
  min-height: 0;
}

.sql-park {
  display: flex;
  flex-direction: column;
}

.sql-workspace-holder {
  flex: 1;
  min-height: 0;
}
</style>
