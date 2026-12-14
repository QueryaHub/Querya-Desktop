import { invoke } from "@tauri-apps/api/core";
import type { ConnectionProfile } from "./connection";
import type { SshBastionPayload } from "./sshTunnel";

export type MongoFindResult = {
  documents: unknown[];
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
  },
): Promise<MongoFindResult> {
  return invoke<MongoFindResult>("mongo_find", {
    id,
    database: opts.database,
    collection: opts.collection,
    filterJson: opts.filterJson ?? null,
    limit: opts.limit ?? null,
  });
}
