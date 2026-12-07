import { defineStore } from "pinia";
import { reactive, ref } from "vue";
import {
  dbDisconnect,
  formatConnectionError,
  isAuthError,
  profilesConnectMysql,
  profilesConnectPostgres,
  profilesConnectSqlite,
  profilesBastionForm,
  profilesDelete,
  profilesList,
  profilesUpsert,
  type ConnectionProfile,
} from "../api/connection";
import { profilesConnectMongo } from "../api/mongo";
import { profilesConnectRedis } from "../api/redis";
import {
  sshTunnelClose,
  sshTunnelOpen,
  toBastionPayload,
  toOpenRequest,
  type SshTunnelForm,
} from "../api/sshTunnel";
import { DEMO_CONNECTION } from "../mock/demoCatalog";
import { useFoldersStore } from "./folders";
import { useShellNavStore } from "./shellNav";
import { useShellStatusStore } from "./shellStatus";

export type LiveConnection = {
  id: string;
  driver: "sqlite" | "postgres" | "mysql" | "redis" | "mongo";
  name: string;
  /** SQLite file path. */
  path?: string;
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  /** Offline UI demo — no Rust session. */
  mock?: boolean;
  /** Optional SERVERS folder id. */
  folderId?: string | null;
  /** Live session open in the registry. */
  connected?: boolean;
  /** Active SSH local-forward id (session-only). */
  sshTunnelId?: string | null;
  /** Bastion target as typed by the user (before local forward). */
  sshRemoteHost?: string | null;
  sshRemotePort?: number | null;
  /** Persisted profile flag (#2029): host/port hold the remote target. */
  sshEnabled?: boolean;
  /** Canonical TLS mode from the profile (#2020). */
  sslMode?: string | null;
};

/** Session-only passwords — never written to ProfileStore (keyring: #1878). */
const sessionPasswords = reactive(new Map<string, string>());

/** Annotate a thrown error with the credential whose check failed — the
 * re-auth dialog writes the slot that actually rejected (#2133 review).
 * Non-enumerable: it rides along without changing serialization. */
function markCredential(err: unknown, credential: "ssh"): unknown {
  if (typeof err === "object" && err !== null) {
    Object.defineProperty(err, "queryaCredential", {
      value: credential,
      enumerable: false,
      configurable: true,
    });
  }
  return err;
}

/**
 * Session-only SSH forms per profile — disconnect closes the tunnel, but the
 * form stays cached so ensureConnected can reopen it (#2029). Persisting
 * bastion detail across restarts is the follow-up issue.
 */
const sessionSshForms = reactive(new Map<string, SshTunnelForm | null>());

function fileName(path: string): string {
  const parts = path.split(/[/\\]/);
  return parts[parts.length - 1] || path;
}

function endpointLabel(conn: LiveConnection): string {
  if (conn.mock) return "Demo (offline)";
  if (conn.driver === "sqlite") return conn.path ?? "";
  const host = conn.sshRemoteHost ?? conn.host ?? "localhost";
  const port =
    conn.sshRemotePort ??
    conn.port ??
    (conn.driver === "mysql"
      ? 3306
      : conn.driver === "redis"
        ? 6379
        : conn.driver === "mongo"
          ? 27017
          : 5432);
  const db = conn.database ?? (conn.driver === "redis" ? "0" : "");
  const via = conn.sshTunnelId ? " · via SSH" : "";
  return `${host}:${port}/${db}${via}`;
}

async function openSshIfNeeded(
  ssh: SshTunnelForm | null | undefined,
  remoteHost: string,
  remotePort: number,
): Promise<{ host: string; port: number; tunnelId: string | null }> {
  if (!ssh?.enabled) {
    return { host: remoteHost, port: remotePort, tunnelId: null };
  }
  try {
    const info = await sshTunnelOpen(toOpenRequest(ssh, remoteHost, remotePort));
    return {
      host: info.localHost,
      port: info.localPort,
      tunnelId: info.id,
    };
  } catch (err) {
    // The bastion rejected, not the database (#2133 review).
    throw markCredential(err, "ssh");
  }
}

function fromProfile(p: ConnectionProfile, connected = false): LiveConnection | null {
  if (p.driver === "sqlite") {
    const path = p.path?.trim();
    if (!path) return null;
    return {
      id: p.id,
      driver: "sqlite",
      name: p.name,
      path,
      folderId: p.folder_id ?? null,
      sshEnabled: false,
      connected,
    };
  }
  if (p.driver === "postgres" || p.driver === "mysql") {
    const host = p.host?.trim();
    const database = p.database_name?.trim();
    const user = p.username?.trim();
    if (!host || !database || !user) return null;
    const defaultPort = p.driver === "mysql" ? 3306 : 5432;
    return {
      id: p.id,
      driver: p.driver,
      name: p.name,
      host,
      port: p.port != null ? Number(p.port) : defaultPort,
      database,
      user,
      folderId: p.folder_id ?? null,
      sshEnabled: Boolean(p.ssh_enabled),
      sslMode: p.ssl_mode ?? null,
      sshRemoteHost: p.ssh_enabled ? host : null,
      sshRemotePort: p.ssh_enabled && p.port != null ? Number(p.port) : null,
      connected,
    };
  }
  if (p.driver === "redis") {
    const host = p.host?.trim();
    if (!host) return null;
    return {
      id: p.id,
      driver: "redis",
      name: p.name,
      host,
      port: p.port != null ? Number(p.port) : 6379,
      database: p.database_name?.trim() || "0",
      user: p.username?.trim() || undefined,
      folderId: p.folder_id ?? null,
      sshEnabled: Boolean(p.ssh_enabled),
      sslMode: p.ssl_mode ?? null,
      sshRemoteHost: p.ssh_enabled ? host : null,
      sshRemotePort: p.ssh_enabled && p.port != null ? Number(p.port) : null,
      connected,
    };
  }
  if (p.driver === "mongo") {
    const host = p.host?.trim();
    if (!host) return null;
    return {
      id: p.id,
      driver: "mongo",
      name: p.name,
      host,
      port: p.port != null ? Number(p.port) : 27017,
      database: p.database_name?.trim() || "querya",
      user: p.username?.trim() || undefined,
      folderId: p.folder_id ?? null,
      sshEnabled: Boolean(p.ssh_enabled),
      sslMode: p.ssl_mode ?? null,
      sshRemoteHost: p.ssh_enabled ? host : null,
      sshRemotePort: p.ssh_enabled && p.port != null ? Number(p.port) : null,
      connected,
    };
  }
  return null;
}

function toProfile(conn: LiveConnection): ConnectionProfile {
  const now = String(Math.floor(Date.now() / 1000));
  if (conn.driver === "postgres" || conn.driver === "mysql") {
    return {
      id: conn.id,
      driver: conn.driver,
      name: conn.name,
      host: conn.host ?? null,
      port: conn.port ?? (conn.driver === "mysql" ? 3306 : 5432),
      username: conn.user ?? null,
      database_name: conn.database ?? null,
      folder_id: conn.folderId ?? null,
      ssh_enabled: conn.sshEnabled === true,
      // Folder moves / detaches round-trip through toProfile — dropping this
      // would silently downgrade the persisted TLS mode (#2020 review).
      ssl_mode: conn.sslMode ?? null,
      sort_order: 0,
      created_at: now,
      updated_at: now,
    };
  }
  if (conn.driver === "redis") {
    return {
      id: conn.id,
      driver: "redis",
      name: conn.name,
      host: conn.host ?? null,
      port: conn.port ?? 6379,
      username: conn.user ?? null,
      database_name: conn.database ?? "0",
      folder_id: conn.folderId ?? null,
      ssh_enabled: conn.sshEnabled === true,
      // Symmetry with the server branches: the round-trip must not drop the
      // persisted TLS mode when redis grows its own (#2020 review).
      ssl_mode: conn.sslMode ?? null,
      sort_order: 0,
      created_at: now,
      updated_at: now,
    };
  }
  if (conn.driver === "mongo") {
    return {
      id: conn.id,
      driver: "mongo",
      name: conn.name,
      host: conn.host ?? null,
      port: conn.port ?? 27017,
      username: conn.user ?? null,
      database_name: conn.database ?? "querya",
      folder_id: conn.folderId ?? null,
      ssh_enabled: conn.sshEnabled === true,
      ssl_mode: conn.sslMode ?? null,
      sort_order: 0,
      created_at: now,
      updated_at: now,
    };
  }
  return {
    id: conn.id,
    driver: "sqlite",
    name: conn.name,
    path: conn.path ?? null,
    folder_id: conn.folderId ?? null,
    ssh_enabled: conn.sshEnabled === true,
    sort_order: 0,
    created_at: now,
    updated_at: now,
  };
}

/** Saved / live sessions shown in SERVERS (Flutter connections list). */
export const useConnectionsStore = defineStore("connections", () => {
  const items = ref<LiveConnection[]>([]);
  const byId = reactive(new Map<string, LiveConnection>());
  const hydrated = ref(false);
  /** Connection awaiting a re-auth secret after an auth-class connect
   * failure, and WHICH credential failed — a bastion rejection must not
   * overwrite the DB password slot (#2133 review). Store-scoped so it
   * cannot outlive a test instance. */
  const reauthTarget = ref<{
    conn: LiveConnection;
    credential: "db" | "ssh";
  } | null>(null);

  function upsert(conn: LiveConnection) {
    const list = items.value;
    const i = list.findIndex((c) => c.id === conn.id);
    if (i >= 0) list[i] = conn;
    else list.push(conn);
    byId.set(conn.id, conn);
  }

  function remove(id: string) {
    byId.delete(id);
    sessionPasswords.delete(id);
    // A dialog target must not outlive its connection (#2133 review).
    if (reauthTarget.value?.conn.id === id) reauthTarget.value = null;
    const list = items.value;
    const i = list.findIndex((c) => c.id === id);
    if (i >= 0) list.splice(i, 1);
  }

  async function hydrate() {
    if (hydrated.value) return;
    const status = useShellStatusStore();
    try {
      const profiles = await profilesList();
      for (const p of profiles) {
        const conn = fromProfile(p, false);
        if (conn && !byId.has(conn.id)) upsert(conn);
      }
      hydrated.value = true;
      if (items.value.length > 0) {
        status.setQueryMetrics({
          message: `${items.value.length} saved connection${items.value.length === 1 ? "" : "s"}`,
          busy: false,
        });
      }
    } catch (err) {
      status.setQueryMetrics({
        message: formatConnectionError(err),
        busy: false,
      });
    }
  }

  function launchDemo() {
    const nav = useShellNavStore();
    const status = useShellStatusStore();
    const folders = useFoldersStore();
    const samples = folders.ensureDemoFolder();
    const conn: LiveConnection = {
      id: DEMO_CONNECTION.id,
      driver: "sqlite",
      name: DEMO_CONNECTION.name,
      path: DEMO_CONNECTION.path,
      mock: true,
      folderId: samples.id,
      connected: true,
    };
    upsert(conn);
    folders.setExpanded(samples.id, true);
    nav.setExpanded(conn.id, true);
    nav.selectConnection(conn.id);
    status.setConnection(conn.name, "Demo (offline)");
    status.setQueryMetrics({
      message: "Demo catalog · UI core (no live DB)",
      busy: false,
    });
    return conn;
  }

  async function connectSqlite(
    path: string,
    opts?: { folderId?: string | null; name?: string; id?: string | null },
  ) {
    const status = useShellStatusStore();
    const nav = useShellNavStore();
    const name = opts?.name?.trim() || fileName(path);
    status.setQueryMetrics({
      busy: true,
      message: `Opening ${fileName(path)}…`,
    });
    try {
      const profile = await profilesConnectSqlite({
        name,
        path,
        folderId: opts?.folderId ?? null,
        id: opts?.id ?? null,
      });
      const conn: LiveConnection = {
        id: profile.id,
        driver: "sqlite",
        name: profile.name,
        path: profile.path ?? path,
        folderId: profile.folder_id ?? opts?.folderId ?? null,
        connected: true,
      };
      upsert(conn);
      nav.setExpanded(conn.id, true);
      nav.selectConnection(conn.id);
      status.setConnection(conn.name, conn.path ?? path);
      status.setQueryMetrics({
        busy: false,
        message: `Connected · ${conn.name}`,
      });
      return conn;
    } catch (err) {
      const msg = formatConnectionError(err);
      status.setQueryMetrics({ busy: false, message: msg });
      throw err;
    }
  }

  async function connectPostgres(opts: {
    name: string;
    host: string;
    port: number;
    database: string;
    user: string;
    password?: string | null;
    folderId?: string | null;
    id?: string | null;
    ssh?: SshTunnelForm | null;
    sslMode?: string | null;
  }) {
    return connectServerDriver("postgres", opts);
  }

  async function connectMysql(opts: {
    name: string;
    host: string;
    port: number;
    database: string;
    user: string;
    password?: string | null;
    folderId?: string | null;
    id?: string | null;
    ssh?: SshTunnelForm | null;
    sslMode?: string | null;
  }) {
    return connectServerDriver("mysql", opts);
  }

  async function connectRedis(opts: {
    name: string;
    host: string;
    port: number;
    database?: string | null;
    username?: string | null;
    password?: string | null;
    folderId?: string | null;
    id?: string | null;
    ssh?: SshTunnelForm | null;
  }) {
    const status = useShellStatusStore();
    const nav = useShellNavStore();
    const name =
      opts.name.trim() || `${opts.host}:${opts.port}/${opts.database ?? "0"}`;
    status.setQueryMetrics({
      busy: true,
      message: opts.ssh?.enabled
        ? `Opening SSH tunnel to ${opts.host}:${opts.port}…`
        : `Connecting Redis ${opts.host}:${opts.port}…`,
    });
    let tunnelId: string | null = null;
    try {
      const forward = await openSshIfNeeded(opts.ssh, opts.host, opts.port);
      tunnelId = forward.tunnelId;
      if (tunnelId) {
        status.setQueryMetrics({
          busy: true,
          message: `Connecting Redis via SSH ${forward.host}:${forward.port}…`,
        });
      }
      const profile = await profilesConnectRedis({
        name,
        host: opts.host,
        port: opts.port,
        tunnelHost: tunnelId ? forward.host : null,
        tunnelPort: tunnelId ? forward.port : null,
        sshEnabled: opts.ssh ? opts.ssh.enabled === true : undefined,
        sshBastion: opts.ssh?.enabled ? toBastionPayload(opts.ssh) : null,
        database: opts.database ?? "0",
        username: opts.username ?? null,
        password: opts.password ?? null,
        folderId: opts.folderId ?? null,
        id: opts.id ?? null,
      });
      if (opts.password) sessionPasswords.set(profile.id, opts.password);
      sessionSshForms.set(profile.id, opts.ssh ?? null);
      const conn: LiveConnection = {
        id: profile.id,
        driver: "redis",
        name: profile.name,
        host: profile.host ?? forward.host,
        port: profile.port != null ? Number(profile.port) : forward.port,
        database: profile.database_name ?? opts.database ?? "0",
        user: profile.username ?? opts.username ?? undefined,
        folderId: profile.folder_id ?? opts.folderId ?? null,
        connected: true,
        sshTunnelId: tunnelId,
        sshRemoteHost: tunnelId ? opts.host : null,
        sshRemotePort: tunnelId ? opts.port : null,
        sshEnabled: (opts.ssh?.enabled === true || (opts.id ? byId.get(opts.id)?.sshEnabled === true : false)),
        sslMode: profile.ssl_mode ?? null,
      };
      upsert(conn);
      nav.setExpanded(conn.id, true);
      nav.selectConnection(conn.id);
      status.setConnection(conn.name, endpointLabel(conn));
      status.setQueryMetrics({
        busy: false,
        message: `Connected · ${conn.name}`,
      });
      return conn;
    } catch (err) {
      if (tunnelId) await sshTunnelClose(tunnelId).catch(() => undefined);
      const msg = formatConnectionError(err);
      status.setQueryMetrics({ busy: false, message: msg });
      throw err;
    }
  }

  async function connectMongo(opts: {
    name: string;
    host: string;
    port: number;
    database: string;
    username?: string | null;
    password?: string | null;
    authSource?: string | null;
    folderId?: string | null;
    id?: string | null;
    ssh?: SshTunnelForm | null;
  }) {
    const status = useShellStatusStore();
    const nav = useShellNavStore();
    const name =
      opts.name.trim() ||
      `${opts.host}:${opts.port}/${opts.database}`;
    status.setQueryMetrics({
      busy: true,
      message: opts.ssh?.enabled
        ? `Opening SSH tunnel to ${opts.host}:${opts.port}…`
        : `Connecting Mongo ${opts.host}:${opts.port}…`,
    });
    let tunnelId: string | null = null;
    try {
      const forward = await openSshIfNeeded(opts.ssh, opts.host, opts.port);
      tunnelId = forward.tunnelId;
      if (tunnelId) {
        status.setQueryMetrics({
          busy: true,
          message: `Connecting Mongo via SSH ${forward.host}:${forward.port}…`,
        });
      }
      const profile = await profilesConnectMongo({
        name,
        host: opts.host,
        port: opts.port,
        tunnelHost: tunnelId ? forward.host : null,
        tunnelPort: tunnelId ? forward.port : null,
        sshEnabled: opts.ssh ? opts.ssh.enabled === true : undefined,
        sshBastion: opts.ssh?.enabled ? toBastionPayload(opts.ssh) : null,
        database: opts.database,
        username: opts.username ?? null,
        password: opts.password ?? null,
        authSource: opts.authSource ?? null,
        folderId: opts.folderId ?? null,
        id: opts.id ?? null,
      });
      if (opts.password) sessionPasswords.set(profile.id, opts.password);
      sessionSshForms.set(profile.id, opts.ssh ?? null);
      const conn: LiveConnection = {
        id: profile.id,
        driver: "mongo",
        name: profile.name,
        host: profile.host ?? forward.host,
        port: profile.port != null ? Number(profile.port) : forward.port,
        database: profile.database_name ?? opts.database,
        user: profile.username ?? opts.username ?? undefined,
        folderId: profile.folder_id ?? opts.folderId ?? null,
        connected: true,
        sshTunnelId: tunnelId,
        sshRemoteHost: tunnelId ? opts.host : null,
        sshRemotePort: tunnelId ? opts.port : null,
        sshEnabled: (opts.ssh?.enabled === true || (opts.id ? byId.get(opts.id)?.sshEnabled === true : false)),
        sslMode: profile.ssl_mode ?? null,
      };
      upsert(conn);
      nav.setExpanded(conn.id, true);
      nav.selectConnection(conn.id);
      status.setConnection(conn.name, endpointLabel(conn));
      status.setQueryMetrics({
        busy: false,
        message: `Connected · ${conn.name}`,
      });
      return conn;
    } catch (err) {
      if (tunnelId) await sshTunnelClose(tunnelId).catch(() => undefined);
      const msg = formatConnectionError(err);
      status.setQueryMetrics({ busy: false, message: msg });
      throw err;
    }
  }

  async function connectServerDriver(
    driver: "postgres" | "mysql",
    opts: {
      name: string;
      host: string;
      port: number;
      database: string;
      user: string;
      password?: string | null;
      folderId?: string | null;
      id?: string | null;
      ssh?: SshTunnelForm | null;
      sslMode?: string | null;
    },
  ) {
    const status = useShellStatusStore();
    const nav = useShellNavStore();
    const name =
      opts.name.trim() ||
      `${opts.user}@${opts.host}/${opts.database}`;
    status.setQueryMetrics({
      busy: true,
      message: opts.ssh?.enabled
        ? `Opening SSH tunnel to ${opts.host}:${opts.port}…`
        : `Connecting ${opts.host}:${opts.port}…`,
    });
    let tunnelId: string | null = null;
    try {
      const forward = await openSshIfNeeded(opts.ssh, opts.host, opts.port);
      tunnelId = forward.tunnelId;
      if (tunnelId) {
        status.setQueryMetrics({
          busy: true,
          message: `Connecting via SSH ${forward.host}:${forward.port}…`,
        });
      }
      const profile =
        driver === "postgres"
          ? await profilesConnectPostgres({
              name,
              host: opts.host,
              port: opts.port,
              tunnelHost: tunnelId ? forward.host : null,
              tunnelPort: tunnelId ? forward.port : null,
              sshEnabled: opts.ssh ? opts.ssh.enabled === true : undefined,
              sshBastion: opts.ssh?.enabled ? toBastionPayload(opts.ssh) : null,
              database: opts.database,
              user: opts.user,
              password: opts.password ?? null,
              folderId: opts.folderId ?? null,
              id: opts.id ?? null,
              sslMode: opts.sslMode ?? null,
            })
          : await profilesConnectMysql({
              name,
              host: opts.host,
              port: opts.port,
              tunnelHost: tunnelId ? forward.host : null,
              tunnelPort: tunnelId ? forward.port : null,
              sshEnabled: opts.ssh ? opts.ssh.enabled === true : undefined,
              sshBastion: opts.ssh?.enabled ? toBastionPayload(opts.ssh) : null,
              database: opts.database,
              user: opts.user,
              password: opts.password ?? null,
              folderId: opts.folderId ?? null,
              id: opts.id ?? null,
              sslMode: opts.sslMode ?? null,
            });
      if (opts.password) sessionPasswords.set(profile.id, opts.password);
      sessionSshForms.set(profile.id, opts.ssh ?? null);
      const conn: LiveConnection = {
        id: profile.id,
        driver,
        name: profile.name,
        host: profile.host ?? forward.host,
        port: profile.port != null ? Number(profile.port) : forward.port,
        database: profile.database_name ?? opts.database,
        user: profile.username ?? opts.user,
        folderId: profile.folder_id ?? opts.folderId ?? null,
        connected: true,
        sshTunnelId: tunnelId,
        sshRemoteHost: tunnelId ? opts.host : null,
        sshRemotePort: tunnelId ? opts.port : null,
        sshEnabled: (opts.ssh?.enabled === true || (opts.id ? byId.get(opts.id)?.sshEnabled === true : false)),
        sslMode: profile.ssl_mode ?? null,
      };
      upsert(conn);
      nav.setExpanded(conn.id, true);
      nav.selectConnection(conn.id);
      status.setConnection(conn.name, endpointLabel(conn));
      status.setQueryMetrics({
        busy: false,
        message: `Connected · ${conn.name}`,
      });
      return conn;
    } catch (err) {
      if (tunnelId) await sshTunnelClose(tunnelId).catch(() => undefined);
      const msg = formatConnectionError(err);
      status.setQueryMetrics({ busy: false, message: msg });
      throw err;
    }
  }

  async function ensureConnected(id: string) {
    const conn = byId.get(id);
    if (!conn || conn.mock) return conn ?? null;
    if (conn.connected) return conn;
    if (conn.driver === "sqlite") {
      return connectSqlite(conn.path ?? "", {
        name: conn.name,
        folderId: conn.folderId,
        id: conn.id,
      });
    }
    // Prefer in-memory cache; otherwise Rust loads from OS keyring (#1878).
    const password = sessionPasswords.get(id) ?? null;
    // The SSH form survives disconnect in-session so the tunnel reopens
    // (#2029); after a restart the persisted profile columns + keyring
    // secret reconstruct it — no user input needed (#2150).
    const cachedForm = sessionSshForms.get(id) ?? null;
    const sshForm =
      cachedForm ??
      (conn.sshEnabled === true ? await profilesBastionForm(id) : null);
    // Cache the reconstruction: the re-auth dialog's ssh branch merges the
    // corrected secret into the cached form (#2133 review).
    if (!cachedForm && sshForm) sessionSshForms.set(id, sshForm);
    if (conn.driver === "redis") {
      return connectRedis({
        name: conn.name,
        host: conn.host ?? "localhost",
        port: conn.port ?? 6379,
        database: conn.database ?? "0",
        username: conn.user ?? null,
        password,
        folderId: conn.folderId,
        id: conn.id,
        ssh: sshForm,
      });
    }
    if (conn.driver === "mongo") {
      return connectMongo({
        name: conn.name,
        host: conn.host ?? "localhost",
        port: conn.port ?? 27017,
        database: conn.database ?? "querya",
        username: conn.user ?? null,
        password,
        authSource: "admin",
        folderId: conn.folderId,
        id: conn.id,
        ssh: sshForm,
      });
    }
    const opts = {
      name: conn.name,
      host: conn.host ?? "localhost",
      port: conn.port ?? (conn.driver === "mysql" ? 3306 : 5432),
      database: conn.database ?? (conn.driver === "mysql" ? "mysql" : "postgres"),
      user: conn.user ?? (conn.driver === "mysql" ? "root" : "postgres"),
      password,
      folderId: conn.folderId,
      id: conn.id,
      ssh: sshForm,
      sslMode: conn.sslMode ?? null,
    };
    return conn.driver === "mysql"
      ? connectMysql(opts)
      : connectPostgres(opts);
  }

  async function disconnect(id: string) {
    const status = useShellStatusStore();
    const nav = useShellNavStore();
    const conn = byId.get(id);
    let failed = false;
    try {
      if (conn && !conn.mock && conn.connected) await dbDisconnect(id);
    } catch (err) {
      // #2129: the finally below still cleans the UI; say why it failed —
      // and keep the error visible instead of overwriting it below.
      failed = true;
      status.setQueryMetrics({ busy: false, message: formatConnectionError(err) });
    } finally {
      if (conn?.sshTunnelId) {
        await sshTunnelClose(conn.sshTunnelId).catch(() => undefined);
        conn.sshTunnelId = null;
      }
      if (conn && !conn.mock) {
        conn.connected = false;
        byId.set(id, conn);
      } else {
        remove(id);
      }
      if (nav.selectedConnectionId === id) {
        status.setConnection(conn?.name ?? null, conn ? endpointLabel(conn) : null);
        if (!failed) {
          status.setQueryMetrics({
            message: conn ? `Disconnected · ${conn.name}` : "No connection",
            busy: false,
          });
        }
      }
    }
  }

  async function removeConnection(id: string) {
    const status = useShellStatusStore();
    const nav = useShellNavStore();
    const conn = byId.get(id);
    // #2129: a failed profilesDelete must not paint "removed" — the row
    // survives and the error surfaces in the status bar.
    let deleted = true;
    if (conn && !conn.mock) {
      try {
        if (conn.connected) {
          try {
            await dbDisconnect(id);
          } catch {
            /* already closed */
          }
        }
        if (conn.sshTunnelId) {
          await sshTunnelClose(conn.sshTunnelId).catch(() => undefined);
        }
        await profilesDelete(id);
      } catch (err) {
        deleted = false;
        // The row survives; its session does not — make sure the next
        // ensureConnected re-opens instead of short-circuiting on a closed
        // session.
        conn.connected = false;
        conn.sshTunnelId = null;
        status.setQueryMetrics({ busy: false, message: formatConnectionError(err) });
      }
    }
    if (!deleted) return;
    remove(id);
    if (nav.selectedConnectionId === id) {
      const next = items.value[0] ?? null;
      if (next) nav.selectConnection(next.id);
      else nav.reset();
      status.setConnection(
        next?.name ?? null,
        next ? endpointLabel(next) : null,
      );
      status.setQueryMetrics({
        message: next ? `Connected · ${next.name}` : "No connection",
        busy: false,
      });
    }
  }

  async function select(id: string) {
    const nav = useShellNavStore();
    const status = useShellStatusStore();
    let conn = byId.get(id);
    if (!conn) return;
    if (!conn.mock && !conn.connected) {
      try {
        conn = (await ensureConnected(id)) ?? conn;
      } catch (err) {
        // Still select so Overview/SQL are reachable. An auth-class
        // failure offers re-auth right away (Flutter parity, #2133);
        // other errors keep the status-bar path. The annotation from
        // openSshIfNeeded tells which credential rejected — the dialog
        // must retry THAT slot, not blindly the DB password.
        nav.selectConnection(id);
        status.setConnection(conn.name, endpointLabel(conn));
        if (isAuthError(err)) {
          const credential =
            typeof err === "object" && err !== null &&
            (err as { queryaCredential?: string }).queryaCredential === "ssh"
              ? ("ssh" as const)
              : ("db" as const);
          reauthTarget.value = { conn, credential };
        }
        return;
      }
    }
    nav.selectConnection(id);
    status.setConnection(conn.name, endpointLabel(conn));
    status.setQueryMetrics({
      message: conn.mock
        ? "Demo catalog · UI core (no live DB)"
        : `Connected · ${conn.name}`,
      busy: false,
    });
  }

  /**
   * Retry the connection after the user supplied a fresh secret (#2133):
   * it lands in the slot that actually failed, then `select` runs the
   * normal flow — a second auth failure re-opens the dialog through the
   * same catch, and success gets the usual Connected status.
   */
  async function submitReauthPassword(
    id: string,
    password: string,
    credential: "db" | "ssh" = "db",
  ) {
    const conn = byId.get(id);
    if (!conn) {
      // The connection went away while the dialog was open (#2133 review).
      reauthTarget.value = null;
      return;
    }
    reauthTarget.value = null;
    if (credential === "ssh") {
      // The bastion secret lives in the cached form — ensureConnected
      // caches the reconstruction, but fetch it here too in case the
      // dialog raced a path that did not (#2133 review). The keyring
      // slot (`{id}.bastion`) is rewritten by the next profiles_connect.
      let form = sessionSshForms.get(id) ?? null;
      if (!form && conn.sshEnabled === true) {
        try {
          form = await profilesBastionForm(id);
        } catch (err) {
          // The reconstruction failed — keep the dialog open and say why
          // instead of throwing into the void (#2133 review). The caller
          // (`void submitReauthPassword`) has no rejection path.
          useShellStatusStore().setQueryMetrics({
            busy: false,
            message: formatConnectionError(err),
          });
          reauthTarget.value = { conn, credential: "ssh" };
          return;
        }
      }
      if (!form) {
        // Nothing to merge into — still run the retry (#2133 review).
        await select(id);
        return;
      }
      const prevForm = form;
      sessionSshForms.set(id, {
        ...form,
        ...(form.authType === "privateKey"
          ? { passphrase: password }
          : { password }),
      });
      await select(id);
      // Mirror of the db rollback: a second rejection restores the
      // previous secret. A non-auth failure keeps the new one — it was
      // not proven wrong, and the dialog re-opens on the next auth
      // failure anyway (#2133 review).
      const reopened = reauthTargetNow();
      if (
        reopened != null &&
        reopened.conn.id === id &&
        reopened.credential === "ssh"
      ) {
        sessionSshForms.set(id, prevForm);
      }
      return;
    }
    const prev = sessionPasswords.get(id) ?? null;
    sessionPasswords.set(id, password);
    await select(id);
    // Re-read through a function: TS would otherwise keep the earlier
    // `reauthTarget.value = null` narrowing across the await.
    const reopened = reauthTargetNow();
    if (reopened != null && reopened.conn.id === id) {
      // Rejected again — roll the cache back so a typo does not ride
      // silently into later auto-reconnects (#2133 review). The dialog
      // select() re-opened asks for the secret again.
      // Accepted gap (#2133 review): a NON-auth failure keeps the new
      // secret — it was not proven wrong, and the dialog re-opens on
      // the next auth failure anyway.
      if (prev == null) sessionPasswords.delete(id);
      else sessionPasswords.set(id, prev);
    }
  }

  function dismissReauth() {
    reauthTarget.value = null;
  }

  /** Re-read the dialog target without the assignment narrowing above
   * leaking into the caller (#2133 review). */
  function reauthTargetNow(): {
    conn: LiveConnection;
    credential: "db" | "ssh";
  } | null {
    return reauthTarget.value;
  }

  async function moveToFolder(connectionId: string, folderId: string | null) {
    const conn = byId.get(connectionId);
    if (!conn) return;
    conn.folderId = folderId;
    byId.set(connectionId, conn);
    if (conn.mock) return;
    try {
      await profilesUpsert(toProfile(conn));
    } catch (err) {
      const status = useShellStatusStore();
      status.setQueryMetrics({
        message: formatConnectionError(err),
        busy: false,
      });
    }
  }

  function detachFolder(folderId: string) {
    const status = useShellStatusStore();
    for (const c of items.value) {
      if (c.folderId === folderId) {
        c.folderId = null;
        if (!c.mock) {
          void profilesUpsert(toProfile(c)).catch((err) => {
            // #2129: moveToFolder already surfaces errors; detachFolder was the asymmetry.
            status.setQueryMetrics({ busy: false, message: formatConnectionError(err) });
          });
        }
      }
    }
  }

  return {
    items,
    byId,
    hydrated,
    hydrate,
    launchDemo,
    connectSqlite,
    connectPostgres,
    connectMysql,
    connectRedis,
    connectMongo,
    ensureConnected,
    disconnect,
    removeConnection,
    select,
    reauthTarget,
    submitReauthPassword,
    dismissReauth,
    moveToFolder,
    detachFolder,
  };
});
