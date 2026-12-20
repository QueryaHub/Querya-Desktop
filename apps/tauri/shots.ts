/* #2725: dev-only screenshot harness — mounts the REAL App on the e2e
 * fake runtime over three saved connections (the sqlite fixture shop +
 * redis + mongo fixtures), then drives ONE scenario per pass
 * (location.hash) for the wave-B before/after frames: the migrated
 * surfaces (SQL workspace, Redis browser/console, Mongo browser/console/
 * indexes, chart exports, groupings toolbar, status bar) at real kit
 * density. `pnpm dev` in apps/tauri, open /shots.html#sql;
 * `window.__shotsReady` flips once the scenario's surface is on screen.
 * Not part of the tauri bundle (vite builds index.html only). */
import "./src/styles/icons.css";
import "./src/styles/base.css";
import type { ConnectionProfile } from "./src/api/connection";
import { FIXTURE_PROFILE, mountE2eApp } from "./src/e2e/harness";
import { useConnectionsStore } from "./src/stores/connections";
import { useShellNavStore } from "./src/stores/shellNav";
import { useWorkspaceStore } from "./src/stores/workspace";

// The tour's first-run auto-open would cover every frame (#2100).
localStorage.setItem(
  "querya.preferences.v1",
  JSON.stringify({ hasCompletedWelcomeTour: true }),
);

const redisProfile: ConnectionProfile = {
  id: "redis1",
  driver: "redis",
  name: "redis",
  host: "127.0.0.1",
  port: 6379,
  username: null,
  database_name: "0",
  sort_order: 1,
  created_at: "0",
  updated_at: "0",
  read_only: false,
};
const mongoProfile: ConnectionProfile = {
  id: "mongo1",
  driver: "mongo",
  name: "mongo",
  host: "127.0.0.1",
  port: 27017,
  username: null,
  database_name: "querya",
  sort_order: 2,
  created_at: "0",
  updated_at: "0",
  read_only: false,
};

const app = await mountE2eApp({
  profiles: [FIXTURE_PROFILE, redisProfile, mongoProfile],
});

/* ── redis + mongo fixtures over the harness backend ─────────────────── */

const REDIS_KEYS = [
  { key: "user:100:profile", keyType: "string", ttl: { kind: "seconds" as const, seconds: 3600 } },
  { key: "user:100:sessions", keyType: "hash", ttl: { kind: "noExpiry" as const } },
  { key: "user:100:tags", keyType: "set", ttl: { kind: "absent" as const } },
  { key: "queue:jobs", keyType: "list", ttl: { kind: "noExpiry" as const } },
  { key: "scores:leaderboard", keyType: "zset", ttl: { kind: "noExpiry" as const } },
];

const MONGO_DOCS = [
  { _id: { $oid: "507f1f77bcf86cd799439011" }, name: "ada", email: "ada@ex.com", plan: "pro" },
  { _id: { $oid: "507f1f77bcf86cd799439012" }, name: "bob", email: "bob@ex.com", plan: "free" },
  { _id: { $oid: "507f1f77bcf86cd799439013" }, name: "cara", email: "cara@ex.com", plan: "pro" },
].map((doc) => JSON.stringify(doc));

const MONGO_INDEXES = [
  {
    name: "_id_",
    keys: [["_id", "1"] as [string, string]],
    isPrimary: true,
    unique: false,
    sparse: false,
    expireAfterSeconds: null,
    sizeBytes: 4096,
  },
  {
    name: "email_1",
    keys: [["email", "1"] as [string, string]],
    isPrimary: false,
    unique: true,
    sparse: false,
    expireAfterSeconds: null,
    sizeBytes: 1536,
  },
];

const backend = app.backend;
const inner = backend.invoke.bind(backend);
backend.invoke = async (cmd: string, args: Record<string, unknown>) => {
  switch (cmd) {
    case "profiles_connect_redis":
      return redisProfile;
    case "profiles_connect_mongo":
      return mongoProfile;
    case "redis_keyspace":
      return [{ db: 0, keys: REDIS_KEYS.length, expires: 1 }];
    case "redis_scan_page":
      return {
        nextCursor: 0,
        keys: REDIS_KEYS.map((m) => m.key),
        metas: REDIS_KEYS,
      };
    case "redis_read_key": {
      const key = args.key as string;
      const meta = REDIS_KEYS.find((m) => m.key === key);
      const ttl = meta?.ttl ?? { kind: "noExpiry" as const };
      switch (meta?.keyType) {
        case "string":
          return { keyType: "string", key, ttl, value: "Ada Lovelace" };
        case "hash":
          return {
            keyType: "hash",
            key,
            ttl,
            fields: [
              { field: "theme", value: "dark" },
              { field: "locale", value: "en" },
            ],
            truncated: false,
          };
        case "set":
          return { keyType: "set", key, ttl, members: ["beta", "early-adopter"], truncated: false };
        case "list":
          return { keyType: "list", key, ttl, values: ["job:1", "job:2"], truncated: false };
        case "zset":
          return {
            keyType: "zset",
            key,
            ttl,
            members: [
              { member: "ada", score: 120 },
              { member: "bob", score: 98 },
            ],
          };
        default:
          return { keyType: "string", key, ttl, value: null };
      }
    }
    case "redis_exec":
      return { isError: false, output: "OK" };
    case "redis_set":
      return undefined;
    case "redis_expire":
      return { kind: "seconds", seconds: 3600 };
    case "redis_del":
      return 1;
    case "mongo_find":
      return { documents: MONGO_DOCS, truncated: false };
    case "mongo_count_documents":
      return MONGO_DOCS.length;
    case "mongo_list_indexes":
      return MONGO_INDEXES;
    case "mongo_mql_execute":
      return {
        documents: MONGO_DOCS.slice(0, 2),
        summary: "2 document(s) returned",
        isMutation: false,
        elapsedMs: 12,
      };
    default:
      return inner(cmd, args);
  }
};

/* ── scenarios ───────────────────────────────────────────────────────── */

const store = useConnectionsStore();
await store.hydrate();
await app.settle();
const nav = useShellNavStore();

async function connect(id: string) {
  await store.ensureConnected(id).catch(() => undefined);
  nav.selectConnection(id);
  await app.settle();
}

/** Wait for the control to exist, then press it — the surfaces mount on
 * the connect/promise tails, not on the settle round. */
async function click(testId: string) {
  await app.until(() => app.byTestId(testId), `the ${testId} control`);
  app.byTestId(testId)!.click();
  await app.settle();
}

async function clickText(testId: string, text: string) {
  const host = app.byTestId(testId);
  const btn = Array.from(host?.querySelectorAll("button") ?? []).find((b) =>
    b.textContent?.trim().includes(text),
  );
  if (!btn) throw new Error(`shots: no "${text}" button in ${testId}`);
  btn.click();
  await app.settle();
}

async function openSqlGrid() {
  await connect(FIXTURE_PROFILE.id);
  await click("home-tab-sql");
  await click("tab-add");
  const workspace = useWorkspaceStore();
  workspace.setSql(workspace.activeId, "SELECT name, email FROM customers");
  await app.settle();
  await click("sql-run");
  await app.until(
    () =>
      (document.body.querySelector(".summary")?.textContent ?? "").includes(
        "3 rows",
      ),
    "the result grid",
  );
}

const scenario = location.hash.replace("#", "") || "sql";
switch (scenario) {
  case "status":
    // The status bar + sidebar ride every scenario; the bare home is its
    // own frame (the update chip needs a check result — the harness
    // answers update_check, so the chip may show).
    await connect(FIXTURE_PROFILE.id);
    break;
  case "sql":
    await openSqlGrid();
    break;
  case "chart": {
    await openSqlGrid();
    await click("result-mode-charts");
    await app.until(() => app.byTestId("quick-chart"), "the chart");
    break;
  }
  case "groupings": {
    await openSqlGrid();
    await click("result-mode-groupings");
    await app.until(
      () => document.body.querySelector('[data-testid="groupings-group-col"]'),
      "the groupings toolbar",
    );
    break;
  }
  case "redis": {
    await connect("redis1");
    /* The pane is an async component and its loadKey watch rides a value
       CHANGE — wait for the mount, THEN select the key. */
    await app.until(() => app.byTestId("redis-browser"), "the Redis browser");
    nav.selectObject({
      connectionId: "redis1",
      name: "user:100:profile",
      kind: "key",
      schema: "0",
    });
    await app.until(() => app.byTestId("redis-value"), "the value pane");
    break;
  }
  case "rediscli": {
    await connect("redis1");
    await click("redis-cli-toggle");
    await app.until(
      () => app.byTestId("redis-cli-console"),
      "the CLI console",
    );
    break;
  }
  case "mongo": {
    await connect("mongo1");
    await app.until(() => app.byTestId("mongo-browser"), "the Mongo browser");
    nav.selectObject({
      connectionId: "mongo1",
      name: "users",
      kind: "collection",
      schema: "querya",
    });
    await app.until(
      () => app.byTestId("mongo-documents-table"),
      "the documents table",
    );
    break;
  }
  case "mongoindexes": {
    await connect("mongo1");
    await app.until(() => app.byTestId("mongo-browser"), "the Mongo browser");
    nav.selectObject({
      connectionId: "mongo1",
      name: "users",
      kind: "collection",
      schema: "querya",
    });
    await app.until(
      () => app.byTestId("mongo-view-modes"),
      "the view-mode group",
    );
    await clickText("mongo-view-modes", "Indexes");
    await app.until(
      () => app.byTestId("mongo-indexes-panel"),
      "the indexes panel",
    );
    break;
  }
  case "mql": {
    await connect("mongo1");
    await app.until(() => app.byTestId("mongo-browser"), "the Mongo browser");
    nav.selectObject({
      connectionId: "mongo1",
      name: "users",
      kind: "collection",
      schema: "querya",
    });
    await click("mongo-console-toggle");
    await app.until(
      () => app.byTestId("mongo-mql-console"),
      "the MQL console",
    );
    break;
  }
  default:
    throw new Error(`shots: unknown scenario "${scenario}"`);
}

await app.settle();
(window as unknown as Record<string, unknown>).__shotsReady = true;
