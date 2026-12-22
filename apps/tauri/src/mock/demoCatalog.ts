/** Offline demo catalog for UI-core review (no live DB). */

import type { ErdSchema, SqlObjectNode } from "../api/connection";

export type DemoColumn = {
  name: string;
  data_type: string;
  is_primary_key: boolean;
  is_nullable: boolean;
};

export type DemoObject = {
  name: string;
  kind: "table" | "view";
  columns: DemoColumn[];
  rows: unknown[][];
};

export type DemoConnection = {
  id: string;
  name: string;
  driver: "sqlite";
  path: string;
  objects: DemoObject[];
};

const users: DemoObject = {
  name: "users",
  kind: "table",
  columns: [
    { name: "id", data_type: "INTEGER", is_primary_key: true, is_nullable: false },
    { name: "username", data_type: "TEXT", is_primary_key: false, is_nullable: false },
    { name: "email", data_type: "TEXT", is_primary_key: false, is_nullable: false },
    { name: "full_name", data_type: "TEXT", is_primary_key: false, is_nullable: true },
    { name: "city", data_type: "TEXT", is_primary_key: false, is_nullable: true },
    { name: "is_active", data_type: "INTEGER", is_primary_key: false, is_nullable: false },
    { name: "created_at", data_type: "DATETIME", is_primary_key: false, is_nullable: false },
  ],
  rows: [
    [1, "ada", "ada@ex.com", "Ada Lovelace", "London", 1, "2024-01-02 10:00:00"],
    [2, "bob", "bob@ex.com", "Bob Builder", "Berlin", 1, "2024-02-11 12:30:00"],
    [3, "cara", "cara@ex.com", null, "Oslo", 0, "2024-03-05 09:15:00"],
    [4, "dan", "dan@ex.com", "Dan Park", "Tokyo", 1, "2024-04-18 18:45:00"],
    [5, "eve", "eve@ex.com", "Eve North", "Seoul", 1, "2024-05-01 08:00:00"],
  ],
};

const products: DemoObject = {
  name: "products",
  kind: "table",
  columns: [
    { name: "id", data_type: "INTEGER", is_primary_key: true, is_nullable: false },
    { name: "sku", data_type: "TEXT", is_primary_key: false, is_nullable: false },
    { name: "title", data_type: "TEXT", is_primary_key: false, is_nullable: false },
    { name: "price", data_type: "REAL", is_primary_key: false, is_nullable: false },
  ],
  rows: [
    [10, "SKU-1", "Notebook", 12.5],
    [11, "SKU-2", "Pen set", 4.2],
    [12, "SKU-3", "Desk lamp", 39.0],
  ],
};

const orders: DemoObject = {
  name: "orders",
  kind: "table",
  columns: [
    { name: "id", data_type: "INTEGER", is_primary_key: true, is_nullable: false },
    { name: "user_id", data_type: "INTEGER", is_primary_key: false, is_nullable: false },
    { name: "total", data_type: "REAL", is_primary_key: false, is_nullable: false },
    { name: "status", data_type: "TEXT", is_primary_key: false, is_nullable: false },
  ],
  rows: [
    [100, 1, 44.5, "paid"],
    [101, 2, 12.5, "pending"],
    [102, 1, 39.0, "paid"],
  ],
};

const customerSpending: DemoObject = {
  name: "customer_spending",
  kind: "view",
  columns: [
    { name: "username", data_type: "TEXT", is_primary_key: false, is_nullable: false },
    { name: "spent", data_type: "REAL", is_primary_key: false, is_nullable: false },
  ],
  rows: [
    ["ada", 83.5],
    ["bob", 12.5],
  ],
};

export const DEMO_CONNECTION: DemoConnection = {
  id: "demo-sqlite",
  name: "Demo SQLite",
  driver: "sqlite",
  path: "mock://demo",
  objects: [users, products, orders, customerSpending],
};

export function findDemoObject(name: string): DemoObject | undefined {
  return DEMO_CONNECTION.objects.find((o) => o.name === name);
}

/** Offline ER schema for the demo connection (orders → users). */
export function demoErdSchema(opts?: {
  focus?: string | null;
  depth?: number;
}): ErdSchema {
  const tables = DEMO_CONNECTION.objects.map((o) => ({
    name: o.name,
    schema: "main",
    isView: o.kind === "view",
    columns: o.columns.map((c) => ({
      name: c.name,
      dataType: c.data_type,
      isPrimaryKey: c.is_primary_key,
      isForeignKey: o.name === "orders" && c.name === "user_id",
      isNullable: c.is_nullable,
    })),
  }));
  const relations = [
    {
      fromTable: "orders",
      fromColumn: "user_id",
      toTable: "users",
      toColumn: "id",
      optional: false,
      oneToOne: false,
    },
  ];
  const focus = opts?.focus;
  if (!focus) {
    return { tables, relations, truncated: false };
  }
  const depth = opts?.depth ?? 1;
  const adjacent = new Map<string, Set<string>>();
  for (const r of relations) {
    if (!adjacent.has(r.fromTable)) adjacent.set(r.fromTable, new Set());
    if (!adjacent.has(r.toTable)) adjacent.set(r.toTable, new Set());
    adjacent.get(r.fromTable)!.add(r.toTable);
    adjacent.get(r.toTable)!.add(r.fromTable);
  }
  const seen = new Set<string>([focus]);
  let frontier = new Set<string>([focus]);
  for (let i = 0; i < depth; i++) {
    const next = new Set<string>();
    for (const t of frontier) {
      for (const n of adjacent.get(t) ?? []) {
        if (!seen.has(n)) {
          seen.add(n);
          next.add(n);
        }
      }
    }
    frontier = next;
  }
  return {
    tables: tables.filter((t) => seen.has(t.name)),
    relations: relations.filter(
      (r) => seen.has(r.fromTable) && seen.has(r.toTable),
    ),
    truncated: false,
  };
}

/* #2709 — the sqlite tree-id scheme in ONE place: Rust's
 * sqlite_object_tree.rs emits these ids, and the demo tree, the e2e
 * harness and the QuickSwitcher all mirror the format. Deriving them in
 * three modules let the copies drift. */
export const SQLITE_MAIN_SCHEMA_ID = "sqlite:schema:main";

export function sqliteRelationId(kind: string, name: string): string {
  return `sqlite:${kind}:main:${name}`;
}

export function sqliteColumnId(table: string, column: string): string {
  return `sqlite:column:main:${table}:${column}`;
}

/** Root schemas for the demo object tree (same shape as live IPC). */
export function demoRootNodes(): SqlObjectNode[] {
  return [
    {
      id: SQLITE_MAIN_SCHEMA_ID,
      name: "main",
      kind: "schema",
      schema: "main",
      parent_id: null,
      expandable: true,
    },
  ];
}

export function demoListChildren(parentId: string | null): SqlObjectNode[] {
  if (parentId == null) return demoRootNodes();
  if (parentId === SQLITE_MAIN_SCHEMA_ID) {
    return DEMO_CONNECTION.objects.map((o) => ({
      id: sqliteRelationId(o.kind, o.name),
      name: o.name,
      kind: o.kind,
      schema: "main",
      parent_id: parentId,
      expandable: true,
    }));
  }
  const relation = DEMO_CONNECTION.objects.find(
    (o) => parentId === sqliteRelationId(o.kind, o.name),
  );
  if (!relation) return [];
  return relation.columns.map((c) => ({
    id: sqliteColumnId(relation.name, c.name),
    name: c.name,
    kind: "column" as const,
    schema: "main",
    parent_id: parentId,
    expandable: false,
  }));
}
