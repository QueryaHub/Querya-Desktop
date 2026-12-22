//! UI e2e harness (#2111) — the Tauri twin of the Flutter `test/e2e` helpers:
//! the REAL App.vue mounts in jsdom over a fake Tauri runtime whose invoke
//! router serves an ISOLATED fixture catalog (the stub-driver counterpart).
//! Nothing here talks to Rust; the contract under test is the frontend's own
//! wiring — stores, components, invoke payloads — end to end through the DOM.
//!
//! The suite drives the real UI (clicks on rendered buttons, real stores);
//! the only boundary a test cannot cross in jsdom is glide's canvas painting,
//! which the unit suites (gridDamage / gridSorting / columnWidths) own.

import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia, type Pinia } from "pinia";
import { nextTick } from "vue";
import type {
  ApplyResult,
  StagingApplyRequest,
  StagingPreview,
  StagingPreviewStatement,
} from "../api/staging";
import type {
  ColumnMeta,
  ConnectionProfile,
  SqlObjectNode,
  SqliteOverview,
  TableSchema,
} from "../api/connection";
import type { QueryEvent } from "../api/query";
import { SAMPLE_HELLO_PANEL_DESCRIPTOR } from "../sdui/sampleHelloPanel";
import {
  SQLITE_MAIN_SCHEMA_ID,
  sqliteColumnId,
  sqliteRelationId,
} from "../mock/demoCatalog";

/* ------------------------------------------------------------------ */
/* Fixture catalog — the isolated "database" behind the fake backend.  */
/* ------------------------------------------------------------------ */

export type FixtureTable = {
  name: string;
  kind: "table" | "view";
  columns: ColumnMeta[];
  primaryKeys: string[];
  rows: unknown[][];
};

function cols(
  defs: [name: string, type: string, pk?: boolean][],
): ColumnMeta[] {
  return defs.map(([name, data_type, is_primary_key]) => ({
    name,
    data_type,
    is_primary_key: is_primary_key ?? false,
    is_nullable: !is_primary_key,
  }));
}

function fixtureCatalog(): FixtureTable[] {
  return [
    {
      name: "customers",
      kind: "table",
      columns: cols([
        ["id", "INTEGER", true],
        ["name", "TEXT"],
        ["email", "TEXT"],
      ]),
      primaryKeys: ["id"],
      rows: [
        [1, "ada", "ada@ex.com"],
        [2, "bob", "bob@ex.com"],
        [3, "cara", "cara@ex.com"],
      ],
    },
    {
      name: "orders",
      kind: "table",
      columns: cols([
        ["id", "INTEGER", true],
        ["customer_id", "INTEGER"],
        ["total", "REAL"],
      ]),
      primaryKeys: ["id"],
      rows: [
        [10, 1, 44.5],
        [11, 2, 12.5],
      ],
    },
    {
      name: "customer_spending",
      kind: "view",
      columns: cols([
        ["name", "TEXT"],
        ["spent", "REAL"],
      ]),
      primaryKeys: [],
      rows: [
        ["ada", 44.5],
        ["bob", 12.5],
      ],
    },
  ];
}

export const FIXTURE_PROFILE: ConnectionProfile = {
  id: "e2e-conn",
  driver: "sqlite",
  name: "shop",
  path: "/fixtures/shop.db",
  sort_order: 0,
  created_at: "0",
  updated_at: "0",
  read_only: false,
};

/* #2111 — the redis connections the console and error scenarios mount:
 * a live host and one whose connect is refused. */
export const REDIS_PROFILE: ConnectionProfile = {
  id: "e2e-redis",
  driver: "redis",
  name: "cache",
  host: "localhost",
  port: 6379,
  database_name: "0",
  sort_order: 1,
  created_at: "0",
  updated_at: "0",
  read_only: false,
};

export const BROKEN_REDIS_PROFILE: ConnectionProfile = {
  id: "e2e-broken",
  driver: "redis",
  name: "cold-cache",
  host: "bad-host",
  port: 6379,
  database_name: "0",
  sort_order: 2,
  created_at: "0",
  updated_at: "0",
  read_only: false,
};

/* The keyspace behind redis_scan_page / redis_read_key / redis_exec —
 * one delimited key exercises the tree's folder shaping. */
const REDIS_KEYS: readonly { key: string; keyType: string; value: string }[] = [
  { key: "greeting", keyType: "string", value: "hello from redis" },
  { key: "cart:1", keyType: "string", value: '{"id":1,"items":2}' },
];

/** The redis tree (#2624's universal-node contract): db rows at the
 * root, typed key leaves under a db — the same `db_list_children` the
 * sqlite branch rides, shaped by the UI from these raw rows. */
function redisTreeNodes(parentId: string | null): SqlObjectNode[] {
  if (parentId == null) {
    return [
      {
        id: "redis:db:0",
        name: "db0",
        kind: "database",
        parent_id: null,
        expandable: true,
        badge: `${REDIS_KEYS.length} keys`,
      },
    ];
  }
  return REDIS_KEYS.map((k) => ({
    id: `redis:db:0:key:${k.key}`,
    name: k.key,
    kind: "key" as const,
    parent_id: parentId,
    expandable: false,
    database: "0",
    badge: k.keyType,
  }));
}

/* ------------------------------------------------------------------ */
/* The fake backend: invoke router + call log over the fixture catalog. */
/* ------------------------------------------------------------------ */

export type BackendCall = { cmd: string; args: Record<string, unknown> };

/* #2709 — the id scheme comes from demoCatalog (one definition; the
 * harness mirrors live IPC, which Rust emits). */
const SCHEMA_ID = SQLITE_MAIN_SCHEMA_ID;

function treeNodes(catalog: FixtureTable[], parentId: string | null): SqlObjectNode[] {
  if (parentId == null) {
    return [
      {
        id: SCHEMA_ID,
        name: "main",
        kind: "schema",
        schema: "main",
        parent_id: null,
        expandable: true,
      },
    ];
  }
  if (parentId === SCHEMA_ID) {
    return catalog.map((t) => ({
      id: sqliteRelationId(t.kind, t.name),
      name: t.name,
      kind: t.kind,
      schema: "main",
      parent_id: parentId,
      expandable: true,
    }));
  }
  const table = catalog.find((t) => parentId === sqliteRelationId(t.kind, t.name));
  if (!table) return [];
  return table.columns.map((c) => ({
    id: sqliteColumnId(table.name, c.name),
    name: c.name,
    kind: "column" as const,
    schema: "main",
    parent_id: parentId,
    expandable: false,
  }));
}

/** The streaming batch size — two batches prove the accumulate path. */
const STREAM_BATCH = 2;

/* ------------------------------------------------------------------ */
/* #2087 — the DML preview wire: the stub generates statements in      */
/* dml.rs's SQLite format, and the apply stub parses them back into    */
/* the fixture. Both sides are the harness's, so the pair round-trips. */
/* ------------------------------------------------------------------ */

function lit(v: string): string {
  // #2704 m10: the bare words NULL / true / false are SQLite literals —
  // without the branch the string "NULL" round-tripped as the bare
  // literal NULL and came back null.
  if (v === "NULL" || v === "true" || v === "false") return v;
  if (/^-?\d+(\.\d+)?$/.test(v)) return v;
  return `'${v.replace(/'/g, "''")}'`;
}

function decodeLit(s: string): unknown {
  if (s === "NULL") return null;
  if (s === "true") return 1;
  if (s === "false") return 0;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  return s;
}

/** Split a SET-list on top-level commas (quoted values may hold commas). */
function splitSetList(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    const c = list[i]!;
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"' || c === "`") {
      quote = c;
    } else if (c === "(") depth++;
    else if (c === ")") {
      if (depth > 0) depth--;
    } else if (c === "," && depth === 0) {
      parts.push(list.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(list.slice(start));
  return parts.map((p) => p.trim()).filter((p) => p.length > 0);
}

function planFor(
  req: StagingApplyRequest,
  rows: unknown[][],
): StagingPreview["statements"] {
  const q = (s: string) => `"${s}"`;
  const pkCol = req.primaryKeys[0] ?? "";
  const pkIdx = req.columns.indexOf(pkCol);
  const baseline = (row: number): string[] => {
    const delta = req.originalRowsDelta.find((d) => d.row === row);
    return (delta?.values ?? rows[row] ?? []).map(String);
  };
  const statements: StagingPreviewStatement[] = [];
  // UPDATE — one per modified row, dml.rs's grouping.
  const byRow = new Map<number, { col: number; value: string }[]>();
  for (const { row, col, value } of req.modifiedCells) {
    let mods = byRow.get(row);
    if (!mods) {
      mods = [];
      byRow.set(row, mods);
    }
    mods.push({ col, value });
  }
  for (const [row, mods] of [...byRow].sort((a, b) => a[0] - b[0])) {
    if (req.deletedRowIndices.includes(row)) continue;
    const orig = baseline(row);
    const sets = mods
      .map((m) => `${q(req.columns[m.col] ?? "")} = ${lit(m.value)}`)
      .join(", ");
    statements.push({
      mutationType: "update",
      sql: `UPDATE ${q(req.tableName)} SET ${sets} WHERE ${q(pkCol)} = ${lit(orig[pkIdx] ?? "")}`,
      description: `Update row ${row + 1}`,
    });
  }
  for (const [i, inserted] of req.insertedRows.entries()) {
    statements.push({
      mutationType: "insert",
      sql: `INSERT INTO ${q(req.tableName)} (${req.columns.map(q).join(", ")}) VALUES (${inserted.map(lit).join(", ")})`,
      // dml.rs:207 parity — "Insert new row {i+1}", not the bare label.
      description: `Insert new row ${i + 1}`,
    });
  }
  for (const row of [...req.deletedRowIndices].sort((a, b) => a - b)) {
    const orig = baseline(row);
    statements.push({
      mutationType: "delete",
      sql: `DELETE FROM ${q(req.tableName)} WHERE ${q(pkCol)} = ${lit(orig[pkIdx] ?? "")}`,
      description: `Delete row ${row + 1}`,
    });
  }
  return statements;
}

/** Execute one generated statement against the fixture (#2087 apply stub). */
function applyScriptStatement(t: FixtureTable, stmt: string): void {
  const upd = /^UPDATE "(.+?)" SET (.+) WHERE "(.+?)" = (.+)$/.exec(stmt);
  const del = /^DELETE FROM "(.+?)" WHERE "(.+?)" = (.+)$/.exec(stmt);
  const ins = /^INSERT INTO "(.+?)" \((.+)\) VALUES \((.+)\)$/.exec(stmt);
  if (upd) {
    const [, table, setList, pkCol, pkVal] = upd;
    if (table !== t.name) return;
    const pkIdx = t.columns.findIndex((c) => c.name === pkCol);
    const target = t.rows.findIndex(
      (r) => decodeLit(String(r[pkIdx] ?? "")) === decodeLit(pkVal!),
    );
    if (target < 0) return;
    for (const part of splitSetList(setList!)) {
      const m = /^"(.+?)" = (.+)$/.exec(part.trim());
      if (!m) continue;
      const ci = t.columns.findIndex((c) => c.name === m[1]);
      if (ci >= 0) t.rows[target]![ci] = decodeLit(m[2]!);
    }
  } else if (del) {
    const [, table, pkCol, pkVal] = del;
    if (table !== t.name) return;
    const pkIdx = t.columns.findIndex((c) => c.name === pkCol);
    const target = t.rows.findIndex(
      (r) => decodeLit(String(r[pkIdx] ?? "")) === decodeLit(pkVal!),
    );
    if (target >= 0) t.rows.splice(target, 1);
  } else if (ins) {
    const [, table, colList, valList] = ins;
    if (table !== t.name) return;
    const row: unknown[] = t.columns.map(() => null);
    const values = splitSetList(valList!);
    splitSetList(colList).forEach((c, i) => {
      const m = /^"(.+?)"$/.exec(c.trim());
      const ci = m ? t.columns.findIndex((col) => col.name === m[1]) : -1;
      if (ci >= 0 && i < values.length) row[ci] = decodeLit(values[i]!);
    });
    t.rows.push(row);
  }
}

export type Backend = ReturnType<typeof createBackend>;

export type BackendOverrides = {
  /** The saved profiles `profiles_list` answers with — an empty list is
   * the first launch (the welcome tour's auto-open condition, #2100). */
  profiles?: ConnectionProfile[];
};

export function createBackend(overrides?: BackendOverrides) {
  const calls: BackendCall[] = [];
  const catalog = fixtureCatalog();
  const profiles = overrides?.profiles ?? [FIXTURE_PROFILE];

  function tableOf(name: string): FixtureTable | undefined {
    // #2704 m7: a qualified "main.customers" (or any schema prefix)
    // resolves to its last segment — the fixture is one schema.
    const dot = name.lastIndexOf(".");
    const bare = dot >= 0 ? name.slice(dot + 1) : name;
    return catalog.find((t) => t.name === bare);
  }

  async function invoke(cmd: string, args: Record<string, unknown>): Promise<unknown> {
    calls.push({ cmd, args });
    switch (cmd) {
      /* --- boot --------------------------------------------------- */
      case "app_info":
        return { name: "Querya", stack: "tauri", version: "0.4.0-e2e", os: "linux" };
      case "portable_info":
        // #2106: the e2e runtime runs on OS app-support — no portable badge.
        return { portable: false, dataDir: "/home/e2e/.local/share" };
      case "host_platform":
        return "linux";
      case "update_check":
        return null; // describeUpdate → up-to-date
      case "profiles_startup_error":
        return null; // #2107: querya.db opened → no recovery screen
      case "ext_palette_commands":
        return [];
      case "ext_registry_scan":
        return [];

      /* --- profiles ------------------------------------------------ */
      case "profiles_list":
        return profiles;
      case "profiles_connect_sqlite":
        return FIXTURE_PROFILE;
      // #2111: the redis connect echoes the profile Rust persists; the
      // broken fixture's host is refused — the error scenario's trigger.
      // The wire wraps the fields under `request` (api/redis.ts).
      case "profiles_connect_redis": {
        const req = (args.request ?? {}) as Record<string, unknown>;
        const p = profiles.find((x) => x.id === req.id);
        if (p?.host === "bad-host") {
          throw new Error("Connection refused (os error 111)");
        }
        return {
          ...(p ?? REDIS_PROFILE),
          name: String(req.name ?? p?.name ?? REDIS_PROFILE.name),
          host: String(req.host ?? p?.host ?? REDIS_PROFILE.host),
          port: Number(req.port ?? p?.port ?? REDIS_PROFILE.port),
          database_name: String(req.database ?? p?.database_name ?? "0"),
        } satisfies ConnectionProfile;
      }
      case "db_disconnect":
        return undefined;

      /* --- recency (#2108) ---------------------------------------- */
      case "recent_connections":
        return [];
      case "record_recent_connection":
        return undefined;

      /* --- SQL history (#2081) — fire-and-forget record, list reads --- */
      case "history_record":
        return undefined;
      case "history_list":
        return [];
      case "history_clear":
        return undefined;

      /* --- the event system behind ExtensionsSection's listen() ------ */
      case "plugin:event|listen":
        return "e2e-event"; // the unlisten handle
      case "plugin:event|unlisten":
      case "plugin:event|emit":
        return undefined;
      /* --- TitleBar's window chrome probes ---------------------------- */
      case "plugin:window|is_maximized":
        return false;
      /* --- #2622 native glass chrome (plugin commands) ---------------- */
      case "plugin:liquid-glass|is_glass_supported":
        return false; // e2e runs linux webkit — CSS material stays
      case "plugin:liquid-glass|set_liquid_glass_effect":
        return undefined;

      /* --- schema / browse ------------------------------------------ */
      case "db_list_children": {
        const parentId = (args.parentId as string | null) ?? null;
        // #2111: the redis tree rides the SAME command — the driver
        // decides the shape (redis_object_tree.rs parity).
        if (profiles.some((p) => p.id === args.id && p.driver === "redis")) {
          return redisTreeNodes(parentId);
        }
        return treeNodes(catalog, parentId);
      }
      case "db_list_columns": {
        const t = tableOf(args.table as string);
        if (!t) throw new Error(`e2e backend: no fixture table ${args.table}`);
        const schema: TableSchema = {
          table_name: t.name,
          schema: "main",
          columns: t.columns,
          primary_keys: t.primaryKeys,
        };
        return schema;
      }
      case "db_describe_object": {
        const name = String(args.objectId).split(":").pop();
        const t = tableOf(name ?? "");
        if (!t) throw new Error(`e2e backend: no fixture object ${args.objectId}`);
        return {
          table_name: t.name,
          schema: "main",
          columns: t.columns,
          primary_keys: t.primaryKeys,
        };
      }
      // #2087: the workspace resolves a query target's PKs by NAME.
      case "db_grid_schema": {
        const t = tableOf(args.table as string);
        if (!t) throw new Error(`e2e backend: no fixture table ${args.table}`);
        const schema: TableSchema = {
          table_name: t.name,
          schema: (args.schema as string | null) ?? "main",
          columns: t.columns,
          primary_keys: t.primaryKeys,
        };
        return schema;
      }
      case "db_sqlite_overview": {
        const overview: SqliteOverview = {
          version: "3.45.0",
          page_count: 8,
          page_size: 4096,
          journal_mode: "delete",
          table_count: catalog.filter((t) => t.kind === "table").length,
          file_size_bytes: 32768,
        };
        return overview;
      }

      /* --- query ---------------------------------------------------- */
      case "db_execute_query": {
        const sql = (args.sql as string).trim();
        const channel = args.onEvent as { onmessage?: ((ev: QueryEvent) => void) | null };
        const emit = (ev: QueryEvent) => channel.onmessage?.(ev);
        // Rust's Done skips affected_rows when None — the fake backend
        // omits it the same way (#2709: the wire type is `?: number`).
        const done = (rowCount: number, affected?: number) =>
          emit({
            type: "done",
            row_count: rowCount,
            truncated: false,
            ...(affected !== undefined ? { affected_rows: affected } : {}),
            elapsed_ms: 1,
          });
        if (/sqlite_master/i.test(sql)) {
          const names = catalog.map((t) => [t.name, t.kind] as [string, string]);
          emit({ type: "columns", names: ["name", "type"] });
          done(names.length);
          return undefined;
        }
        // Any SELECT … FROM <table>: `*` projects every column, a column
        // list projects those. Identifiers may be quoted (sqlIdent), and
        // qualified ("main"."customers" / main.customers) — m7: the
        // regex used to miss quoted ids with spaces and schema prefixes.
        const select =
          /^select\s+(.+?)\s+from\s+(?:"([^"]+)"|`([^`]+)`|([\w.]+))/i.exec(sql);
        if (select) {
          // A quoted id keeps its dots; the bare form may be qualified
          // ("main.customers" resolves through tableOf).
          const rawName = select[2] ?? select[3] ?? select[4]!;
          const t = tableOf(rawName);
          if (!t) {
            emit({
              type: "error",
              error: {
                kind: "driver",
                driver: "sqlite",
                message: `no such table: ${rawName}`,
              },
            });
            return undefined;
          }
          const wanted =
            select[1]!.trim() === "*"
              ? t.columns.map((c) => c.name)
              : select[1]!
                  .split(",")
                  .map((c) => c.trim().replace(/^["`]|["`]$/g, ""));
          const project = (row: unknown[]) =>
            wanted.map((name) => {
              const idx = t.columns.findIndex((c) => c.name === name);
              return idx >= 0 ? row[idx] : null;
            });
          emit({ type: "columns", names: wanted });
          const projected = t.rows.map(project);
          for (let i = 0; i < projected.length; i += STREAM_BATCH) {
            emit({
              type: "rows",
              rows: projected.slice(i, i + STREAM_BATCH),
              offset: i,
            });
          }
          done(projected.length);
          return undefined;
        }
        // Any other statement: an affected-rows write shape (no columns).
        const write = /^(update|delete\s+from|insert\s+into)\b/i.exec(sql);
        done(0, write ? 1 : 0);
        return undefined;
      }

      /* --- redis (#2111) — the console's keyspace -------------------- */
      case "redis_scan_page":
        return {
          nextCursor: 0,
          keys: REDIS_KEYS.map((k) => k.key),
          metas: REDIS_KEYS.map((k) => ({
            key: k.key,
            keyType: k.keyType,
            ttl: { kind: "noExpiry" } as const,
          })),
        };
      case "redis_read_key": {
        const hit = REDIS_KEYS.find((k) => k.key === args.key);
        if (!hit) {
          return {
            keyType: "none",
            key: String(args.key ?? ""),
            ttl: { kind: "absent" } as const,
          };
        }
        return {
          keyType: "string",
          key: hit.key,
          ttl: { kind: "noExpiry" } as const,
          value: hit.value,
        };
      }
      case "redis_exec": {
        const argv = (args.args as string[] | undefined) ?? [];
        const cmd = argv[0]?.toUpperCase();
        if (cmd === "GET") {
          const hit = REDIS_KEYS.find((k) => k.key === argv[1]);
          return {
            output: hit?.value ?? "(nil)",
            isError: false,
            latencyMs: 1,
          };
        }
        return {
          output: `(error) ERR unknown command '${cmd ?? ""}'`,
          isError: true,
          latencyMs: 1,
        };
      }

      /* --- extensions host — the hello panel (#1905/#2374) ---------- */
      case "ext_extension_executable":
        return "/e2e/querya-ext-hello-panel";
      case "ext_host_request_consent":
        // The sandbox is enforced on the e2e path — no consent dialog.
        return false;
      case "ext_host_consent_pending":
        return false;
      case "ext_host_consent_settle":
        return undefined;
      case "ext_host_start":
        return {
          sessionId: args.sessionId,
          extensionId:
            (args.handshakeParams as { pluginId?: string } | undefined)
              ?.pluginId ?? "querya.hello-panel",
          protocolVersion: 1,
          executable: "/e2e/querya-ext-hello-panel",
        };
      case "ext_host_call": {
        const method = String(args.method);
        if (method === "panel.get") {
          // The wire delivers the descriptor as JSON — the round-trip
          // mirrors the NDJSON result Rust's host parses (#2310 U12:
          // the sample descriptor IS the binary's panel.get payload).
          return JSON.parse(JSON.stringify(SAMPLE_HELLO_PANEL_DESCRIPTOR));
        }
        if (method === "system.ping") return "pong";
        if (method === "system.shutdown") return { ok: true };
        throw new Error(
          `e2e backend: unhandled extension method "${method}"`,
        );
      }
      case "ext_host_stderr_tail":
        return [];
      case "ext_host_stop":
        return { kind: "exited", code: 0 };

      /* --- staging -------------------------------------------------- */
      // #2087: the preview plan — statements in dml.rs's SQLite format,
      // which the apply stub below parses back into the fixture.
      case "db_preview_staging": {
        const req = args.request as StagingApplyRequest;
        const t = tableOf(req.tableName);
        if (!t)
          throw new Error(
            `e2e backend: preview target ${req.tableName} not in fixture`,
          );
        const statements = planFor(req, t.rows);
        const lines = ["BEGIN;"];
        for (const s of statements) lines.push(`${s.sql};`);
        lines.push("COMMIT;");
        const preview: StagingPreview = {
          dialect: "sqlite",
          tableName: req.tableName,
          schema: req.schema ?? null,
          statements,
          hasPrimaryKey: req.primaryKeys.length > 0,
          transactionSql: `${lines.join("\n")}\n`,
        };
        return preview;
      }
      case "db_apply_staging": {
        const req = args.request as StagingApplyRequest;
        const t = tableOf(req.tableName);
        if (!t) throw new Error(`e2e backend: apply target ${req.tableName} not in fixture`);
        // #2087: the reviewed apply carries the dialog's (possibly edited)
        // statements — they execute verbatim.
        if (req.scriptStatements) {
          let applied = 0;
          for (const stmt of req.scriptStatements) {
            applyScriptStatement(t, stmt);
            applied += 1;
          }
          // The fixture always matches — rowsAffected mirrors the count.
          return {
            statementsApplied: applied,
            rowsAffected: applied,
            unmatchedStatements: 0,
          } satisfies ApplyResult;
        }
        let statements = 0;
        const rows = t.rows.map((r) => [...(r as unknown[])]);
        for (const { row, col, value } of req.modifiedCells) {
          rows[row]![col] = value;
          statements += 1;
        }
        for (const row of [...req.deletedRowIndices].sort((a, b) => b - a)) {
          rows.splice(row, 1);
          statements += 1;
        }
        for (const inserted of req.insertedRows) {
          rows.push(inserted);
          statements += 1;
        }
        t.rows = rows;
        // The fixture always matches — rowsAffected mirrors the count.
        return {
          statementsApplied: statements,
          rowsAffected: statements,
          unmatchedStatements: 0,
        } satisfies ApplyResult;
      }

      default:
        // Fail loud: a new component touching a command the harness does
        // not serve is a harness gap, not a silent undefined.
        throw new Error(`e2e backend: unhandled invoke "${cmd}"`);
    }
  }

  function callsFor(cmd: string): BackendCall[] {
    return calls.filter((c) => c.cmd === cmd);
  }

  return { invoke, calls, callsFor, catalog, tableOf };
}

/* The module the whole frontend imports its runtime from. `fakeTauriCore`
   is what the test file feeds to vi.mock("@tauri-apps/api/core"). */
let backend = createBackend();

/** transformCallback id registry — the stub's only state. */
const callbacks = new Map<unknown, string>();

export function getBackend(): Backend {
  return backend;
}

export function resetBackend(overrides?: BackendOverrides): Backend {
  backend = createBackend(overrides);
  return backend;
}

export function fakeTauriCore() {
  return {
    invoke: (cmd: string, args?: Record<string, unknown>) =>
      getBackend().invoke(cmd, args ?? {}),
    // The real Channel hands Rust-side events to `onmessage`; the backend
    // emits through the very object it receives as the `onEvent` arg.
    Channel: class FakeChannel {
      onmessage: ((ev: unknown) => void) | null = null;
    },
  };
}

/* ------------------------------------------------------------------ */
/* jsdom stubs — the APIs a bare jsdom lacks that the UI touches.      */
/* ------------------------------------------------------------------ */

function fake2dContext(canvas: HTMLCanvasElement) {
  const target: Record<string, unknown> = {
    canvas,
    measureText: (text: string) => ({
      width: (text?.length ?? 0) * 7,
      actualBoundingBoxAscent: 8,
      actualBoundingBoxDescent: 2,
    }),
    createLinearGradient: () => ({ addColorStop() {} }),
    createRadialGradient: () => ({ addColorStop() {} }),
    createPattern: () => null,
    getLineDash: () => [],
    isPointInPath: () => false,
    isPointInStroke: () => false,
    getImageData: (_x: number, _y: number, w: number, h: number) => ({
      data: new Uint8ClampedArray(Math.max(1, w * h * 4)),
      width: w,
      height: h,
    }),
  };
  return new Proxy(target, {
    get: (t, p) => (p in t ? t[p as string] : () => undefined),
    set: (t, p, v) => {
      t[p as string] = v;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

export function installDomStubs() {
  // index.html ships the portal div glide's overlay editor renders into —
  // the jsdom mount has no index.html, so create it.
  if (!document.getElementById("portal")) {
    const portal = document.createElement("div");
    portal.id = "portal";
    document.body.append(portal);
  }
  // jsdom ships no navigator.clipboard — the grid's copy-as flows (#2082)
  // record what they wrote so a test can assert the TSV/CSV/JSON text.
  if (typeof globalThis.navigator.clipboard === "undefined") {
    const writes: string[] = [];
    Object.defineProperty(globalThis.navigator, "clipboard", {
      value: {
        writeText: (text: string) => {
          writes.push(text);
          return Promise.resolve();
        },
      },
      configurable: true,
      writable: true,
    });
    (window as unknown as Record<string, unknown>).__CLIPBOARD_WRITES__ = writes;
  }
  // The webview's runtime object. "@tauri-apps/api/event" (and anything
  // else reaching past the mocked "@tauri-apps/api/core" module — pnpm
  // hands the package's internal relative imports a separate module
  // instance) reads window.__TAURI_INTERNALS__ directly: transformCallback,
  // and the plugin:event|* invokes behind listen()/unlisten().
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
    // #2622: the liquid-glass wrapper's setLiquidGlassEffect reads the
    // current window label off this metadata (getCurrentWindow()).
    metadata: { currentWindow: { label: "main" } },
    invoke: (cmd: string, args?: Record<string, unknown>) =>
      getBackend().invoke(cmd, args ?? {}),
    transformCallback: (callback: unknown, _once?: boolean) => {
      // The backend never evals the id (no real Rust side); handing it
      // back untouched is enough for listen()'s plugin:event|listen call.
      callbacks.set(callback, (callbacks.size + 1).toString());
      return callbacks.get(callback)!;
    },
  };
  // The event plugin's own internals — _unlisten() reads unregisterListener
  // off window when the listener's component unmounts (the real webview
  // injects it; jsdom has neither).
  (window as unknown as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: () => undefined,
    registerListener: () => undefined,
  };
  // The shell/folders/preferences stores read localStorage at setup —
  // the ConnectionsPanel.test.ts precedent supplies an in-memory stand-in
  // when the environment has none.
  if (typeof (globalThis as { localStorage?: unknown }).localStorage === "undefined") {
    const mem = new Map<string, string>();
    const stub = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => void mem.set(k, String(v)),
      removeItem: (k: string) => void mem.delete(k),
      clear: () => mem.clear(),
      key: (i: number) => [...mem.keys()][i] ?? null,
      get length() {
        return mem.size;
      },
    };
    (globalThis as Record<string, unknown>).localStorage = stub;
  }
  if (typeof window.ResizeObserver !== "function") {
    // Functional: glide's InfiniteScroller gates its canvas on a measured
    // size (useResizeDetector), so a never-firing stub would render no grid.
    window.ResizeObserver = class {
      callback: (entries: unknown[], observer: unknown) => void;
      constructor(callback: (entries: unknown[], observer: unknown) => void) {
        this.callback = callback;
      }
      observe(target: unknown) {
        const rect = {
          width: 640,
          height: 480,
          top: 0,
          left: 0,
          right: 640,
          bottom: 480,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
        queueMicrotask(() =>
          this.callback(
            [
              {
                target,
                contentRect: rect,
                borderBoxSize: [{ inlineSize: 640, blockSize: 480 }],
                contentBoxSize: [{ inlineSize: 640, blockSize: 480 }],
                intersectionRatio: 1,
              },
            ],
            this,
          ),
        );
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof window.ResizeObserver;
  }
  if (typeof window.matchMedia !== "function") {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      onchange: null,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  }
  // #2612 wave 2b: the bitoflab lens (attachGlass) gates its canvas on
  // IntersectionObserver — jsdom ships neither, so the tab strip's lens
  // attach threw on every home surface. Stubbed FUNCTIONAL (#2704 m9: a
  // never-firing observe() left every IO-gated path untested in e2e):
  // it reports the canvas "visible" (isIntersecting true) on the next
  // microtask, the only path the lens takes when it is ready to paint.
  if (typeof window.IntersectionObserver !== "function") {
    window.IntersectionObserver = class {
      callback: (entries: IntersectionObserverEntry[], observer: unknown) => void;
      constructor(callback: (entries: IntersectionObserverEntry[], observer: unknown) => void) {
        this.callback = callback;
      }
      observe(target: Element) {
        queueMicrotask(() =>
          this.callback(
            [
              {
                target,
                isIntersecting: true,
                intersectionRatio: 1,
                boundingClientRect: target.getBoundingClientRect(),
                intersectionRect: target.getBoundingClientRect(),
                rootBounds: null,
                time: 0,
              } as IntersectionObserverEntry,
            ],
            this,
          ),
        );
      }
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    } as unknown as typeof window.IntersectionObserver;
  }
  // glide paints through a 2d context jsdom does not have.
  // `function` + `this`: glide calls getContext as a method on its canvases.
  HTMLCanvasElement.prototype.getContext = function getContext(
    this: HTMLCanvasElement,
    kind: string,
  ) {
    return kind === "2d" ? fake2dContext(this) : null;
  } as unknown as typeof HTMLCanvasElement.prototype.getContext;
  // jsdom reports zero box sizes; glide's scroller renders no canvas until
  // clientWidth/Height are non-zero (the InfiniteScroller gate), and its
  // mouse mapping divides by getBoundingClientRect().width — a zero rect
  // makes every click land at x = Infinity.
  for (const [prop, value] of [
    ["clientWidth", 640],
    ["clientHeight", 480],
    ["offsetWidth", 640],
    ["offsetHeight", 480],
  ] as const) {
    Object.defineProperty(window.HTMLElement.prototype, prop, {
      configurable: true,
      get() {
        return value;
      },
    });
  }
  // CodeMirror's text measurement calls Range.getClientRects — jsdom has no
  // Range implementation of it (the measure runs in an rAF after the test).
  const rangeProto = window.Range?.prototype as
    | { getClientRects?: () => unknown }
    | undefined;
  if (rangeProto && typeof rangeProto.getClientRects !== "function") {
    rangeProto.getClientRects = () => [];
  }
  // jsdom lacks element scrolling — glide's focus/scrollIntoView paths call it.
  for (const fn of ["scrollTo", "scrollBy", "scrollIntoView"] as const) {
    (window.Element.prototype as unknown as Record<string, unknown>)[fn] = () => undefined;
  }
  window.Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
    return {
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 640,
      bottom: 480,
      width: 640,
      height: 480,
      toJSON: () => ({}),
    } as DOMRect;
  };
}

/* ------------------------------------------------------------------ */
/* Mount + settle helpers.                                             */
/* ------------------------------------------------------------------ */

export type E2eApp = {
  wrapper: ReturnType<typeof mount>;
  pinia: Pinia;
  backend: Backend;
  /** flushPromises + nextTick — one settle round for promise chains. */
  settle: () => Promise<void>;
  /** Poll `cond` until truthy (real timers — React/rAF paths included). */
  until: (cond: () => unknown, what?: string, timeoutMs?: number) => Promise<void>;
  byTestId: (testId: string) => HTMLElement | null;
  allByTestId: (testId: string) => HTMLElement[];
};

export async function mountE2eApp(
  overrides?: BackendOverrides,
): Promise<E2eApp> {
  installDomStubs();
  const backend = resetBackend(overrides);
  const pinia = createPinia();
  setActivePinia(pinia);
  const { default: App } = await import("../App.vue");
  const wrapper = mount(App, {
    global: { plugins: [pinia] },
    attachTo: document.body,
  });

  const settle = async () => {
    await flushPromises();
    await nextTick();
    await flushPromises();
  };

  const until: E2eApp["until"] = async (cond, what = "condition", timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await settle();
      let ok: boolean;
      try {
        ok = Boolean(cond());
      } catch (e) {
        // #2704 m8: a broken condition (a TypeError inside it) used to
        // masquerade as "timed out" — rethrow so the test says what broke.
        throw new Error(
          `e2e: condition for ${what} threw: ${
            e instanceof Error ? e.message : String(e)
          }`,
          { cause: e },
        );
      }
      if (ok) return;
      if (Date.now() > deadline) throw new Error(`e2e: timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  const byTestId = (testId: string) =>
    document.body.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  const allByTestId = (testId: string) =>
    Array.from(document.body.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`));

  return { wrapper, pinia, backend, settle, until, byTestId, allByTestId };
}