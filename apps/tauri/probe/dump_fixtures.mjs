//! #2628 perf review — dump the DOGFOOD data into a fixture the probe
//! backend serves: the 5 saved profiles (querya.db) + each driver's
//! universal tree, shaped exactly like the Rust providers return it
//! (object_tree.rs id grammar, is_expandable set, #2624 badges).
//!
//! Run: `node probe/dump_fixtures.mjs` → probe/fixtures.json
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = `${process.env.HOME}/.local/share/querya_desktop`;

const sh = (bin, args) =>
  execFileSync(bin, args, { encoding: "utf8", maxBuffer: 64 << 20 });
const docker = (container, args) =>
  sh("docker", ["exec", "-i", container, ...args]);

// #2704 m11: the rig's ONE enc_segment — the Rust grammar of
// object_tree.rs, shared with the probe backend so the two copies cannot
// drift (this script used to carry its own).
import { enc } from "./encSegment.ts";

/** The is_expandable set (object_tree.rs:189). */
const EXPANDABLE = new Set([
  "database",
  "schema",
  "folder",
  "schemas",
  "table",
  "view",
  "materialized_view",
]);

/** SqlObjectNode serde shape — snake_case parent_id, skipped Nones. */
function node(
  id,
  name,
  kind,
  { schema = null, database = null, parent = null, badge = null } = {},
) {
  const n = { id, name, kind, expandable: EXPANDABLE.has(kind) };
  if (schema != null) n.schema = schema;
  if (database != null) n.database = database;
  if (parent != null) n.parent_id = parent;
  if (badge != null) n.badge = badge;
  return n;
}

/* ---------------- postgres ---------------- */

const PG_DBS = ["postgres", "querya", "analytics"]; // non-template, sorted
const pgQ = (db, sql) =>
  docker("querya-postgres", [
    "psql",
    "-U",
    "querya",
    "-d",
    db,
    "-tAc",
    sql,
  ]).trim();

function pgTree(_connId) {
  const roots = [];
  const byParent = {};
  const push = (parentId, n) => {
    (byParent[parentId] ??= []).push(n);
  };
  for (const db of PG_DBS) {
    const dbId = `postgres:database:${enc(db)}`;
    roots.push(node(dbId, db, "database", { parent: null }));
    // DbTool rows first (pg_extension / foreign data), then Schemas (N).
    push(
      dbId,
      node(`postgres:extension:${enc(db)}`, "Extensions", "extension", {
        database: db,
        parent: dbId,
      }),
    );
    push(
      dbId,
      node(`postgres:foreign_data:${enc(db)}`, "Foreign data", "foreign_data", {
        database: db,
        parent: dbId,
      }),
    );
    const schemas = pgQ(
      db,
      `SELECT nspname FROM pg_namespace
        WHERE nspname NOT IN ('pg_catalog','information_schema','pg_toast')
          AND nspname NOT LIKE 'pg\\_temp%' ESCAPE '\\'
          AND nspname NOT LIKE 'pg\\_toast\\_temp%' ESCAPE '\\'
        ORDER BY nspname`,
    )
      .split("\n")
      .filter(Boolean);
    if (schemas.length > 0) {
      const folderId = `postgres:schemas:${enc(db)}`;
      push(
        dbId,
        node(folderId, `Schemas (${schemas.length})`, "schemas", {
          database: db,
          parent: dbId,
        }),
      );
      for (const schema of schemas) {
        const schemaId = `postgres:schema:${enc(db)}:${enc(schema)}`;
        push(
          folderId,
          node(schemaId, schema, "schema", { parent: folderId }),
        );
        const FOLDERS = [
          ["tables", "Tables"],
          ["views", "Views"],
          ["materialized_views", "Materialized views"],
          ["functions", "Functions"],
          ["sequences", "Sequences"],
          ["indexes", "Indexes"],
          ["triggers", "Triggers"],
          ["types", "Types"],
        ];
        for (const [key, label] of FOLDERS) {
          const fid = `postgres:folder:${enc(db)}:${enc(schema)}:${key}`;
          push(
            schemaId,
            node(fid, label, "folder", { schema, database: db, parent: schemaId }),
          );
        }
        // One query per folder — the dump is a one-shot tool, not a hot
        // path; per-folder SQL mirrors list_folder_children's catalog walks.
        const KIND_OF = {
          tables: "table",
          views: "view",
          materialized_views: "materialized_view",
          functions: "function",
          sequences: "sequence",
          indexes: "index",
          triggers: "trigger",
          types: "type",
        };
        for (const [key] of FOLDERS) {
          const sql = FOLDER_SQL[key](schema);
          const rows = sql ? pgRows(db, sql) : [];
          const fid = `postgres:folder:${enc(db)}:${enc(schema)}:${key}`;
          const kind = KIND_OF[key];
          for (const r of rows) {
            const name = r[0];
            const table = r[1] ?? null; // index/trigger rows carry their table
            const nid =
              kind === "index" || kind === "trigger"
                ? `postgres:${kind}:${enc(db)}:${enc(schema)}:${enc(table)}:${enc(name)}`
                : `postgres:${kind}:${enc(db)}:${enc(schema)}:${enc(name)}`;
            push(
              fid,
              node(nid, name, kind, { schema, database: db, parent: fid }),
            );
            if (EXPANDABLE.has(kind)) {
              const cols = pgRows(
                db,
                `SELECT a.attname
                   FROM pg_attribute a
                   JOIN pg_class c ON c.oid=a.attrelid
                   JOIN pg_namespace n ON n.oid=c.relnamespace
                  WHERE n.nspname='${schema}' AND c.relname='${name}'
                    AND a.attnum > 0 AND NOT a.attisdropped
                  ORDER BY a.attnum`,
              );
              for (const [col] of cols) {
                push(
                  nid,
                  node(
                    `postgres:${kind}:${enc(db)}:${enc(schema)}:${enc(name)}:${enc(col)}`,
                    col,
                    "column",
                    { schema, database: db, parent: nid },
                  ),
                );
              }
            }
          }
        }
      }
    }
  }
  return { roots, byParent };
}

function pgRows(db, sql) {
  const out = docker("querya-postgres", [
    "psql",
    "-U",
    "querya",
    "-d",
    db,
    "-tA",
    "-F",
    "\t",
    "-c",
    sql,
  ]).trim();
  if (!out) return [];
  return out.split("\n").map((l) => l.split("\t"));
}

const FOLDER_SQL = {
  tables: (s) =>
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='${s}' AND c.relkind IN ('r','p') AND NOT c.relispartition
      ORDER BY c.relname`,
  views: (s) =>
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='${s}' AND c.relkind='v' ORDER BY c.relname`,
  materialized_views: (s) =>
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='${s}' AND c.relkind='m' ORDER BY c.relname`,
  functions: (s) =>
    `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='${s}' AND p.prokind='f' ORDER BY p.proname`,
  sequences: (s) =>
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='${s}' AND c.relkind='S' ORDER BY c.relname`,
  indexes: (s) =>
    `SELECT i.relname, c.relname
       FROM pg_index x
       JOIN pg_class c ON c.oid=x.indrelid
       JOIN pg_class i ON i.oid=x.indexrelid
       JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='${s}' AND c.relkind IN ('r','m','p')
      ORDER BY c.relname, i.relname`,
  triggers: (s) =>
    `SELECT t.tgname, c.relname
       FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
       JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='${s}' AND NOT t.tgisinternal
      ORDER BY c.relname, t.tgname`,
  types: (s) =>
    `SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
      WHERE n.nspname='${s}' AND t.typtype IN ('c','d','e','r','m')
      ORDER BY t.typname`,
};

/* ---------------- mysql ---------------- */

const MY = (sql) =>
  docker("querya-mysql", [
    "sh",
    "-c",
    `mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -B -e "${sql.replaceAll('"', '\\"')}"`,
  ]);

function mysqlTree(_connId) {
  const roots = [];
  const byParent = {};
  const push = (parentId, n) => {
    (byParent[parentId] ??= []).push(n);
  };
  const schemas = MY(
    `SELECT SCHEMA_NAME FROM information_schema.SCHEMATA
      WHERE SCHEMA_NAME NOT IN ('information_schema','mysql','performance_schema','sys')
      ORDER BY SCHEMA_NAME`,
  )
    .split("\n")
    .filter(Boolean);
  for (const schema of schemas) {
    const sid = `mysql:schema:${enc(schema)}`;
    roots.push(node(sid, schema, "schema", { parent: null }));
    const tables = MY(
      `SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES
        WHERE TABLE_SCHEMA='${schema}' ORDER BY TABLE_TYPE, TABLE_NAME`,
    )
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split("\t"));
    for (const [name, type] of tables) {
      const kind = type === "VIEW" || type === "SYSTEM VIEW" ? "view" : "table";
      const nid = `mysql:${kind}:${enc(schema)}:${enc(name)}`;
      push(sid, node(nid, name, kind, { schema, parent: sid }));
      const cols = MY(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA='${schema}' AND TABLE_NAME='${name}'
          ORDER BY ORDINAL_POSITION`,
      )
        .split("\n")
        .filter(Boolean);
      for (const col of cols) {
        push(
          nid,
          node(
            `mysql:${kind}:${enc(schema)}:${enc(name)}:${enc(col)}`,
            col,
            "column",
            { schema, parent: nid },
          ),
        );
      }
    }
    const routines = MY(
      `SELECT ROUTINE_NAME, ROUTINE_TYPE FROM information_schema.ROUTINES
        WHERE ROUTINE_SCHEMA='${schema}'
        ORDER BY CASE ROUTINE_TYPE WHEN 'PROCEDURE' THEN 0 ELSE 1 END, ROUTINE_NAME`,
    )
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split("\t"));
    for (const [name, rtype] of routines) {
      const kind = rtype === "PROCEDURE" ? "procedure" : "function";
      push(
        sid,
        node(`mysql:${kind}:${enc(schema)}:${enc(name)}`, name, kind, {
          schema,
          parent: sid,
        }),
      );
    }
  }
  return { roots, byParent };
}

/* ---------------- mongo ---------------- */

function mongoTree(_connId) {
  const roots = [];
  const byParent = {};
  const push = (parentId, n) => {
    (byParent[parentId] ??= []).push(n);
  };
  const dbs = docker("querya-mongo", [
    "mongosh",
    "--quiet",
    "-u",
    "querya",
    "-p",
    "querya",
    "--authenticationDatabase",
    "admin",
    "--eval",
    `db.adminCommand({listDatabases:1}).databases
       .map(d=>d.name).filter(n=>!n.startsWith("system.")).sort().join("\\n")`,
  ])
    .split("\n")
    .filter(Boolean);
  for (const db of dbs) {
    const dbId = `mongo:db:${enc(db)}`;
    roots.push(node(dbId, db, "database", { parent: null }));
    // getCollectionInfos can 404-auth on db-internal dbs (config); the
    // provider degrades the same way (stats failure blanks the badge).
    const colls = docker("querya-mongo", [
      "mongosh",
      "--quiet",
      "-u",
      "querya",
      "-p",
      "querya",
      "--authenticationDatabase",
      "admin",
      "--eval",
      `try {
         const d = db.getSiblingDB("${db}");
         JSON.stringify(d.getCollectionNames().map(name => {
           let count = null;
           try { count = d.getCollection(name).countDocuments(); } catch (e) {}
           return { name, count };
         }));
       } catch (e) { "[]" }`,
    ]).trim();
    let list = [];
    try {
      list = JSON.parse(colls || "[]");
    } catch {
      list = [];
    }
    for (const c of list) {
      push(
        dbId,
        node(`mongo:db:${enc(db)}:coll:${enc(c.name)}`, c.name, "collection", {
          database: db,
          parent: dbId,
          badge: c.count != null ? String(c.count) : null,
        }),
      );
    }
  }
  return { roots, byParent };
}

/* ---------------- redis ---------------- */

function redisTree(_connId) {
  const roots = [];
  const byParent = {};
  const push = (parentId, n) => {
    (byParent[parentId] ??= []).push(n);
  };
  const info = docker("querya-redis", ["redis-cli", "info", "keyspace"]).trim();
  for (const line of info.split("\n")) {
    const m = /^db(\d+):keys=(\d+)/.exec(line.trim());
    if (!m) continue;
    const db = Number(m[1]);
    const keys = Number(m[2]);
    if (keys <= 0) continue; // active_keyspaces hides empty dbs
    const dbId = `redis:db:${db}`;
    roots.push(
      node(dbId, `db${db}`, "database", {
        parent: null,
        badge: `${keys} ${keys === 1 ? "key" : "keys"}`,
      }),
    );
    const keyList = docker("querya-redis", [
      "redis-cli",
      "--no-raw",
      "keys",
      "*",
    ])
      .split("\n")
      .filter(Boolean);
    // --no-raw prints `N) "key"` — strip the index and one quote layer.
    for (const line of keyList) {
      const key = line
        .replace(/^\s*\d+\)\s*/, "")
        .replace(/^"(.*)"$/, "$1")
        .replace(/\\"/g, '"');
      const type = docker("querya-redis", [
        "redis-cli",
        "type",
        key,
      ]).trim();
      push(
        dbId,
        node(`redis:db:${db}:key:${enc(key)}`, key, "key", {
          database: String(db),
          parent: dbId,
          badge: type,
        }),
      );
    }
  }
  return { roots, byParent };
}

/* ---------------- clickhouse (extension driver wire) ---------------- */

function clickhouseTree(_connId) {
  const roots = [];
  const byParent = {};
  const push = (parentId, n) => {
    (byParent[parentId] ??= []).push(n);
  };
  const dbs = docker("querya-clickhouse", [
    "clickhouse-client",
    "--query",
    `SELECT name FROM system.databases
      WHERE name NOT IN ('system','information_schema','INFORMATION_SCHEMA')
      ORDER BY name`,
  ])
    .split("\n")
    .filter(Boolean);
  for (const db of dbs) {
    const dbId = `clickhouse:database:${enc(db)}`;
    roots.push(node(dbId, db, "database", { parent: null }));
    const tables = docker("querya-clickhouse", [
      "clickhouse-client",
      "--query",
      `SELECT name FROM system.tables WHERE database='${db}' ORDER BY name`,
    ])
      .split("\n")
      .filter(Boolean);
    for (const t of tables) {
      const tid = `clickhouse:table:${enc(db)}.${enc(t)}`;
      push(dbId, node(tid, t, "table", { database: db, parent: dbId }));
      const cols = docker("querya-clickhouse", [
        "clickhouse-client",
        "--query",
        `SELECT name FROM system.columns WHERE database='${db}' AND table='${t}' ORDER BY position`,
      ])
        .split("\n")
        .filter(Boolean);
      for (const col of cols) {
        push(
          tid,
          node(`clickhouse:table:${enc(db)}.${enc(t)}:${enc(col)}`, col, "column", {
            database: db,
            parent: tid,
          }),
        );
      }
    }
  }
  return { roots, byParent };
}

/* ---------------- assemble ---------------- */

const profileJson = sh("sqlite3", [
  "-json",
  join(DATA_DIR, "querya.db"),
  `SELECT id, driver, name, host, port, database_name AS databaseName,
          username, environment, folder_id AS folderId, sort_order AS sortOrder,
          created_at AS createdAt, updated_at AS updatedAt, read_only AS readOnly,
          path, extension_id AS extensionId, driver_options AS driverOptions,
          connection_string AS connectionString, ssl_mode AS sslMode
     FROM connections ORDER BY sort_order, name`,
]);
const profiles = JSON.parse(profileJson).map((p) => ({
  id: p.id,
  driver: p.driver,
  name: p.name,
  host: p.host,
  port: p.port,
  database_name: p.databaseName,
  username: p.username,
  environment: p.environment,
  folder_id: p.folderId,
  sort_order: p.sortOrder,
  created_at: p.createdAt,
  updated_at: p.updatedAt,
  read_only: p.readOnly === 1,
  path: p.path,
  extension_id: p.extensionId,
  driver_options: p.driverOptions,
  connection_string: p.connectionString,
  ssl_mode: p.sslMode,
}));

const byDriver = { postgres: pgTree, mysql: mysqlTree, mongo: mongoTree, redis: redisTree, clickhouse: clickhouseTree };
const trees = {};
for (const p of profiles) {
  const fn = byDriver[p.driver];
  if (!fn) throw new Error(`no tree dumper for driver ${p.driver}`);
  trees[p.id] = fn(p.id);
}

// Mongo documents for the collection-switch scenario (first 12 per coll).
const mongoDocs = {};
{
  const evalJs = `
    const out = {};
    for (const d of db.adminCommand({listDatabases:1}).databases) {
      if (d.name.startsWith("system.")) continue;
      out[d.name] = {};
      try {
        const handle = db.getSiblingDB(d.name);
        for (const c of handle.getCollectionNames()) {
          try {
            out[d.name][c] = handle.getCollection(c)
              .find().limit(12).toArray().map(doc => JSON.stringify(doc));
          } catch (e) {}
        }
      } catch (e) {}
    }
    JSON.stringify(out)`;
  const raw = docker("querya-mongo", [
    "mongosh",
    "--quiet",
    "-u",
    "querya",
    "-p",
    "querya",
    "--authenticationDatabase",
    "admin",
    "--eval",
    evalJs,
  ]).trim();
  try {
    Object.assign(mongoDocs, JSON.parse(raw));
  } catch {
    /* documents stay empty — the switch scenario still exercises panes */
  }
}

// Redis values for the key-open scenario (small payloads).
const redisValues = {};
{
  const keys = docker("querya-redis", ["redis-cli", "keys", "*"])
    .split("\n")
    .filter(Boolean);
  for (const key of keys) {
    const type = docker("querya-redis", ["redis-cli", "type", key]).trim();
    let value = "";
    if (type === "string") value = docker("querya-redis", ["redis-cli", "get", key]).trim();
    redisValues[key] = { type, value: value.slice(0, 200) };
  }
}

const out = { profiles, trees, mongoDocs, redisValues };
writeFileSync(join(here, "fixtures.json"), JSON.stringify(out, null, 1));
const counts = Object.entries(trees).map(
  ([id, t]) =>
    `${id.slice(0, 8)}: ${t.roots.length} roots / ${Object.keys(t.byParent).length} groups`,
);
console.log(`profiles: ${profiles.length}`);
console.log(counts.join("\n"));
console.log(`mongoDocs dbs: ${Object.keys(mongoDocs).length}`);
console.log(`redisValues keys: ${Object.keys(redisValues).length}`);