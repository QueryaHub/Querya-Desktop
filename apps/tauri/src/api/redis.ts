import { invoke } from "@tauri-apps/api/core";
import type { ConnectionProfile } from "./connection";
import type { SshBastionPayload } from "./sshTunnel";

export type RedisScanPage = {
  nextCursor: number;
  keys: string[];
};

/** One row of the server's database list (#2270 — the sidebar's
 * `Databases (N)` rows): the db index and its INFO keyspace counts. */
export type RedisDbKeyspace = {
  db: number;
  keys: number;
  expires: number;
};

export async function redisKeyspace(id: string): Promise<RedisDbKeyspace[]> {
  return invoke<RedisDbKeyspace[]>("redis_keyspace", { id });
}

/** TTL without the -1/-2 magic numbers (#2115). */
export type Ttl =
  | { kind: "noExpiry" }
  | { kind: "absent" }
  | { kind: "seconds"; seconds: number };

export type RedisKeyMeta = {
  key: string;
  keyType: string;
  ttl: Ttl;
};

export type RedisHashField = {
  field: string;
  value: string;
};

export type RedisZsetMember = {
  member: string;
  score: number;
};

/** One variant per Redis type — a hash view never carries zset members (#2115). */
export type RedisKeyView =
  | { keyType: "none"; key: string; ttl: Ttl }
  | { keyType: "string"; key: string; ttl: Ttl; value: string | null }
  | {
      keyType: "hash";
      key: string;
      ttl: Ttl;
      fields: RedisHashField[];
      /** The HSCAN batch stopped at a non-zero cursor (#2278). */
      truncated: boolean;
    }
  | {
      keyType: "list";
      key: string;
      ttl: Ttl;
      values: string[];
      /** The page hit the LRANGE cap (#2278). */
      truncated: boolean;
    }
  | {
      keyType: "set";
      key: string;
      ttl: Ttl;
      members: string[];
      /** The SSCAN batch stopped at a non-zero cursor (#2278). */
      truncated: boolean;
    }
  | {
      keyType: "zset";
      key: string;
      ttl: Ttl;
      members: RedisZsetMember[];
      /** The page hit the ZRANGE cap (#2278). */
      truncated: boolean;
    }
  | { keyType: "unsupported"; key: string; ttl: Ttl; raw: string };

export async function profilesConnectRedis(opts: {
  name: string;
  host: string;
  port: number;
  database?: string | null;
  username?: string | null;
  password?: string | null;
  /** #2412: the edit form's explicit clear — a blank password plus
   * this flag deletes the saved secret instead of keeping it. */
  clearPassword?: boolean;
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
  return invoke<ConnectionProfile>("profiles_connect_redis", {
    request: {
      name: opts.name,
      host: opts.host,
      port: opts.port,
      database: opts.database ?? null,
      username: opts.username ?? null,
      password: opts.password ?? null,
      clearPassword: opts.clearPassword ?? false,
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

export async function redisScan(
  id: string,
  opts?: {
    cursor?: number;
    pattern?: string | null;
    count?: number;
    /** The db the sidebar picked (#2270); null keeps the profile's. */
    db?: number | null;
  },
): Promise<RedisScanPage> {
  return invoke<RedisScanPage>("redis_scan", {
    id,
    db: opts?.db ?? null,
    cursor: opts?.cursor ?? 0,
    pattern: opts?.pattern ?? null,
    count: opts?.count ?? 100,
  });
}

export type RedisScanPageWithMetas = {
  nextCursor: number;
  keys: string[];
  /** Typed metas for `keys`, in scan order (#2291 S11). */
  metas: RedisKeyMeta[];
};

export async function redisScanPage(
  id: string,
  opts?: {
    cursor?: number;
    pattern?: string | null;
    count?: number;
    /** The db the sidebar picked (#2270); null keeps the profile's. */
    db?: number | null;
  },
): Promise<RedisScanPageWithMetas> {
  return invoke<RedisScanPageWithMetas>("redis_scan_page", {
    id,
    db: opts?.db ?? null,
    cursor: opts?.cursor ?? 0,
    pattern: opts?.pattern ?? null,
    count: opts?.count ?? 100,
  });
}

export async function redisSet(
  id: string,
  key: string,
  value: string,
  /** The db the sidebar picked (#2270); null keeps the profile's. */
  db?: number | null,
): Promise<void> {
  await invoke("redis_set", { id, db: db ?? null, key, value });
}

/** #2088 delete key(s): one DEL for the whole set — the reply counts how
 * many keys existed. The delete button, the key-row ✕ and the tree
 * folder's multi-delete all ride it. */
export async function redisDel(
  id: string,
  keys: string[],
  /** The db the sidebar picked (#2270); null keeps the profile's. */
  db?: number | null,
): Promise<number> {
  return invoke<number>("redis_del", { id, db: db ?? null, keys });
}

/** #2088 TTL edit: seconds > 0 runs EXPIRE, 0 clears the expiry (PERSIST)
 * — Flutter `_setTtl` parity. Resolves with the post-write `Ttl`, so the
 * browser patches its label without a second round-trip. */
export async function redisExpire(
  id: string,
  key: string,
  seconds: number,
  /** The db the sidebar picked (#2270); null keeps the profile's. */
  db?: number | null,
): Promise<Ttl> {
  return invoke<Ttl>("redis_expire", { id, db: db ?? null, key, seconds });
}

export async function redisKeyMetas(
  id: string,
  keys: string[],
  /** The db the sidebar picked (#2270); null keeps the profile's. */
  db?: number | null,
): Promise<RedisKeyMeta[]> {
  return invoke<RedisKeyMeta[]>("redis_key_metas", {
    id,
    db: db ?? null,
    keys,
  });
}

export async function redisReadKey(
  id: string,
  key: string,
  /** The key's type from the meta page — lets Rust pack TTL + content in
   * one round-trip (#2278). Null resolves the type first. */
  keyType?: string | null,
  /** The db the sidebar picked (#2270); null keeps the profile's. */
  db?: number | null,
): Promise<RedisKeyView> {
  return invoke<RedisKeyView>("redis_read_key", {
    id,
    db: db ?? null,
    key,
    keyType,
  });
}

/** One CLI execution's rendered output (#2089) — `isError` colors the
 * entry destructively, `latencyMs` is the command's round-trip time. */
export type RedisExecOutput = {
  output: string;
  isError: boolean;
  latencyMs: number;
};

/** #2089 CLI console: run one parsed command line (the client tokenizes
 * the input — Flutter `parseRedisCliCommand` parity); the host forwards
 * the args and renders the reply redis-cli style. */
export async function redisExec(
  id: string,
  args: string[],
  /** The db the console targets; null keeps the session's own. */
  db?: number | null,
): Promise<RedisExecOutput> {
  return invoke<RedisExecOutput>("redis_exec", {
    id,
    db: db ?? null,
    args,
  });
}
