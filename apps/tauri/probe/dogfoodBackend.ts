//! #2628 perf review — the probe backend: the e2e harness router with the
//! DOGFOOD data grafted on. `probe/dump_fixtures.mjs` writes fixtures.json
//! (the 5 saved profiles + each driver's universal tree, shaped like the
//! Rust providers answer); this router serves it over the same invoke
//! surface the real webview gets. Commands the harness already serves
//! (boot, events, window chrome, sqlite/staging/erd shapes) delegate to
//! `createBackend`; anything new is answered here or recorded in
//! `unhandled` instead of throwing, so one missing command never kills a
//! measurement run.
import { createBackend, type Backend } from "../src/e2e/harness";
import fixtures from "./fixtures.json";
import { enc } from "./encSegment";

type FixtureNode = {
  id: string;
  name: string;
  kind: string;
  schema?: string | null;
  database?: string | null;
  parent_id?: string | null;
  expandable: boolean;
  badge?: string | null;
};

type FixtureTree = { roots: FixtureNode[]; byParent: Record<string, FixtureNode[]> };

type Profile = {
  id: string;
  driver: string;
  name: string;
  host?: string | null;
  port?: number | null;
  database_name?: string | null;
  username?: string | null;
  environment?: string | null;
  folder_id?: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
  read_only: boolean;
  path?: string | null;
  extension_id?: string | null;
  driver_options?: string | null;
  connection_string?: string | null;
  ssl_mode?: string | null;
};

const trees = fixtures.trees as unknown as Record<string, FixtureTree>;
const profiles = fixtures.profiles as unknown as Profile[];
const mongoDocs = fixtures.mongoDocs as Record<string, Record<string, string[]>>;
const redisValues = fixtures.redisValues as Record<
  string,
  { type: string; value: string }
>;

export type DogfoodBackend = {
  invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown>;
  unhandled: string[];
  base: Backend;
};

export function createDogfoodBackend(): DogfoodBackend {
  const base = createBackend({ profiles: profiles as never });
  const unhandled: string[] = [];

  /* #2690: `?fail=1` — the field report's boot state: every saved dial
     dies at once (the five-toast stack of the AppImage report), so the
     storm phase has failures to push onto the #2655 error stack. */
  const fail =
    typeof location !== "undefined" && location.search.includes("fail=1");
  const failMsg: Record<string, string> = {
    postgres: "postgres: pool timed out while waiting for an open connection",
    mysql: "mysql: Connection refused (os error 111)",
    mongo: "mongo: Server selection timeout: No available servers",
    redis: "redis: Connection refused (os error 111)",
    clickhouse: "HTTP request error: error sending request for url",
  };

  /* #2711 F2 probe: `?big=1` — the postgres tree becomes a synthetic
     200-table schema under ONE schema root. The dogfood DB's pg tree has
     16 tables; F2's inventory (and the idle sweep's magnitude) assumed
     ~200. Generated once per page load. */
  const big =
    typeof location !== "undefined" && location.search.includes("big=1");
  if (big) {
    const pgId = profiles.find((p) => p.driver === "postgres")!.id;
    const schemaId = `${pgId}:probe-big-schema`;
    const tables: FixtureNode[] = Array.from({ length: 200 }, (_, i) => ({
      id: `${schemaId}:t${i}`,
      name: `big_table_${i}`,
      kind: "table",
      schema: "probe_big",
      database: "querya",
      parent_id: schemaId,
      expandable: false,
    }));
    trees[pgId] = {
      roots: [
        {
          id: schemaId,
          name: "probe_big",
          kind: "schema",
          parent_id: null,
          expandable: true,
        },
      ],
      byParent: { [schemaId]: tables },
    };
  }

  const findProfile = (driver: string) =>
    profiles.find((p) => p.driver === driver) ?? profiles[0]!;

  /** The redis db's keys with their type metas (scan-order). */
  const redisKeys = (db: string) =>
    (trees[redisConnId()]?.byParent[`redis:db:${db}`] ?? []).map((k) => ({
      key: k.name,
      keyType: k.badge ?? "string",
      ttl: { kind: "noExpiry" as const },
    }));

  const redisConnId = () =>
    profiles.find((p) => p.driver === "redis")!.id;
  const mongoConnId = () =>
    profiles.find((p) => p.driver === "mongo")!.id;

  async function invoke(
    cmd: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    switch (cmd) {
      /* --- profiles / connect ------------------------------------ */
      case "profiles_list":
        return profiles;
      case "recent_connections":
        return profiles.map((p) => p.id);
      case "record_recent_connection":
        return undefined;
      case "db_test_connection":
        return { ok: true, latencyMs: 1, error: null };
      case "db_disconnect":
        return undefined;
      case "profiles_connect_postgres":
      case "profiles_connect_mysql":
      case "profiles_connect_mongo":
      case "profiles_connect_redis": {
        const driver = cmd.slice("profiles_connect_".length);
        if (fail) return Promise.reject(new Error(failMsg[driver] ?? driver));
        return findProfile(driver);
      }
      case "ext_driver_start":
        if (fail) return Promise.reject(new Error(failMsg.clickhouse));
        return {
          connectionId: args.connectionId,
          sessionId: `probe-session-${args.connectionId}`,
          wireId: 1,
          extensionId: "queryahub.clickhouse-driver",
          driverId: "clickhouse",
          serverVersion: "24.8",
        };
      case "ext_driver_stop":
        return undefined;
      case "ext_driver_capabilities":
      case "ext_driver_server_stats":
      case "ext_driver_object_metadata":
        return {};

      /* --- the universal tree (#2624) ----------------------------- */
      case "db_list_children": {
        const tree = trees[args.id as string];
        if (!tree) return [];
        const parentId = (args.parentId as string | null) ?? null;
        return parentId === null
          ? tree.roots
          : (tree.byParent[parentId] ?? []);
      }
      // Row counts ride the overview chips, not the tree — nothing to do.
      case "db_table_row_counts":
        return [];

      /* --- mongo documents pane ------------------------------------ */
      case "mongo_list_collections": {
        const db = String(args.database ?? "");
        const colls = trees[mongoConnId()]?.byParent[`mongo:db:${enc(db)}`];
        return (colls ?? []).map((c) => c.name);
      }
      case "mongo_find": {
        const docs = mongoDocs[String(args.database ?? "")]?.[
          String(args.collection ?? "")
        ];
        return { documents: docs ?? [], truncated: false };
      }
      case "mongo_count_documents": {
        const colls = trees[mongoConnId()]?.byParent[
          `mongo:db:${enc(String(args.database ?? ""))}`
        ];
        const hit = (colls ?? []).find((c) => c.name === args.collection);
        return hit?.badge ? Number(hit.badge) : 0;
      }
      case "mongo_collection_stats":
        return [];
      case "mongo_list_indexes":
      case "mongo_list_databases":
        return [];

      /* --- redis value pane ---------------------------------------- */
      case "redis_keyspace":
        return [{ db: 0, keys: 18, expires: 0 }];
      case "redis_scan_page": {
        const metas = redisKeys(String(args.db ?? 0));
        return { nextCursor: 0, keys: metas.map((m) => m.key), metas };
      }
      case "redis_key_metas":
        return redisKeys(String(args.db ?? 0));
      case "redis_read_key": {
        const key = String(args.key ?? "");
        const meta = redisValues[key];
        const ttl = { kind: "noExpiry" as const };
        if (!meta) return { keyType: "none", key, ttl };
        if (meta.type === "string")
          return { keyType: "string", key, ttl, value: meta.value };
        if (meta.type === "hash")
          return {
            keyType: "hash",
            key,
            ttl,
            fields: meta.value
              ? [{ field: "value", value: meta.value }]
              : [],
            truncated: false,
          };
        if (meta.type === "list")
          return {
            keyType: "list",
            key,
            ttl,
            values: meta.value ? meta.value.split(",") : [],
            truncated: false,
          };
        if (meta.type === "set")
          return {
            keyType: "set",
            key,
            ttl,
            members: meta.value ? meta.value.split(",") : [],
            truncated: false,
          };
        return { keyType: "none", key, ttl };
      }

      /* --- ConnectionHome overview chips (real container stats) ------ */
      case "db_postgres_overview":
        return {
          version: "PostgreSQL 16.14 on x86_64-pc-linux-musl",
          uptime_seconds: 86400,
          max_connections: "100",
          shared_buffers: "16384",
          work_mem: "4096",
          effective_cache_size: "524288",
          data_directory: "/var/lib/postgresql/data",
          listen_addresses: "*",
          server_encoding: "UTF8",
          timezone: "Etc/UTC",
          backends_total: 3,
          backends_active: 1,
          backends_idle: 2,
          current_db_size_bytes: 9051159,
          databases: [
            { name: "querya", size_bytes: 9051159, num_backends: 2 },
            { name: "analytics", size_bytes: 8536087, num_backends: 0 },
            { name: "postgres", size_bytes: 8290839, num_backends: 0 },
          ],
        };
      case "db_mysql_overview":
        return {
          version: "8.4.10",
          uptime_seconds: 86400,
          threads_connected: 2,
          threads_running: 1,
          max_used_connections: 4,
          max_connections: 151,
          questions: 1204,
          slow_queries: 0,
          connections: 9,
          aborted_connects: 0,
          open_tables: 3,
          bytes_received: 1048576,
          bytes_sent: 2097152,
          innodb_buffer_pool_size: 134217728,
          datadir: "/var/lib/mysql/",
          character_set_server: "utf8mb4",
          collation_server: "utf8mb4_0900_ai_ci",
          port: "3306",
          schemas: [
            { name: "querya", size_bytes: 344064, table_count: 16 },
            { name: "analytics", size_bytes: 163840, num_tables: 1 },
          ],
        };

      /* --- shell stores --------------------------------------------- */
      case "perf_mark":
        return undefined;
      case "perf_flag":
        return false;
      case "folders_list":
        return [];
      case "themes_list":
        return [];
      case "mcp_status":
        return {
          enabled: false,
          running: false,
          port: null,
          sharedIds: [],
          shimPath: null,
        };
      case "mcp_list_activity":
        return [];
      case "history_list":
        return [];
      case "history_record":
        return undefined;
      case "ssh_tunnel_list":
        return [];
      case "ext_extensions_dir":
        return "/probe/extensions";
      case "ext_marketplace_list":
        return [];
      case "ext_registry_scan":
        return [];
      case "ext_palette_commands":
        return [];
      case "ext_host_consent_pending":
        return null;
      case "profiles_safe_mode":
        return null;

      default: {
        try {
          return await base.invoke(cmd, args);
        } catch (err) {
          const name = err instanceof Error ? err.message : String(err);
          if (!unhandled.includes(name)) unhandled.push(name);
          return undefined;
        }
      }
    }
  }

  return { invoke, unhandled, base };
}