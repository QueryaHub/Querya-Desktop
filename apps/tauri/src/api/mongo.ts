import { invoke } from "@tauri-apps/api/core";
import type { ConnectionProfile } from "./connection";
import type { SshBastionPayload } from "./sshTunnel";

export type MongoFindResult = {
  /** #2090: each document as the Extended-JSON TEXT the server wrote —
   * the views parse it once, and the editor pre-fills from it verbatim (a
   * JS round-trip would re-type an int64 and drop a long's low digits). */
  documents: string[];
  truncated: boolean;
};

export async function profilesConnectMongo(opts: {
  name: string;
  host: string;
  port: number;
  database: string;
  username?: string | null;
  password?: string | null;
  /** #2412: the edit form's explicit clear — a blank password plus
   * this flag deletes the saved secret instead of keeping it. */
  clearPassword?: boolean;
  authSource?: string | null;
  /** Canonical TLS mode (#2020 vocabulary); `null` keeps the persisted one. */
  sslMode?: string | null;
  /** The from-URL intake's raw URI (#2101 follow-up): `null` keeps the
   * persisted URI, `""` clears it (host-mode edit), a value replaces it. */
  connectionString?: string | null;
  folderId?: string | null;
  id?: string | null;
  tunnelHost?: string | null;
  tunnelPort?: number | null;
  sshEnabled?: boolean;
  sshBastion?: SshBastionPayload | null;
}): Promise<ConnectionProfile> {
  return invoke<ConnectionProfile>("profiles_connect_mongo", {
    request: {
      name: opts.name,
      host: opts.host,
      port: opts.port,
      database: opts.database,
      username: opts.username ?? null,
      password: opts.password ?? null,
      clearPassword: opts.clearPassword ?? false,
      authSource: opts.authSource ?? null,
      sslMode: opts.sslMode ?? null,
      connectionString: opts.connectionString ?? null,
      folderId: opts.folderId ?? null,
      tunnelHost: opts.tunnelHost ?? null,
      tunnelPort: opts.tunnelPort ?? null,
      sshEnabled: opts.sshEnabled ?? null,
      sshBastion: opts.sshBastion ?? null,
      id: opts.id ?? null,
    },
  });
}

export async function mongoListDatabases(id: string): Promise<string[]> {
  return invoke<string[]>("mongo_list_databases", { id });
}

export async function mongoListCollections(
  id: string,
  database: string,
): Promise<string[]> {
  return invoke<string[]>("mongo_list_collections", { id, database });
}

export async function mongoFind(
  id: string,
  opts: {
    database: string;
    collection: string;
    filterJson?: string | null;
    limit?: number | null;
    /** #2090: pagination — documents skipped before this page. */
    skip?: number | null;
  },
): Promise<MongoFindResult> {
  return invoke<MongoFindResult>("mongo_find", {
    id,
    database: opts.database,
    collection: opts.collection,
    filterJson: opts.filterJson ?? null,
    limit: opts.limit ?? null,
    skip: opts.skip ?? null,
  });
}

/// #2090: the collection's match count — the pager's total.
export async function mongoCountDocuments(
  id: string,
  database: string,
  collection: string,
  filterJson?: string | null,
): Promise<number> {
  return invoke<number>("mongo_count_documents", {
    id,
    database,
    collection,
    filterJson: filterJson ?? null,
  });
}

/// #2090: insert an Extended-JSON document; resolves to the new `_id`.
export async function mongoInsertDocument(
  id: string,
  database: string,
  collection: string,
  documentJson: string,
): Promise<string> {
  return invoke<string>("mongo_insert_document", {
    id,
    database,
    collection,
    documentJson,
  });
}

/// #2090: whole-document replace — the editor's save.
export async function mongoReplaceDocument(
  id: string,
  database: string,
  collection: string,
  documentJson: string,
  filterJson?: string | null,
): Promise<number> {
  return invoke<number>("mongo_replace_document", {
    id,
    database,
    collection,
    documentJson,
    filterJson: filterJson ?? null,
  });
}

/// #2090: delete the document matching the filter.
export async function mongoDeleteDocument(
  id: string,
  database: string,
  collection: string,
  filterJson: string,
): Promise<number> {
  return invoke<number>("mongo_delete_document", {
    id,
    database,
    collection,
    filterJson,
  });
}

/// #2091: the MQL console's executor result — Flutter `MongoQueryResult`
/// on the wire: each document as the JSON text the server wrote, plus the
/// human summary and the elapsed milliseconds.
export type MongoMqlResult = {
  documents: string[];
  summary: string;
  isMutation: boolean;
  elapsedMs: number;
};

/// #2091: run one parsed MQL statement (the `mqlParser.ts` output).
/// `defaultCollection` is the explorer's selection a statement without a
/// collection falls back to — Flutter `defaultCollection` parity.
export async function mongoExecuteMql(
  id: string,
  database: string,
  defaultCollection: string | null,
  statement: unknown,
): Promise<MongoMqlResult> {
  return invoke<MongoMqlResult>("mongo_mql_execute", {
    id,
    database,
    defaultCollection,
    statementJson: JSON.stringify(statement),
  });
}

/// #2092: one index row — `keys` are `field: direction` pairs in index
/// order (numbers as text, `text`/`2dsphere` verbatim); `sizeBytes` is null
/// when collStats is unavailable.
export type MongoIndexInfo = {
  name: string;
  keys: Array<[string, string]>;
  isPrimary: boolean;
  unique: boolean;
  sparse: boolean;
  expireAfterSeconds: number | null;
  sizeBytes: number | null;
};

/// #2092: one tree row's stats — nulls when collStats failed for it.
export type MongoCollectionStat = {
  name: string;
  count: number | null;
  size: number | null;
};

/// #2092: the selected collection's indexes.
export async function mongoListIndexes(
  id: string,
  database: string,
  collection: string,
): Promise<MongoIndexInfo[]> {
  return invoke<MongoIndexInfo[]>("mongo_list_indexes", {
    id,
    database,
    collection,
  });
}

/// #2092: create an index — `keysJson` keeps the dialog's field order;
/// resolves to the created index name.
export async function mongoCreateIndex(
  id: string,
  database: string,
  collection: string,
  keysJson: string,
  opts: {
    name?: string | null;
    unique?: boolean;
    sparse?: boolean;
    expireAfterSeconds?: number | null;
  } = {},
): Promise<string> {
  return invoke<string>("mongo_create_index", {
    id,
    database,
    collection,
    keysJson,
    name: opts.name ?? null,
    unique: opts.unique ?? false,
    sparse: opts.sparse ?? false,
    expireAfterSeconds: opts.expireAfterSeconds ?? null,
  });
}

/// #2092: drop an index (not `_id_` — the server refuses it too).
export async function mongoDropIndex(
  id: string,
  database: string,
  collection: string,
  name: string,
): Promise<void> {
  return invoke<void>("mongo_drop_index", { id, database, collection, name });
}

/// #2092: per-collection doc counts and sizes — the tree's counts column.
export async function mongoCollectionStats(
  id: string,
  database: string,
): Promise<MongoCollectionStat[]> {
  return invoke<MongoCollectionStat[]>("mongo_collection_stats", {
    id,
    database,
  });
}

/// #2092: create a collection from the tree's input row.
export async function mongoCreateCollection(
  id: string,
  database: string,
  collection: string,
): Promise<void> {
  return invoke<void>("mongo_create_collection", {
    id,
    database,
    collection,
  });
}

/// #2092: drop a collection — behind the shared confirm in the UI.
export async function mongoDropCollection(
  id: string,
  database: string,
  collection: string,
): Promise<void> {
  return invoke<void>("mongo_drop_collection", { id, database, collection });
}
