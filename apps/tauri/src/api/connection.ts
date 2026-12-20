import { invoke } from "@tauri-apps/api/core";
import {
  fromBastionPayload,
  type SshBastionPayload,
  type SshTunnelForm,
} from "./sshTunnel";

/* "database" / "extension" / "foreign_data" (#2109 — Flutter pg_tree
 * parity: the PG tree grows a database level whose children include the
 * Extensions / Foreign data tool rows). */
export type SqlObjectKind =
  | "database"
  | "schema"
  | "folder"
  | "table"
  | "view"
  | "materialized_view"
  | "column"
  | "index"
  | "trigger"
  | "function"
  | "procedure"
  | "sequence"
  | "type"
  | "extension"
  | "foreign_data"
  | "schemas"
  /* #2624 — the NoSQL leaves of the universal tree: a Mongo collection
   * (opens the documents pane) and one Redis key (opens the value pane).
   * Per-DB shape stays DATA: the driver fills `badge`, the tree never
   * forks per driver. */
  | "collection"
  | "key";

/** Stable tree node from `db_list_children`. */
export type SqlObjectNode = {
  id: string;
  name: string;
  kind: SqlObjectKind;
  schema?: string | null;
  parent_id?: string | null;
  expandable: boolean;
  /** #2624 — driver metadata as a trailing badge (redis key type, mongo
   * doc count, redis db key count); absent = no badge (#2709: Rust
   * skip_serializing_if → never null on the wire). */
  badge?: string;
  /**
   * #2109 review — the PG database the node's query ran against, set on
   * schema-level and deeper nodes (Rust mirror: SqlObjectNode.database).
   * Absent for mysql (its schema already carries the name), sqlite and
   * Database-root nodes (#2709: Rust skip_serializing_if → absent, not null).
   */
  database?: string;
};

/** Mirrors Rust `ConnectionError` (serde tag = kind). */
/* #2709 — the fourth Rust token (sql_guard.rs:47 `Self::ReadOnly`). */
export type SqlGuardRule =
  | "empty_query"
  | "single_statement"
  | "parse_error"
  | "read_only";

export type DangerousSqlKind =
  | "drop"
  | "truncate"
  | "unconditional_delete"
  | "unconditional_update";

/** Mirrors Rust `MongoGuardRule` — the Flutter `McpMongoRefusal` ids (#2708). */
export type MongoGuardRule =
  | "mongo_not_a_document"
  | "mongo_too_deep"
  | "mongo_too_large"
  | "mongo_js_operator"
  | "mongo_js_command";

export type ConnectionError =
  | { kind: "not_found"; id: string }
  | { kind: "already_connected"; id: string }
  | { kind: "disconnected"; id: string }
  | { kind: "invalid_config"; message: string }
  | { kind: "unsupported_driver"; driver: string }
  | { kind: "io"; message: string }
  | { kind: "driver"; driver: string; message: string }
  | { kind: "sql_guard"; rule: SqlGuardRule; message: string }
  | { kind: "mongo_guard"; rule: MongoGuardRule; message: string }
  | {
      kind: "needs_confirmation";
      danger: DangerousSqlKind;
      message: string;
    };

/** Typed profile-store failures from the Rust `ProfileStoreError` (#2126). */
export type ProfileStoreError =
  | { kind: "io"; message: string }
  | { kind: "db"; message: string }
  | { kind: "invalid"; message: string };

export type ColumnMeta = {
  name: string;
  data_type: string;
  is_nullable: boolean;
  is_primary_key: boolean;
  primary_key_position?: number | null;
  default_value?: string | null;
};

export type TableSchema = {
  table_name: string;
  schema?: string | null;
  columns: ColumnMeta[];
  primary_keys: string[];
};

/** The `created_at` / `updated_at` columns hold UTC epoch seconds as a
 * decimal string — the shared `querya.db` format Rust's `now_epoch_secs`
 * and Flutter's `LocalDb` write (#2038). */
export function nowEpochSeconds(): string {
  return String(Math.floor(Date.now() / 1000));
}

/** Flutter LocalDb connection row (non-secret fields only). */
export type ConnectionProfile = {
  id: string;
  /// The built-in drivers, or an extension-contributed driver id
  /// (#2375/#2395) — the union keeps autocomplete, `string & {}` widens
  /// it without losing the literal hints.
  driver: "sqlite" | "postgres" | "mysql" | "redis" | "mongo" | (string & {});
  name: string;
  path?: string | null;
  host?: string | null;
  port?: number | null;
  username?: string | null;
  database_name?: string | null;
  folder_id?: string | null;
  /** The connection runs through an SSH bastion (#2029); host/port are the remote target. */
  ssh_enabled?: boolean;
  /** Persisted bastion form, non-secret half (#2150); the password or
   * passphrase lives in the keyring. */
  bastion_host?: string | null;
  bastion_port?: number | null;
  bastion_username?: string | null;
  bastion_auth?: string | null;
  bastion_key_path?: string | null;
  /** Canonical TLS mode (#2020): `prefer` | `require` | `verify-ca` | `verify-full` | `disable`; absent = driver default. */
  ssl_mode?: string | null;
  /// Extension driver (#2375): the manifest id of the contributing
  /// extension — flutter ConnectionRow.extensionId parity.
  extension_id?: string | null;
  /// The driver's options bag — the JSON text flutter
  /// ConnectionRow.driverOptions carries (safeMode, driver-specific
  /// knobs); the driver session lifts safeMode/sslMode out of it.
  driver_options?: string | null;
  /// The raw URI of the from-URL intake (#2101 follow-up to #2406): the
  /// Flutter `ConnectionRow.connectionString` parity — the URI's query
  /// parameters (`replicaSet`, `readPreference`, …) survive because the
  /// decomposed fields cannot carry them. Absent when the profile was
  /// never created from a URI (or a host-mode edit cleared it).
  connection_string?: string | null;
  /// The environment tag (#2105): `development` | `staging` |
  /// `production`; absent/null = untagged. The badge + chrome tints read
  /// it (the Flutter `ConnectionRow.environment` parity); the UI narrows
  /// it with `asEnvironment` — an unknown value reads as untagged.
  environment?: string | null;
  sort_order: number;
  /** UTC epoch seconds as a string — see [`nowEpochSeconds`]. */
  created_at: string;
  /** UTC epoch seconds as a string — see [`nowEpochSeconds`]. */
  updated_at: string;
  /** SQLite opened read-only (audit C1). */
  read_only: boolean;
};

export async function profilesList(): Promise<ConnectionProfile[]> {
  return invoke<ConnectionProfile[]>("profiles_list");
}

/// Store one connection's password in the keyring (#2395): the
/// driver-dialog flow upserts the profile through `profilesUpsert` (which
/// carries no secret) and saves the password separately.
export async function profilesSetPassword(
  id: string,
  password: string,
): Promise<void> {
  return invoke("profiles_set_password", { id, password });
}

export async function profilesUpsert(
  profile: ConnectionProfile,
): Promise<ConnectionProfile> {
  return invoke<ConnectionProfile>("profiles_upsert", { profile });
}

export async function profilesDelete(id: string): Promise<boolean> {
  return invoke<boolean>("profiles_delete", { id });
}

/** #2108: the persisted recents — the newest-first id list the hero's
 * Recent section seeds from (Flutter `getRecentConnectionIds` parity). */
export async function recentConnectionIds(): Promise<string[]> {
  return invoke<string[]>("recent_connections");
}

/** Record one connection as the most recently used (Flutter
 * `recordRecentConnection` parity — front-insert, cap five). */
export async function recordRecentConnection(id: string): Promise<void> {
  return invoke("record_recent_connection", { id });
}

/** Persist SQLite profile + open live session under the same id. */
export async function profilesConnectSqlite(opts: {
  name: string;
  path: string;
  folderId?: string | null;
  id?: string | null;
  /** Open the file read-only (audit C1). */
  readOnly?: boolean;
  /** The from-URL intake's raw URI (#2101 follow-up): `null` keeps the
   * persisted URI, `""` clears it (host-mode edit), a value replaces it. */
  connectionString?: string | null;
}): Promise<ConnectionProfile> {
  return invoke<ConnectionProfile>("profiles_connect_sqlite", {
    request: {
      name: opts.name,
      path: opts.path,
      folderId: opts.folderId ?? null,
      id: opts.id ?? null,
      readOnly: opts.readOnly ?? false,
      connectionString: opts.connectionString ?? null,
    },
  });
}

/** Persist Postgres metadata (no password on disk) + open live session. */
export async function profilesConnectPostgres(opts: {
  name: string;
  host: string;
  port: number;
  database: string;
  user: string;
  password?: string | null;
  /** #2412: the edit form's explicit clear — a blank password plus
   * this flag deletes the saved secret instead of keeping it. */
  clearPassword?: boolean;
  folderId?: string | null;
  id?: string | null;
  tunnelHost?: string | null;
  tunnelPort?: number | null;
  sshEnabled?: boolean;
  sshBastion?: SshBastionPayload | null;
  sslMode?: string | null;
  /** The from-URL intake's raw URI (#2101 follow-up): `null` keeps the
   * persisted URI, `""` clears it (host-mode edit), a value replaces it. */
  connectionString?: string | null;
}): Promise<ConnectionProfile> {
  return invoke<ConnectionProfile>("profiles_connect_postgres", {
    request: {
      name: opts.name,
      host: opts.host,
      port: opts.port,
      database: opts.database,
      user: opts.user,
      password: opts.password ?? null,
      clearPassword: opts.clearPassword ?? false,
      folderId: opts.folderId ?? null,
      id: opts.id ?? null,
      tunnelHost: opts.tunnelHost ?? null,
      tunnelPort: opts.tunnelPort ?? null,
      sshEnabled: opts.sshEnabled ?? null,
      sshBastion: opts.sshBastion ?? null,
      sslMode: opts.sslMode ?? null,
      connectionString: opts.connectionString ?? null,
    },
  });
}

/** Persist MySQL metadata (no password on disk) + open live session. */
export async function profilesConnectMysql(opts: {
  name: string;
  host: string;
  port: number;
  database: string;
  user: string;
  password?: string | null;
  /** #2412: the edit form's explicit clear — a blank password plus
   * this flag deletes the saved secret instead of keeping it. */
  clearPassword?: boolean;
  folderId?: string | null;
  id?: string | null;
  tunnelHost?: string | null;
  tunnelPort?: number | null;
  sshEnabled?: boolean;
  sshBastion?: SshBastionPayload | null;
  sslMode?: string | null;
  /** The from-URL intake's raw URI (#2101 follow-up): `null` keeps the
   * persisted URI, `""` clears it (host-mode edit), a value replaces it. */
  connectionString?: string | null;
}): Promise<ConnectionProfile> {
  return invoke<ConnectionProfile>("profiles_connect_mysql", {
    request: {
      name: opts.name,
      host: opts.host,
      port: opts.port,
      database: opts.database,
      user: opts.user,
      password: opts.password ?? null,
      clearPassword: opts.clearPassword ?? false,
      folderId: opts.folderId ?? null,
      id: opts.id ?? null,
      tunnelHost: opts.tunnelHost ?? null,
      tunnelPort: opts.tunnelPort ?? null,
      sshEnabled: opts.sshEnabled ?? null,
      sshBastion: opts.sshBastion ?? null,
      sslMode: opts.sslMode ?? null,
      connectionString: opts.connectionString ?? null,
    },
  });
}

/** Reconstruct the persisted SSH bastion form (#2150) — `null` when the
 * profile carries no bastion, so callers can fall back to a direct dial. */
export async function profilesBastionForm(
  id: string,
): Promise<SshTunnelForm | null> {
  const payload = await invoke<SshBastionPayload | null>(
    "profiles_bastion_form",
    { id },
  );
  return payload ? fromBastionPayload(payload) : null;
}

export async function dbDisconnect(id: string): Promise<void> {
  await invoke("db_disconnect", { id });
}

/**
 * #2101: the Test Connection config — the Rust `ConnectionConfig` wire
 * shape (tag `driver`, snake_case fields): the ephemeral open→probe→close
 * round trip runs on these fields and never touches a saved profile.
 */
export type ConnectionTestConfig =
  | { driver: "sqlite"; path: string; read_only?: boolean }
  | {
      driver: "postgres";
      host: string;
      port: number;
      database: string;
      user: string;
      password?: string | null;
      ssl_mode?: string | null;
      /** #2103: the edited row's id — a blank password means "the saved
       * one", and the backend resolves the keyring slot by this id
       * (Flutter secretsForConnectionTest parity). */
      id?: string | null;
    }
  | {
      driver: "mysql";
      host: string;
      port: number;
      database: string;
      user: string;
      password?: string | null;
      ssl_mode?: string | null;
      id?: string | null;
    }
  | {
      driver: "redis";
      host: string;
      port: number;
      password?: string | null;
      username?: string | null;
      db?: number;
      id?: string | null;
    }
  | {
      driver: "mongo";
      host: string;
      port: number;
      database: string;
      username?: string | null;
      password?: string | null;
      auth_source?: string | null;
      id?: string | null;
    };

/** #2101: the Test Connection outcome — success with the round-trip
 * `latencyMs`, or the driver's `error` text (mirrors the Rust
 * `ConnectionTestOutcome`). #2709: a discriminated union — Rust skips
 * `error` on ok:true (skip_serializing_if) and the false path ALWAYS
 * carries it, so the old `error?: string | null` made every consumer
 * null-check a field that was never null. */
export type ConnectionTestOutcome =
  | { ok: true; latencyMs: number }
  | { ok: false; latencyMs: number; error: string };

/** #2101: the feedback surface's backend — connect, probe, tear down, and
 * report the latency the Test Connection button shows. */
export async function dbTestConnection(
  config: ConnectionTestConfig,
): Promise<ConnectionTestOutcome> {
  return invoke<ConnectionTestOutcome>("db_test_connection", { config });
}

export async function dbListChildren(
  id: string,
  parentId?: string | null,
): Promise<SqlObjectNode[]> {
  return invoke<SqlObjectNode[]>("db_list_children", {
    id,
    parentId: parentId ?? null,
  });
}

export async function dbDescribeObject(
  id: string,
  objectId: string,
): Promise<TableSchema> {
  return invoke<TableSchema>("db_describe_object", { id, objectId });
}

/**
 * Table/view DDL text (#2104 — the DDL dialog): sqlite answers the stored
 * `sqlite_master.sql`, mysql `SHOW CREATE`, postgres `pg_get_viewdef` or
 * an assembled CREATE TABLE.
 */
export async function dbObjectDdl(
  id: string,
  objectId: string,
): Promise<string> {
  return invoke<string>("db_object_ddl", { id, objectId });
}

export type FunctionOverload = {
  signature: string;
  definition: string;
};

export type IndexListRow = {
  table_name: string;
  index_name: string;
  definition: string;
  size_bytes: number;
};

export type TriggerListRow = {
  table_name: string;
  trigger_name: string;
  definition: string;
};

export type TypeListRow = {
  name: string;
  type_kind: string;
};

/** #2109 — one row of the per-database Extensions listing. */
export type ExtensionRow = {
  name: string;
  version: string;
};

/** #2109 — one foreign-data wrapper; `handler` is null on legacy rows. */
export type FdwRow = {
  name: string;
  handler: string | null;
};

/** #2109 — one foreign server mapped to a wrapper. */
export type ForeignServerRow = {
  server_name: string;
  fdw_name: string;
};

/** Mirrors Rust `PostgresObjectDetail`. */
export type PostgresObjectDetail =
  | {
      kind: "function";
      schema: string;
      name: string;
      overloads: FunctionOverload[];
    }
  | {
      kind: "sequence";
      schema: string;
      name: string;
      last_value: string;
      start_value: string;
      min_value: string;
      max_value: string;
      increment_by: string;
      cache_size: string;
      cycle: boolean;
      ddl: string;
    }
  | {
      kind: "index";
      schema: string;
      table: string;
      name: string;
      definition: string;
      size_bytes: number;
    }
  | {
      kind: "trigger";
      schema: string;
      table: string;
      name: string;
      definition: string;
    }
  | {
      kind: "type";
      schema: string;
      name: string;
      type_kind: string;
    }
  | { kind: "schema_indexes"; schema: string; rows: IndexListRow[] }
  | { kind: "schema_triggers"; schema: string; rows: TriggerListRow[] }
  | { kind: "schema_types"; schema: string; rows: TypeListRow[] }
  /** #2109 — per-database tool rows (pg_tree parity: Extensions /
   * Foreign data under the database node). */
  | { kind: "extensions"; database: string; rows: ExtensionRow[] }
  | {
      kind: "foreign_data";
      database: string;
      fdws: FdwRow[];
      servers: ForeignServerRow[];
    };

export async function dbPostgresObjectDetail(
  id: string,
  objectId: string,
): Promise<PostgresObjectDetail> {
  return invoke<PostgresObjectDetail>("db_postgres_object_detail", {
    id,
    objectId,
  });
}

/** Mirrors Rust `MysqlObjectDetail` (#2109 — routine SHOW CREATE). */
export type MysqlObjectDetail = {
  kind: "routine";
  schema: string;
  name: string;
  routine_type: string;
  definition: string;
};

export async function dbMysqlObjectDetail(
  id: string,
  objectId: string,
): Promise<MysqlObjectDetail> {
  return invoke<MysqlObjectDetail>("db_mysql_object_detail", {
    id,
    objectId,
  });
}

export async function dbListColumns(
  id: string,
  table: string,
): Promise<TableSchema> {
  return invoke<TableSchema>("db_list_columns", { id, table });
}

/**
 * #2087: table schema by NAME — the SQL workspace resolves a query's
 * target table's primary keys without a tree selection. A `null` schema
 * lets the driver apply its default (pg search_path, mysql DATABASE()).
 */
export async function dbGridSchema(
  id: string,
  schema: string | null,
  table: string,
): Promise<TableSchema> {
  return invoke<TableSchema>("db_grid_schema", { id, schema, table });
}

/** #2100 — the QuickSwitcher's row-count batch: one call per connection.
 * Mirrors Rust `RelationRowCount`; the identity segments key a count to
 * its tree node without parsing the node id. `row_count: null` = the
 * server carries no estimate (an unanalyzed PG relation, a MySQL view);
 * SQLite counts exactly. */
export type RelationRowCount = {
  /** Absent for the flat sqlite/mysql trees (mysql's schema IS the db). */
  database?: string | null;
  schema: string;
  name: string;
  kind: SqlObjectKind;
  row_count: number | null;
};

export async function dbTableRowCounts(
  id: string,
): Promise<RelationRowCount[]> {
  return invoke<RelationRowCount[]>("db_table_row_counts", { id });
}

/** Flutter `SqliteConnection.databaseOverview`. */
export type SqliteOverview = {
  version: string;
  page_count: number;
  page_size: number;
  journal_mode: string;
  table_count: number;
  file_size_bytes?: number | null;
};

export async function dbSqliteOverview(id: string): Promise<SqliteOverview> {
  return invoke<SqliteOverview>("db_sqlite_overview", { id });
}

/** Mirrors Rust `PostgresOverview` / `PgDatabaseStats` (#2109). */
export type PgDatabaseStats = {
  name: string;
  size_bytes: number;
  num_backends: number;
  xact_commit: number;
  xact_rollback: number;
  blks_read: number;
  blks_hit: number;
  tup_returned: number;
  tup_fetched: number;
  tup_inserted: number;
  tup_updated: number;
  tup_deleted: number;
};

export type PostgresOverview = {
  version: string;
  uptime_seconds: number;
  max_connections: string;
  shared_buffers: string;
  work_mem: string;
  effective_cache_size: string;
  data_directory: string;
  listen_addresses: string;
  server_encoding: string;
  timezone: string;
  backends_total: number;
  backends_active: number;
  backends_idle: number;
  current_db_size_bytes: number;
  databases: PgDatabaseStats[];
};

export async function dbPostgresOverview(
  id: string,
): Promise<PostgresOverview> {
  return invoke<PostgresOverview>("db_postgres_overview", { id });
}

/** Mirrors Rust `MySqlOverview` / `MySqlSchemaStats` (#2109). */
export type MySqlSchemaStats = {
  name: string;
  size_bytes: number;
  table_count: number;
};

export type MySqlOverview = {
  version: string;
  uptime_seconds: number;
  threads_connected: number;
  threads_running: number;
  max_used_connections: number;
  max_connections: number;
  questions: number;
  slow_queries: number;
  connections: number;
  aborted_connects: number;
  open_tables: number;
  bytes_received: number;
  bytes_sent: number;
  innodb_buffer_pool_size: number;
  datadir: string;
  character_set_server: string;
  /** #2109 review — the Server card carries Flutter's Collation and Port
   * rows too (mysql_stats_view.dart:552-573). */
  collation_server: string;
  port: string;
  schemas: MySqlSchemaStats[];
};

export async function dbMysqlOverview(id: string): Promise<MySqlOverview> {
  return invoke<MySqlOverview>("db_mysql_overview", { id });
}

/** ER diagram catalog (mirrors Rust `ErdSchema`). */
export type ErdColumn = {
  name: string;
  dataType: string;
  isPrimaryKey: boolean;
  isForeignKey: boolean;
  isNullable: boolean;
  isUnique?: boolean;
  defaultValue?: string | null;
  isIdentity?: boolean;
  /** The column's database comment (#1279); absent when none. */
  comment?: string | null;
  /** Enum labels in declaration order (#1280): PG enums (also behind a
   * domain) and MySQL `enum(...)` columns; empty for anything else. */
  enumValues?: string[];
  /** The base type when the column's type is a PG domain (#1280). */
  domainBase?: string | null;
};

export type ErdTable = {
  name: string;
  schema?: string | null;
  columns: ErdColumn[];
  isView?: boolean;
  /** The table's database comment (#1279); absent when none. */
  comment?: string | null;
};

export type ErdRelation = {
  fromTable: string;
  fromColumn: string;
  toTable: string;
  toColumn: string;
  optional?: boolean;
  oneToOne?: boolean;
};

export type ErdSchema = {
  tables: ErdTable[];
  relations: ErdRelation[];
  truncated?: boolean;
};

export async function dbErdSchema(
  id: string,
  opts?: {
    schema?: string | null;
    focus?: string | null;
    /** #2702: the schema the focused tree node lives in — a bare focus
     * name existing in several schemas (PG) resolves to this one. */
    focusSchema?: string | null;
    depth?: number | null;
    /** #2109: the focused object's tree id — loads that object's PG
     * database catalog. Absent → the connection's own database
     * (workspace-scoped ERD parity). */
    objectId?: string | null;
  },
): Promise<ErdSchema> {
  return invoke<ErdSchema>("db_erd_schema", {
    id,
    schema: opts?.schema ?? null,
    focus: opts?.focus ?? null,
    focusSchema: opts?.focusSchema ?? null,
    depth: opts?.depth ?? null,
    objectId: opts?.objectId ?? null,
  });
}

export function isConnectionError(err: unknown): err is ConnectionError {
  return (
    !!err &&
    typeof err === "object" &&
    typeof (err as { kind?: unknown }).kind === "string"
  );
}

/**
 * Auth-class driver errors, Flutter `AuthFailedException` parity (#2133):
 * the marker list mirrors `database_error_mapper.dart`. Sqlx surfaces auth
 * rejections as Driver errors with engine-specific text, so the class is a
 * substring match on the message — the same trade-off Flutter made.
 */
const AUTH_ERROR_MARKERS = [
  "password authentication failed",
  "access denied for user",
  "authentication failed",
  "authentication rejected",
  "auth failed",
  "wrongpass",
  "noauth",
  "invalid password",
  "invalid username-password",
  "sqlstate 28p01",
  "sqlstate 28000",
];

export function isAuthError(err: unknown): boolean {
  let message = "";
  if (typeof err === "string") {
    message = err;
  } else if (typeof err === "object" && err !== null && "message" in err) {
    const m = (err as { message: unknown }).message;
    if (typeof m === "string") message = m;
  }
  const lower = message.toLowerCase();
  return AUTH_ERROR_MARKERS.some((marker) => lower.includes(marker));
}

/** Strips the trailing `(os error N)` noise rust io::Error leaves in bodies. */
function stripOsErrorNoise(message: string): string {
  return message.replace(/\s*\(os error \d+\)/gi, "").trim();
}

/**
 * #2698: human cause body for a driver error. Drivers leak raw Display —
 * sqlx's `PoolTimedOut` (which on the Rust side now carries the probe's
 * cause), reqwest's url dump, mongo's server-selection topology dump,
 * os-error tails. Map the known shapes to cause-first phrases; anything
 * unrecognized passes through minus the os-error noise.
 */
export function humanizeDriverBody(message: string): string {
  const m = message.trim();
  // reqwest / the clickhouse driver: "HTTP request error: error sending
  // request for url (http://host:port/)" — name the failed request.
  const httpSend = /error sending request for url\s*\(([^)]*)\)/i.exec(m);
  if (httpSend) return `http request failed: ${stripOsErrorNoise(httpSend[1])}`;
  // mongodb server-selection dump: "Server selection timeout: No available
  // servers. Topology: { Type: …, Servers: [ { …, Error: <cause> } ] }" —
  // keep the cause, drop the topology dump.
  if (/server selection timeout/i.test(m)) {
    const cause = /\bError:\s*([^\]}]+)/i.exec(m)?.[1];
    return cause
      ? `server timed out — ${humanizeDriverBody(cause)}`
      : "server timed out";
  }
  // sqlx pool budget expired (the pg/mysql connect path recovers the cause
  // behind it — this is the residual shape from query/tree paths).
  if (/pool timed out while waiting for an open connection/i.test(m)) {
    return "server timed out";
  }
  if (/connection refused/i.test(m)) return "server refused connection";
  if (/(?:connect|socket|handshake|stream)[^.]*timed out|timed out (?:connecting|while connecting)/i.test(m)) {
    return "server timed out";
  }
  return stripOsErrorNoise(m);
}

export function formatConnectionError(err: unknown): string {
  if (typeof err === "string") return err;
  if (isConnectionError(err)) {
    switch (err.kind) {
      case "sql_guard":
        return `sql_guard: ${err.rule}: ${err.message}`;
      case "mongo_guard":
        return `mongo_guard: ${err.rule}: ${err.message}`;
      case "needs_confirmation":
        return err.message;
      case "driver":
        return `${err.driver}: ${humanizeDriverBody(err.message)}`;
      case "not_found":
      case "already_connected":
      case "disconnected":
        return `${err.kind}: ${err.id}`;
      case "unsupported_driver":
        return `unsupported_driver: ${err.driver}`;
      case "invalid_config":
      case "io":
        return `${err.kind}: ${err.message}`;
    }
  }
  if (err && typeof err === "object") {
    const e = err as Record<string, unknown>;
    if (typeof e.message === "string") return e.message;
    // Unit-ish tagged variants (McpError::Poisoned & co) carry no message —
    // render the code instead of "[object Object]" (#2126).
    if (typeof e.kind === "string") return e.kind;
  }
  return String(err);
}

/** Unwrap Tauri invoke payload when the error is nested under `error` / data. */
export function asConnectionError(err: unknown): ConnectionError | null {
  if (isConnectionError(err)) return err;
  if (err && typeof err === "object") {
    const e = err as Record<string, unknown>;
    if (isConnectionError(e.error)) return e.error;
    if (isConnectionError(e.data)) return e.data;
  }
  return null;
}

