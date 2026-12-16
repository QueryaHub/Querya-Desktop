import type { SqlObjectKind } from "../../api/connection";
import type { QueryaIconName } from "./registry";

/** Folder display names → Flutter QueryaIcons group glyphs. */
/** Keys must match Rust `SchemaFolderKind::label` / Flutter folder titles. */
const FOLDER_ICONS: Record<string, QueryaIconName> = {
  Tables: "tableGroup",
  Views: "viewGroup",
  "Materialized views": "materializedViewGroup",
  Functions: "functionGroup",
  Sequences: "sequenceGroup",
  Indexes: "index",
  Triggers: "trigger",
  Types: "type",
};

/**
 * Per-(kind,name) memo (#2046): a 1000-table schema re-resolves the same
 * handful of mappings on every tree render. Bounded — schemas are small,
 * and the cap keeps a pathological tree from growing it forever.
 */
const iconMemo = new Map<string, QueryaIconName>();
const ICON_MEMO_CAP = 2000;

/** Map a tree node to a Querya icon (Flutter `QueryaIcons` parity). */
export function iconForObjectNode(
  kind: SqlObjectKind,
  name?: string,
): QueryaIconName {
  const key = `${kind}\u0000${name ?? ""}`;
  const hit = iconMemo.get(key);
  if (hit !== undefined) return hit;
  const icon = resolveIcon(kind, name);
  if (iconMemo.size >= ICON_MEMO_CAP) iconMemo.clear();
  iconMemo.set(key, icon);
  return icon;
}

function resolveIcon(kind: SqlObjectKind, name?: string): QueryaIconName {
  if (kind === "folder") {
    return (name && FOLDER_ICONS[name]) || "folder";
  }
  switch (kind) {
    /* #2109 — PG database level + tool rows: storage_rounded /
     * extension_rounded / hub_rounded (querya_icons.dart:12,16-17). */
    case "database":
      return "database";
    case "extension":
      return "extension";
    case "foreign_data":
      return "network";
    /* #2109 — the "Schemas (N)" group row under a PG database:
     * account_tree (querya_icons.dart:13 schemasFolder,
     * connections_panel_pg_tree.dart:324). */
    case "schemas":
      return "schemas";
    case "schema":
      return "schema";
    case "table":
      return "table";
    case "view":
      return "view";
    case "materialized_view":
      return "materializedView";
    case "function":
    case "procedure":
      return "function";
    case "sequence":
      return "sequence";
    case "index":
      return "index";
    case "trigger":
      return "trigger";
    case "type":
      return "type";
    case "column":
      return "column";
    /* #2624 — the NoSQL leaves: the collection is the documents'
     * container, the key the value pane's subject. */
    case "collection":
      return "collection";
    case "key":
      return "key";
    default:
      return "table";
  }
}

/** @deprecated Prefer QueryaDriverIcon — kept for tests of Material fallbacks. */
export function iconForDriver(
  driver: string,
  opts?: { mock?: boolean },
): QueryaIconName {
  if (opts?.mock) return "demo";
  switch (driver) {
    case "postgres":
    case "postgresql":
      return "database";
    case "sqlite":
      return "sqlite";
    case "mysql":
      return "tableGroup";
    case "redis":
      return "redis";
    case "mongodb":
      return "mongo";
    default:
      return "extension";
  }
}
