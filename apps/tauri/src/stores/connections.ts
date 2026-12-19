import { defineStore, getActivePinia } from "pinia";
import { reactive, ref } from "vue";
import {
  dbDisconnect,
  formatConnectionError,
  isAuthError,
  nowEpochSeconds,
  profilesConnectMysql,
  profilesConnectPostgres,
  profilesConnectSqlite,
  profilesBastionForm,
  profilesDelete,
  profilesList,
  profilesSetPassword,
  profilesUpsert,
  recordRecentConnection,
  recentConnectionIds,
  type ConnectionProfile,
} from "../api/connection";
import { extDriverStart, extDriverStop } from "../api/extensions";
import { profilesConnectMongo } from "../api/mongo";
import { profilesConnectRedis } from "../api/redis";
import {
  sshTunnelClose,
  sshTunnelList,
  sshTunnelOpen,
  toBastionPayload,
  toOpenRequest,
  type SshTunnelForm,
} from "../api/sshTunnel";
import { connectionTypeLabel } from "../api/connectionUrl";
import { asEnvironment, type ConnectionEnvironment } from "../api/environment";
import { DEMO_CONNECTION } from "../mock/demoCatalog";
import {
  connectionErrorKey,
  entryBelongsTo,
  pushSuperseding,
  renameInStack,
  type ConnectionErrorEntry,
} from "./connectionErrorStack";
import { useFoldersStore } from "./folders";
import { useQueryResultStore } from "./queryResult";
import { useShellNavStore } from "./shellNav";
import { useShellStatusStore } from "./shellStatus";

/** Fields every driver carries. */
type LiveConnectionBase = {
  id: string;
  name: string;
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
  /** The from-URL intake's raw URI (#2101 follow-up) — carried so the
   * round-tripping callers (toProfile → folder moves) do not drop the
   * persisted URI, the Flutter `connectionString` parity. */
  connectionString?: string | null;
  /** The environment tag (#2105): null/absent = untagged. Carried so the
   * round-tripping callers (toProfile → folder moves, the menu's tag
   * write) do not drop the persisted tag. */
  environment?: ConnectionEnvironment | null;
};

/**
 * One variant per driver family (#2118): the flat optional pile made
 * `driver:"sqlite"` with a filled `host` representable. `postgres|mysql`
 * and `redis|mongo` are separate variants — both groups share connect
 * plumbing (`connectServerDriver`, `isNosqlBrowser`), and narrowing on
 * `driver` picks the right one.
 */
export type LiveConnection =
  | (LiveConnectionBase & {
      driver: "sqlite";
      /** SQLite file path. */
      path: string;
      /** Read-only session (audit C1) — persisted on the profile. */
      readOnly?: boolean;
    })
  | (LiveConnectionBase & {
      driver: "postgres" | "mysql";
      host: string;
      port: number;
      database: string;
      user: string;
      /** Canonical TLS mode from the profile (#2020). */
      sslMode?: string | null;
    })
  | (LiveConnectionBase & {
      driver: "redis" | "mongo";
      host: string;
      port: number;
      database: string;
      user?: string;
      /** Canonical TLS mode from the profile (#2020). */
      sslMode?: string | null;
    })
  /** Extension-driver connection (#2448): any catalog driver id + the
   * manifest id that contributed it. `extensionId`'s presence is the
   * union marker — narrowing goes through `"extensionId" in conn`,
   * because the wide driver string keeps this variant in every literal
   * comparison's branch otherwise. */
  | (LiveConnectionBase & {
      driver: string & {};
      extensionId: string;
      host: string;
      port: number;
      database: string;
      user: string;
      /** The persisted options bag (safeMode etc) — rides the round trip
       * through toProfile like connectionString does (#2101). */
      driverOptions?: string | null;
    });

/**
 * Searchable target text, driver-aware (#2118): sqlite → its path,
 * servers → `host:port/database`. Generic UI (panel search) probes this
 * instead of the union's per-variant fields.
 */
export function connTargetText(conn: LiveConnection): string {
  // `"path" in conn` ⇔ the sqlite variant — a driver-literal comparison
  // would keep the extension variant (wide driver string) in the branch.
  if ("path" in conn) return conn.path;
  return `${conn.host}:${conn.port}/${conn.database}`;
}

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

/**
 * #2779 review: the edit dialog's safeMode overlays the PERSISTED driver
 * options bag — the bag may carry keys the dialog does not own, so a
 * from-scratch `{ safeMode }` literal would drop them (profiles_upsert is
 * a full-row replacement). The persisted bag merges UNDER the new flag;
 * an unparsable/absent bag degrades to a bare `{ safeMode }`.
 */
function mergeOptionsBag(
  persisted: string | null | undefined,
  safeMode: boolean,
): string {
  let base: Record<string, unknown> = {};
  if (persisted) {
    try {
      const parsed: unknown = JSON.parse(persisted);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        base = parsed as Record<string, unknown>;
      }
    } catch {
      /* degrade to the bare overlay */
    }
  }
  return JSON.stringify({ ...base, safeMode });
}

/**
 * #2101: the #1257 fields name — the URI-less fallback the connect
 * helpers use when the name arrives empty. Flutter's form shape:
 * `'PostgreSQL localhost:5432/querya'` (connection_default_name.dart's
 * `fields` argument); the Rust `url_naming` helper mirrors it.
 */
function fieldsName(
  label: string,
  host: string,
  port: number,
  database: string,
): string {
  return database.trim()
    ? `${label} ${host}:${port}/${database}`
    : `${label} ${host}:${port}`;
}

function endpointLabel(conn: LiveConnection): string {
  if (conn.mock) return "Demo (offline)";
  if ("path" in conn) return conn.path;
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

export function fromProfile(p: ConnectionProfile, connected = false): LiveConnection | null {
  // #2448: the extension-driver variant — `extension_id` is the marker;
  // the driver id is an arbitrary catalog string. Checked first: the
  // built-in branches below would otherwise fall through to `null`.
  if (p.extension_id) {
    const host = p.host?.trim();
    if (!host) return null;
    return {
      id: p.id,
      driver: p.driver,
      extensionId: p.extension_id,
      name: p.name,
      host,
      port: p.port != null ? Number(p.port) : 0,
      // The runtime's canonical fallbacks — the connect dialog writes
      // these same defaults (#2395), so a persisted profile always has
      // both; the fallback only guards hand-written rows.
      database: p.database_name?.trim() || "default",
      user: p.username?.trim() || "default",
      folderId: p.folder_id ?? null,
      connectionString: p.connection_string ?? null,
      environment: asEnvironment(p.environment),
      driverOptions: p.driver_options ?? null,
      connected,
    };
  }
  if (p.driver === "sqlite") {
    const path = p.path?.trim();
    if (!path) return null;
    return {
      id: p.id,
      driver: "sqlite",
      name: p.name,
      path,
      readOnly: p.read_only === true,
      folderId: p.folder_id ?? null,
      connectionString: p.connection_string ?? null,
      environment: asEnvironment(p.environment),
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
      // The widened driver union (string & {}) defeats literal
      // narrowing — the branch above pinned it (#2395).
      driver: p.driver as "postgres" | "mysql",
      name: p.name,
      host,
      port: p.port != null ? Number(p.port) : defaultPort,
      database,
      user,
      folderId: p.folder_id ?? null,
      connectionString: p.connection_string ?? null,
      environment: asEnvironment(p.environment),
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
      connectionString: p.connection_string ?? null,
      environment: asEnvironment(p.environment),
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
      connectionString: p.connection_string ?? null,
      environment: asEnvironment(p.environment),
      sshEnabled: Boolean(p.ssh_enabled),
      sslMode: p.ssl_mode ?? null,
      sshRemoteHost: p.ssh_enabled ? host : null,
      sshRemotePort: p.ssh_enabled && p.port != null ? Number(p.port) : null,
      connected,
    };
  }
  return null;
}

/** Exhaustive per-variant mapping (#2118) — port defaults live in the
 * union's required `port`, so the round-trip cannot silently re-default. */
export function toProfile(conn: LiveConnection): ConnectionProfile {
  const now = nowEpochSeconds();
  const base = {
    id: conn.id,
    name: conn.name,
    folder_id: conn.folderId ?? null,
    // The raw URI rides the round trip like ssl_mode does — a folder move
    // must not drop the persisted URI (#2101 follow-up).
    connection_string: conn.connectionString ?? null,
    // The environment tag rides like the URI (#2105) — a folder move or a
    // menu-driven edit must not drop the persisted tag.
    environment: conn.environment ?? null,
    sort_order: 0,
    created_at: now,
    updated_at: now,
    // The sqlite branch below restores the persisted flag; other drivers
    // never open read-only (#2236).
    read_only: false,
  };
  // #2448: the extension variant — driver id + options bag ride the round
  // trip like connection_string does (#2101). Checked before the switch:
  // the wide driver string would defeat its exhaustiveness.
  if ("extensionId" in conn) {
    return {
      ...base,
      driver: conn.driver,
      host: conn.host,
      port: conn.port,
      username: conn.user,
      database_name: conn.database,
      extension_id: conn.extensionId,
      driver_options: conn.driverOptions ?? null,
      ssh_enabled: false,
    };
  }
  switch (conn.driver) {
    case "sqlite":
      return {
        ...base,
        driver: "sqlite",
        path: conn.path,
        ssh_enabled: conn.sshEnabled === true,
        read_only: conn.readOnly === true,
      };
    case "postgres":
    case "mysql":
      return {
        ...base,
        driver: conn.driver,
        host: conn.host,
        port: conn.port,
        username: conn.user,
        database_name: conn.database,
        ssh_enabled: conn.sshEnabled === true,
        // Folder moves / detaches round-trip through toProfile — dropping
        // this would silently downgrade the persisted TLS mode (#2020).
        ssl_mode: conn.sslMode ?? null,
      };
    case "redis":
    case "mongo":
      return {
        ...base,
        driver: conn.driver,
        host: conn.host,
        port: conn.port,
        username: conn.user ?? null,
        database_name: conn.database,
        ssh_enabled: conn.sshEnabled === true,
        // Symmetry with the server branches: the round-trip must not drop
        // the persisted TLS mode (#2020 review).
        ssl_mode: conn.sslMode ?? null,
      };
  }
}

/** #2685: the object tree's cache drop, reached through the pinia
 * registry instead of `useObjectTreeStore()` — lazily creating the tree
 * store inside a disconnect tail would fire its selection watchers
 * (ensureLoaded → a re-connect) from the tail, and a store that was
 * never created has no cache to drop anyway. */
function dropTreeCache(id: string) {
  const pinia = getActivePinia() as unknown as
    | { _s?: Map<string, { drop(connId: string): void }> }
    | undefined;
  pinia?._s?.get("objectTree")?.drop(id);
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

  /* #2655: the deduped connection-error stack. One entry per
   * (connection, error) — a retry or refresh of the same failure pushes
   * nothing; a successful connect dismisses the connection's entries.
   * The key rides the connection identity (id once one exists, name
   * while the first connect has none) and pushSuperseding normalises a
   * name-keyed first-connect entry when the reconnect failure arrives —
   * security review rounds 1+3: no duplicate card per identity, no
   * orphaned card after a rename (renameInStack in upsert). */
  const errorStack = ref<readonly ConnectionErrorEntry[]>([]);

  function pushConnectionError(
    connectionId: string,
    name: string,
    message: string,
  ) {
    errorStack.value = pushSuperseding(errorStack.value, {
      key: connectionErrorKey(connectionId, message),
      connectionId,
      name,
      message,
    });
  }

  function clearConnectionError(connectionId: string, name: string) {
    errorStack.value = errorStack.value.filter(
      (e) => !entryBelongsTo(e, connectionId, name),
    );
  }

  /* #2779 MAJ-1: the catch-tail delete gate. remove() filtered the stack
     BEFORE this run's reject lands, and the gone id never matches
     entryBelongsTo again — an ungated push resurrected the deleted
     connection's card until the restart. Push only while the run's
     delete epoch still stands (the same epoch connectTailGate compares);
     a generation-less first connect (no id) can never be deleted
     mid-flight and keeps its card. */
  function pushConnectionErrorIfLive(
    id: string | null | undefined,
    name: string,
    message: string,
    epoch: number,
  ) {
    if (id != null && (deleteEpoch.get(id) ?? 0) !== epoch) return;
    pushConnectionError(id ?? name, name, message);
  }

  /* #2109 review (security round): remove() bumps a per-id epoch —
   * byId alone cannot tell whether a connection was deleted during an
   * in-flight connect, because that connect's own upsert would refill
   * the row. The connect helpers' tails compare epochs before writing
   * the workspace, so a deletion wins deterministically. */
  const deleteEpoch = new Map<string, number>();
  let deleteCounter = 0;

  /** #2109 review: the delete + supersede epochs captured when a connect
   * starts — the tails compare against these. A fresh id (opts.id null)
   * can never have been deleted mid-flight: both epochs stay 0.
   * `initiatingGen` is the generation of the select() run that initiated
   * the connect — ensureConnected awaits (the bastion-form reconstruction)
   * BEFORE the helper starts, and a newer select() during that await
   * would otherwise make the stale run capture the WINNER's generation
   * and pass its own tail gate. `initiatingEpoch` closes the same window
   * for a remove() during that await (round 4).
   * A connect with NO initiating run (the new-connection dialog, the
   * object tree's loadRoots) passes neither: it is never superseded —
   * a dialog's fresh row must go live even when a tree click bumped
   * selectGen mid-connect, and loadRoots' session must not close under
   * the tree's own loading. Its NAVIGATION is gated separately: navGen
   * records selectGen at entry, and the tail downgrades to "upsert-only"
   * when a newer select() advanced the workspace (round 5, finding 1).
   * The deletion gate applies to every run. */
  function connectEntryGates(
    id: string | null | undefined,
    initiatingGen?: number,
    initiatingEpoch?: number,
  ) {
    return {
      epoch: initiatingEpoch ?? deleteEpoch.get(id ?? "") ?? 0,
      gen: initiatingGen,
      /* #2109 review round 5: generation-less runs (dialog/loadRoots)
         keep their row AND their navigation only while no newer select()
         happened — navGen is the tail's comparison point for the
         upsert-only verdict. */
      navGen: selectGen,
    };
  }

  /** #2684: the catch-tail mirror of connectTailGate's generation gate —
   * a superseded select-driven run must not paint its failure over the
   * winner's status bar (the error card still pushes: the failure is
   * real). Generation-less runs (dialog/loadRoots) always paint. */
  function tailOwnsStatusPaint(entry: { gen: number | undefined }): boolean {
    return entry.gen === undefined || entry.gen === selectGen;
  }

  /** #2448: the session a connect tail / teardown closes — a driver row's
   * session lives in the DriverSessionManager (ext_driver_stop, which
   * also evicts the tree cache), every other row's in the Connection
   * Registry (db_disconnect would answer NotFound on a driver row). */
  async function closeRowSession(conn: LiveConnection): Promise<void> {
    if ("extensionId" in conn) await extDriverStop(conn.id);
    else await dbDisconnect(conn.id);
  }

  /* #2540: the row's tunnel died mid-session — un-mark the row (so
   * click-to-reconnect and run()'s disconnected gate see it), close the
   * zombie session the registry may still hold, and return the tunnel's
   * first error as the surfacing text. `null` = alive, tunnel-less, or
   * the list unreadable — every case keeps the short-circuit. */
  async function tunnelDeathOf(conn: LiveConnection): Promise<string | null> {
    if (!conn.sshTunnelId) return null;
    // An unreadable list keeps the fail-open short-circuit — a transient
    // invoke failure must not tear a live session down.
    const list = await sshTunnelList().catch(() => null);
    if (list === null) return null;
    const info = list.find((t) => t.id === conn.sshTunnelId);
    // Review (security round): the id missing from the registry IS the
    // death — a purged/never-listed tunnel serves nothing; only an
    // explicit `dead: false` keeps the row live.
    if (info && !info.dead) return null;
    conn.connected = false;
    conn.sshTunnelId = null;
    await closeRowSession(conn).catch(() => undefined);
    return info?.error ?? "SSH tunnel died";
  }

  /** #2540: un-mark a row whose tunnel died and hand back its error text —
   * queryResult.run()'s failure path surfaces it instead of the opaque
   * driver failure. */
  async function surfaceTunnelDeath(id: string): Promise<string | null> {
    const conn = byId.get(id);
    return conn && !conn.mock ? tunnelDeathOf(conn) : null;
  }

  /** #2577: the session-bound surfaces' error formatter — `formatConnectionError`
   * with the row's tunnel death substituted in. A tunnel that died
   * mid-operation un-marks the row and closes the zombie session
   * (surfaceTunnelDeath), and its error text replaces the opaque driver
   * message — the same shape as queryResult.run's catch (#2540). */
  async function surfaceDriverError(err: unknown, id: string): Promise<string> {
    const death = await surfaceTunnelDeath(id);
    return death ?? formatConnectionError(err);
  }

  /** #2109 review: the connect tails' shared gate. Verdicts:
   * - "closed" — this run lost (deleted id, or a superseded select-
   *   driven run): its session+tunnel close, and on a same-id double
   *   connect the row it emptied gets un-marked + resynced — the
   *   registry keys by id (a second connect errors AlreadyConnected
   *   rather than replacing), so the loser's dbDisconnect can close the
   *   id's CURRENT session and its foreign tunnel; un-marking is what
   *   makes the documented reconnect-on-click fire instead of a
   *   "connected" row over a dead session.
   * - "upsert-only" — a generation-less run (dialog/loadRoots) whose
   *   navigation lost the race: the row goes live, the workspace writes
   *   stay with the newer click (round 5, finding 1).
   * - "ok" — the tail writes everything. */
  async function connectTailGate(
    conn: LiveConnection,
    tunnelId: string | null,
    entry: { epoch: number; gen: number | undefined; navGen: number },
  ): Promise<"closed" | "upsert-only" | "ok"> {
    const deleted = (deleteEpoch.get(conn.id) ?? 0) !== entry.epoch;
    if (deleted) {
      // The row is gone — close this run's session so it cannot orphan,
      // and drop the secret caches the helper re-seeded before the gate
      // (#2109 review round 4, finding 4): remove() clears them too, but
      // an in-flight run seeds AFTER remove() executed.
      if (tunnelId) await sshTunnelClose(tunnelId).catch(() => undefined);
      await closeRowSession(conn).catch(() => undefined);
      sessionPasswords.delete(conn.id);
      sessionSshForms.delete(conn.id);
      return "closed";
    }
    if (entry.gen === undefined) {
      // Generation-less (dialog/loadRoots): the row goes live; the
      // NAVIGATION follows the workspace only while no newer select()
      // advanced it — a dialog connect must not steal the workspace back
      // after the user clicked elsewhere mid-connect (#2109 review round
      // 5, finding 1).
      return entry.navGen === selectGen ? "ok" : "upsert-only";
    }
    if (entry.gen !== selectGen) {
      // A superseded select-driven run. Close its own tunnel, then the
      // row's FOREIGN tunnel — on a same-id double connect the row can
      // carry the winner's, and nulling it without closing would orphan
      // it (round 5, finding 2) — then the id's session.
      if (tunnelId) await sshTunnelClose(tunnelId).catch(() => undefined);
      const row = byId.get(conn.id);
      if (row?.sshTunnelId && row.sshTunnelId !== tunnelId) {
        await sshTunnelClose(row.sshTunnelId).catch(() => undefined);
      }
      await closeRowSession(conn).catch(() => undefined);
      // Un-mark the row this run's dbDisconnect just emptied — the
      // winner's upsert may have re-marked it, and a "connected" row
      // over a closed session never reconnects (ensureConnected would
      // short-circuit).
      if (row) {
        row.connected = false;
        row.sshTunnelId = null;
        // Resync the surface the winner wrote (round 5, finding 3):
        // mirror disconnect()'s finally — the status bar must stop
        // claiming a live session. #2462: the row is DISCONNECTED now,
        // so the name must not stay painted as live either.
        const nav = useShellNavStore();
        if (nav.selectedConnectionId === conn.id) {
          /* #2462: mirror disconnect()'s finally in full — the dead
             session's object (staging Apply could only fail) and the
             query result go with the un-painted status name. */
          if (nav.selectedObject?.connectionId === conn.id) nav.clearObject();
          const status = useShellStatusStore();
          status.setConnection(null, null);
          status.setDone(`Disconnected · ${conn.name}`);
          useQueryResultStore().reset();
        }
      }
      return "closed";
    }
    return "ok";
  }

  /* C81: recency for the hero's Recent section — bumped whenever a
     connection is registered or selected; untouched rows keep name
     order as the tie-break. #2108: `select` persists the bump into the
     profiles store's recents list (the Flutter `recordRecentConnection`
     parity — the hydrate loop's registration bumps stay in-memory, or a
     cold start would rewrite the whole persisted order). */
  const lastUsedAt = reactive(new Map<string, number>());

  function touchRecency(id: string, persist = false) {
    lastUsedAt.set(id, Date.now());
    if (persist) {
      void recordRecentConnection(id).catch(() => undefined);
    }
  }

  function upsert(conn: LiveConnection) {
    const list = items.value;
    const i = list.findIndex((c) => c.id === conn.id);
    if (i >= 0) {
      // #2655: a rename migrates the stack's name-keyed entries so a
      // first-connect failure card never orphans under the old name
      // (security review, stale-identity drift after rename).
      const old = list[i];
      if (old.name !== conn.name) {
        errorStack.value = renameInStack(errorStack.value, old.name, conn.name);
      }
      list[i] = conn;
    } else list.push(conn);
    byId.set(conn.id, conn);
    touchRecency(conn.id);
  }

  function remove(id: string) {
    const gone = byId.get(id);
    byId.delete(id);
    deleteEpoch.set(id, ++deleteCounter);
    sessionPasswords.delete(id);
    sessionSshForms.delete(id);
    // #2655: a deleted connection must not keep its error card on the
    // stack (security review, missing teardown cleanup). Both identities
    // via entryBelongsTo — a same-named sibling keeps its own entries.
    errorStack.value = errorStack.value.filter(
      (e) => !entryBelongsTo(e, id, gone?.name ?? ""),
    );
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
      // #2108: seed the in-memory recency from the persisted list so the
      // hero's Recent section survives a restart. Descending stamps keep
      // the newest-first order; the registration bumps above are
      // overwritten for the persisted ids and stay the floor for the rest.
      const recent = await recentConnectionIds();
      const now = Date.now();
      recent.forEach((id, i) => lastUsedAt.set(id, now - i));
      hydrated.value = true;
      if (items.value.length > 0) {
        status.setDone(
          `${items.value.length} saved connection${items.value.length === 1 ? "" : "s"}`,
        );
      }
    } catch (err) {
      status.setError(formatConnectionError(err));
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
    status.setDone("Demo catalog · UI core (no live DB)");
    return conn;
  }

  /** #2103 edit-save: the live session belongs to the PRE-edit config —
   * close it (and its tunnel) so the profiles_connect below reopens with
   * the saved changes (Flutter _editConnection → reconnect). No-op on the
   * fresh-connect and reconnect paths: those rows are not `connected`. */
  async function closeStaleSession(id: string | null | undefined) {
    const prev = id ? byId.get(id) : undefined;
    if (!prev || prev.mock || !prev.connected) return;
    if (prev.sshTunnelId) {
      await sshTunnelClose(prev.sshTunnelId).catch(() => undefined);
    }
    prev.sshTunnelId = null;
    // The row must not claim a session the close just ended — on a failed
    // re-connect ensureConnected would otherwise short-circuit on it.
    prev.connected = false;
    // #2448: driver rows tear down through ext_driver_stop (closeRowSession).
    await closeRowSession(prev).catch(() => undefined);
  }

  /** #2103: a blank password field means "the saved one" (Flutter
   * mergeSecretsForConnectionUpdate) — the helper sends null, and the
   * connect command reads the keyring instead of overwriting it. The
   * blank test trims, mirroring Flutter's `password!.trim().isEmpty`:
   * a whitespace-only secret counts as blank. "Clear the saved
   * password" is expressible since #2412: the `clearPassword` flag
   * (the form's remove-saved-password toggle) deletes the keyring
   * secret instead of keeping it. */
  function effectivePassword(password?: string | null): string | null {
    return password != null && password.trim().length > 0 ? password : null;
  }

  async function connectSqlite(
    path: string,
    opts?: {
      folderId?: string | null;
      name?: string;
      id?: string | null;
      readOnly?: boolean;
      /** The from-URL intake's raw URI (#2101 follow-up): `null` keeps the
       * persisted URI, `""` clears it (host-mode edit). */
      connectionString?: string | null;
      /** #2109 review: the initiating select() generation — see connectEntryGates. */
      initiatingGen?: number;
      /** #2109 review: the delete epoch at the initiating run's entry. */
      initiatingEpoch?: number;
    },
  ) {
    const status = useShellStatusStore();
    const nav = useShellNavStore();
    const name = opts?.name?.trim() || fileName(path);
    status.setBusy(`Opening ${fileName(path)}…`);
    const entry = connectEntryGates(opts?.id, opts?.initiatingGen, opts?.initiatingEpoch);
    try {
      await closeStaleSession(opts?.id);
      const profile = await profilesConnectSqlite({
        name,
        path,
        folderId: opts?.folderId ?? null,
        id: opts?.id ?? null,
        readOnly: opts?.readOnly ?? false,
        connectionString: opts?.connectionString ?? null,
      });
      const conn: LiveConnection = {
        id: profile.id,
        driver: "sqlite",
        name: profile.name,
        path: profile.path ?? path,
        // #2104: the persisted flag rides the live row too — without it a
        // disconnect + ensureConnected reconnect downgrades the profile
        // (the retry sends an explicit false, not the tri-state None).
        readOnly: profile.read_only,
        folderId: profile.folder_id ?? opts?.folderId ?? null,
        connectionString: profile.connection_string ?? null,
        environment: asEnvironment(profile.environment),
        connected: true,
      };
      // #2109 review (security round): the gate closes this run's
      // session when a deletion or a newer select() superseded it.
      const gate = await connectTailGate(conn, null, entry);
      if (gate === "closed") return conn;
      upsert(conn);
      if (gate === "upsert-only") return conn;
      nav.setExpanded(conn.id, true);
      nav.selectConnection(conn.id);
      status.setConnection(conn.name, conn.path ?? path);
      // C1: the read-only toggle finally lands — the status bar badge
      // follows the persisted flag.
      status.setReadOnly(profile.read_only);
      clearConnectionError(profile.id, name);
      status.setDone(`Connected · ${conn.name}`);
      return conn;
    } catch (err) {
      const msg = formatConnectionError(err);
      // #2684: a superseded run's failure does not repaint the winner.
      if (tailOwnsStatusPaint(entry)) status.setError(msg);
      pushConnectionErrorIfLive(opts?.id, name, msg, entry.epoch);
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
    /** #2412: the edit form's explicit clear — deletes the saved
     * secret instead of keeping it (Flutter removeSavedPassword). */
    clearPassword?: boolean;
    folderId?: string | null;
    id?: string | null;
    ssh?: SshTunnelForm | null;
    sslMode?: string | null;
    /** The from-URL intake's raw URI (#2101 follow-up): `null` keeps the
     * persisted URI, `""` clears it (host-mode edit). */
    connectionString?: string | null;
    /** #2109 review: the initiating select() generation — see connectEntryGates. */
    initiatingGen?: number;
    /** #2109 review: the delete epoch at the initiating run's entry. */
    initiatingEpoch?: number;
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
    /** #2412: the edit form's explicit clear — deletes the saved
     * secret instead of keeping it (Flutter removeSavedPassword). */
    clearPassword?: boolean;
    folderId?: string | null;
    id?: string | null;
    ssh?: SshTunnelForm | null;
    sslMode?: string | null;
    /** The from-URL intake's raw URI (#2101 follow-up): `null` keeps the
     * persisted URI, `""` clears it (host-mode edit). */
    connectionString?: string | null;
    /** #2109 review: the initiating select() generation — see connectEntryGates. */
    initiatingGen?: number;
    /** #2109 review: the delete epoch at the initiating run's entry. */
    initiatingEpoch?: number;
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
    /** #2412: the edit form's explicit clear — deletes the saved
     * secret instead of keeping it (Flutter removeSavedPassword). */
    clearPassword?: boolean;
    /** #2101: canonical TLS mode; absent keeps the persisted one. */
    sslMode?: string | null;
    /** The from-URL intake's raw URI (#2101 follow-up): `null` keeps the
     * persisted URI, `""` clears it (host-mode edit). */
    connectionString?: string | null;
    folderId?: string | null;
    id?: string | null;
    ssh?: SshTunnelForm | null;
    /** #2109 review: the initiating select() generation — see connectEntryGates. */
    initiatingGen?: number;
    /** #2109 review: the delete epoch at the initiating run's entry. */
    initiatingEpoch?: number;
  }) {
    const status = useShellStatusStore();
    const nav = useShellNavStore();
    // #2101: the #1257 fields name replaces the bare `host:port/db`.
    const name =
      opts.name.trim() ||
      fieldsName(
        connectionTypeLabel("redis"),
        opts.host,
        opts.port,
        opts.database ?? "0",
      );
    status.setBusy(
      opts.ssh?.enabled
        ? `Opening SSH tunnel to ${opts.host}:${opts.port}…`
        : `Connecting Redis ${opts.host}:${opts.port}…`,
    );
    let tunnelId: string | null = null;
    // #2109 review (security round): the delete + supersede epochs a
    // mid-flight remove() or newer select() bumps — connectTailGate
    // compares against these in the tail.
    const entry = connectEntryGates(opts.id, opts.initiatingGen, opts.initiatingEpoch);
    // #2412 review: the session cache follows the REQUEST's intent —
    // the command deletes the keyring secret before its own connect can
    // fail, and a stale cache would resurrect the removed password on
    // the next reconnect. The SET side stays on the success tail on
    // purpose: a missing cache entry is harmless (ensureConnected falls
    // back to the keyring, which the command already wrote), while a
    // stale one is not — the asymmetry is the drift direction.
    if (opts.clearPassword && effectivePassword(opts.password) == null) {
      if (opts.id) sessionPasswords.delete(opts.id);
    }
    try {
      await closeStaleSession(opts.id);
      const forward = await openSshIfNeeded(opts.ssh, opts.host, opts.port);
      tunnelId = forward.tunnelId;
      if (tunnelId) {
        status.setBusy(`Connecting Redis via SSH ${forward.host}:${forward.port}…`);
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
        password: effectivePassword(opts.password),
        clearPassword: opts.clearPassword ?? false,
        sslMode: opts.sslMode ?? null,
        connectionString: opts.connectionString ?? null,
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
        connectionString: profile.connection_string ?? null,
        environment: asEnvironment(profile.environment),
        connected: true,
        sshTunnelId: tunnelId,
        sshRemoteHost: tunnelId ? opts.host : null,
        sshRemotePort: tunnelId ? opts.port : null,
        // #2103: the payload's explicit form wins — an edit that toggled
        // the bastion off must not OR in the row's stale `true` (the
        // re-connect would reopen a tunnel the user just removed). The
        // row-flag fallback stays for the form-less reconnect paths.
        sshEnabled: opts.ssh
          ? opts.ssh.enabled === true
          : (opts.id
              ? byId.get(opts.id)?.sshEnabled === true
              : false),
        sslMode: profile.ssl_mode ?? null,
      };
      // #2109 review (security round): a deletion during the connect
      // wins, and so does a newer select() — the gate closes this run's
      // session + tunnel and the row stays with the winning run.
      const gate = await connectTailGate(conn, tunnelId, entry);
      if (gate === "closed") return conn;
      upsert(conn);
      if (gate === "upsert-only") return conn;
      nav.setExpanded(conn.id, true);
      nav.selectConnection(conn.id);
      status.setConnection(conn.name, endpointLabel(conn));
      clearConnectionError(profile.id, name);
      status.setDone(`Connected · ${conn.name}`);
      return conn;
    } catch (err) {
      if (tunnelId) await sshTunnelClose(tunnelId).catch(() => undefined);
      const msg = formatConnectionError(err);
      // #2684: a superseded run's failure does not repaint the winner.
      if (tailOwnsStatusPaint(entry)) status.setError(msg);
      pushConnectionErrorIfLive(opts.id, name, msg, entry.epoch);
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
    /** #2412: the edit form's explicit clear — deletes the saved
     * secret instead of keeping it (Flutter removeSavedPassword). */
    clearPassword?: boolean;
    authSource?: string | null;
    /** #2101: canonical TLS mode; absent keeps the persisted one. */
    sslMode?: string | null;
    /** The from-URL intake's raw URI (#2101 follow-up): `null` keeps the
     * persisted URI, `""` clears it (host-mode edit). */
    connectionString?: string | null;
    folderId?: string | null;
    id?: string | null;
    ssh?: SshTunnelForm | null;
    /** #2109 review: the initiating select() generation — see connectEntryGates. */
    initiatingGen?: number;
    /** #2109 review: the delete epoch at the initiating run's entry. */
    initiatingEpoch?: number;
  }) {
    const status = useShellStatusStore();
    const nav = useShellNavStore();
    // #2101: the #1257 fields name replaces the bare `host:port/db`.
    const name =
      opts.name.trim() ||
      fieldsName(
        connectionTypeLabel("mongodb"),
        opts.host,
        opts.port,
        opts.database,
      );
    status.setBusy(
      opts.ssh?.enabled
        ? `Opening SSH tunnel to ${opts.host}:${opts.port}…`
        : `Connecting Mongo ${opts.host}:${opts.port}…`,
    );
    let tunnelId: string | null = null;
    // #2109 review (security round): the delete + supersede epochs a
    // mid-flight remove() or newer select() bumps — connectTailGate
    // compares against these in the tail.
    const entry = connectEntryGates(opts.id, opts.initiatingGen, opts.initiatingEpoch);
    // #2412 review: the session cache follows the REQUEST's intent —
    // the command deletes the keyring secret before its own connect can
    // fail, and a stale cache would resurrect the removed password on
    // the next reconnect. The SET side stays on the success tail on
    // purpose: a missing cache entry is harmless (ensureConnected falls
    // back to the keyring, which the command already wrote), while a
    // stale one is not — the asymmetry is the drift direction.
    if (opts.clearPassword && effectivePassword(opts.password) == null) {
      if (opts.id) sessionPasswords.delete(opts.id);
    }
    try {
      await closeStaleSession(opts.id);
      const forward = await openSshIfNeeded(opts.ssh, opts.host, opts.port);
      tunnelId = forward.tunnelId;
      if (tunnelId) {
        status.setBusy(`Connecting Mongo via SSH ${forward.host}:${forward.port}…`);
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
        password: effectivePassword(opts.password),
        clearPassword: opts.clearPassword ?? false,
        authSource: opts.authSource ?? null,
        sslMode: opts.sslMode ?? null,
        connectionString: opts.connectionString ?? null,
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
        connectionString: profile.connection_string ?? null,
        environment: asEnvironment(profile.environment),
        connected: true,
        sshTunnelId: tunnelId,
        sshRemoteHost: tunnelId ? opts.host : null,
        sshRemotePort: tunnelId ? opts.port : null,
        // #2103: the payload's explicit form wins — an edit that toggled
        // the bastion off must not OR in the row's stale `true` (the
        // re-connect would reopen a tunnel the user just removed). The
        // row-flag fallback stays for the form-less reconnect paths.
        sshEnabled: opts.ssh
          ? opts.ssh.enabled === true
          : (opts.id
              ? byId.get(opts.id)?.sshEnabled === true
              : false),
        sslMode: profile.ssl_mode ?? null,
      };
      // #2109 review (security round): a deletion during the connect
      // wins, and so does a newer select() — the gate closes this run's
      // session + tunnel and the row stays with the winning run.
      const gate = await connectTailGate(conn, tunnelId, entry);
      if (gate === "closed") return conn;
      upsert(conn);
      if (gate === "upsert-only") return conn;
      nav.setExpanded(conn.id, true);
      nav.selectConnection(conn.id);
      status.setConnection(conn.name, endpointLabel(conn));
      clearConnectionError(profile.id, name);
      status.setDone(`Connected · ${conn.name}`);
      return conn;
    } catch (err) {
      if (tunnelId) await sshTunnelClose(tunnelId).catch(() => undefined);
      const msg = formatConnectionError(err);
      // #2684: a superseded run's failure does not repaint the winner.
      if (tailOwnsStatusPaint(entry)) status.setError(msg);
      pushConnectionErrorIfLive(opts.id, name, msg, entry.epoch);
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
      /** #2412: the edit form's explicit clear — deletes the saved
       * secret instead of keeping it (Flutter removeSavedPassword). */
      clearPassword?: boolean;
      folderId?: string | null;
      id?: string | null;
      ssh?: SshTunnelForm | null;
      sslMode?: string | null;
      /** The from-URL intake's raw URI (#2101 follow-up): `null` keeps the
       * persisted URI, `""` clears it (host-mode edit). */
      connectionString?: string | null;
      /** #2109 review: the initiating select() generation — see connectEntryGates. */
      initiatingGen?: number;
      /** #2109 review: the delete epoch at the initiating run's entry. */
      initiatingEpoch?: number;
    },
  ) {
    const status = useShellStatusStore();
    const nav = useShellNavStore();
    // #2101: the #1257 fields name replaces `user@host/db` — the URI-less
    // fallback; a pasted URL in `host` is named by the Rust `url_naming`
    // helper (profiles_connect_*), the from-URL dialog by #1257 rules.
    const name =
      opts.name.trim() ||
      fieldsName(
        connectionTypeLabel(driver === "mysql" ? "mysql" : "postgresql"),
        opts.host,
        opts.port,
        opts.database,
      );
    status.setBusy(
      opts.ssh?.enabled
        ? `Opening SSH tunnel to ${opts.host}:${opts.port}…`
        : `Connecting ${opts.host}:${opts.port}…`,
    );
    let tunnelId: string | null = null;
    // #2109 review (security round): the delete + supersede epochs a
    // mid-flight remove() or newer select() bumps — connectTailGate
    // compares against these in the tail.
    const entry = connectEntryGates(opts.id, opts.initiatingGen, opts.initiatingEpoch);
    // #2412 review: the session cache follows the REQUEST's intent —
    // the command deletes the keyring secret before its own connect can
    // fail, and a stale cache would resurrect the removed password on
    // the next reconnect. The SET side stays on the success tail on
    // purpose: a missing cache entry is harmless (ensureConnected falls
    // back to the keyring, which the command already wrote), while a
    // stale one is not — the asymmetry is the drift direction.
    if (opts.clearPassword && effectivePassword(opts.password) == null) {
      if (opts.id) sessionPasswords.delete(opts.id);
    }
    try {
      await closeStaleSession(opts.id);
      const forward = await openSshIfNeeded(opts.ssh, opts.host, opts.port);
      tunnelId = forward.tunnelId;
      if (tunnelId) {
        status.setBusy(`Connecting via SSH ${forward.host}:${forward.port}…`);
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
              password: effectivePassword(opts.password),
              clearPassword: opts.clearPassword ?? false,
              folderId: opts.folderId ?? null,
              id: opts.id ?? null,
              sslMode: opts.sslMode ?? null,
              connectionString: opts.connectionString ?? null,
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
              password: effectivePassword(opts.password),
              clearPassword: opts.clearPassword ?? false,
              folderId: opts.folderId ?? null,
              id: opts.id ?? null,
              sslMode: opts.sslMode ?? null,
              connectionString: opts.connectionString ?? null,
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
        connectionString: profile.connection_string ?? null,
        environment: asEnvironment(profile.environment),
        connected: true,
        sshTunnelId: tunnelId,
        sshRemoteHost: tunnelId ? opts.host : null,
        sshRemotePort: tunnelId ? opts.port : null,
        // #2103: the payload's explicit form wins — an edit that toggled
        // the bastion off must not OR in the row's stale `true` (the
        // re-connect would reopen a tunnel the user just removed). The
        // row-flag fallback stays for the form-less reconnect paths.
        sshEnabled: opts.ssh
          ? opts.ssh.enabled === true
          : (opts.id
              ? byId.get(opts.id)?.sshEnabled === true
              : false),
        sslMode: profile.ssl_mode ?? null,
      };
      // #2109 review (security round): a deletion during the connect
      // wins, and so does a newer select() — the gate closes this run's
      // session + tunnel and the row stays with the winning run.
      const gate = await connectTailGate(conn, tunnelId, entry);
      if (gate === "closed") return conn;
      upsert(conn);
      if (gate === "upsert-only") return conn;
      nav.setExpanded(conn.id, true);
      nav.selectConnection(conn.id);
      status.setConnection(conn.name, endpointLabel(conn));
      clearConnectionError(profile.id, name);
      status.setDone(`Connected · ${conn.name}`);
      return conn;
    } catch (err) {
      if (tunnelId) await sshTunnelClose(tunnelId).catch(() => undefined);
      const msg = formatConnectionError(err);
      // #2684: a superseded run's failure does not repaint the winner.
      if (tailOwnsStatusPaint(entry)) status.setError(msg);
      pushConnectionErrorIfLive(opts.id, name, msg, entry.epoch);
      throw err;
    }
  }

  /// #2395: an extension-driver connection — upsert the profile with the
  /// driver id + extension id + the options bag, save the password to the
  /// keyring, and start the driver session (the runtime's
  /// ensureConnected). The tree/sidebar wiring for driver connections is
  /// #2396's surface — the profile persists until then.
  async function connectExtensionDriver(opts: {
    driverId: string;
    extensionId: string;
    name: string;
    host: string;
    port: number;
    database: string;
    user: string;
    password?: string | null;
    folderId?: string | null;
    safeMode?: boolean | null;
    id?: string | null;
  }) {
    const status = useShellStatusStore();
    const now = nowEpochSeconds();
    // #2109 gate parity: capture the delete epoch BEFORE ANY await below
    // — a remove() mid-flight must still trip the tail's gate (including
    // the MIN-5 profilesList await). The dialog passes no initiating
    // generation (a fresh row goes live even when a tree click bumped
    // selectGen mid-connect).
    const entry = connectEntryGates(opts.id);
    // #2448: the deleted-run compensation — remove() landed mid-flight
    // (the delete epoch moved) and this run's upsert resurrected the
    // profile of a gone row; the DB keeps no orphan (profiles_delete also
    // clears the keyring slots). A no-op while the epoch stands.
    const compensateDeletedRun = async (id: string) => {
      if ((deleteEpoch.get(id) ?? 0) === entry.epoch) return;
      await profilesDelete(id).catch(() => undefined);
      sessionPasswords.delete(id);
    };
    // #2448: the live row the persisted profile materializes into — the
    // success tail and the failed-edit compensation share the mapping.
    const rowFromSaved = (p: ConnectionProfile): LiveConnection => ({
      id: p.id,
      driver: p.driver,
      extensionId: p.extension_id ?? opts.extensionId,
      name: p.name,
      host: p.host ?? opts.host,
      port: p.port != null ? Number(p.port) : opts.port,
      database: p.database_name ?? opts.database,
      user: p.username ?? opts.user,
      folderId: p.folder_id ?? null,
      connectionString: p.connection_string ?? null,
      environment: asEnvironment(p.environment),
      driverOptions: p.driver_options ?? null,
      connected: true,
    });
    status.setBusy(`Connecting ${opts.host}:${opts.port}…`);
    // #2103 parity for the edit path: the live session belongs to the
    // pre-edit config — close it so ext_driver_start respawns.
    await closeStaleSession(opts.id);
    try {
      /* #2779 MIN-5: profiles_upsert is a FULL-row replacement, and an
         EDIT must round-trip the persisted fields the dialog does not own
         (store.rs: "every round-tripping caller carries it") — a
         from-scratch literal re-stamped created_at, reset sort_order and
         erased connection_string on every driver edit. The built-in
         drivers merge over `store.get(&existing_id)` on the Rust side;
         this is the one round-tripping caller that runs in TS. The read
         is INSIDE the try: a failed list fails the edit (status bar +
         error card) instead of silently wiping the persisted fields. */
      const existing =
        opts.id != null
          ? ((await profilesList()).find((p) => p.id === opts.id) ?? null)
          : null;
      const profile: ConnectionProfile = {
        id: opts.id ?? `conn-${crypto.randomUUID()}`,
        driver: opts.driverId,
        name:
          opts.name.trim() ||
          `${opts.user}@${opts.host}:${opts.port}`,
        host: opts.host,
        port: opts.port,
        username: opts.user,
        database_name: opts.database,
        extension_id: opts.extensionId,
        /* #2779 review: the dialog's safeMode OVERLAYS the persisted
           options bag — the bag may carry keys the dialog does not own,
           and a dialog that carries no safeMode keeps the bag instead of
           wiping it (full-row replacement). */
        driver_options:
          opts.safeMode == null
            ? (existing?.driver_options ?? null)
            : mergeOptionsBag(existing?.driver_options, opts.safeMode),
        // The dialog has no environment field (#2105 — the Connection menu
        // owns the tag): an EDIT preserves the persisted tag, a create
        // starts untagged. #2779 review: ONE snapshot — when the fresh
        // read FOUND the row it is the only source (a null tag means
        // untagged, not "ask the live row"); the byId fallback only
        // covers a read that missed the row.
        environment:
          existing != null
            ? (existing.environment ?? null)
            : ((opts.id
                ? byId.get(opts.id)?.environment
                : undefined) ?? null),
        folder_id: opts.folderId ?? null,
        connection_string: existing?.connection_string ?? null,
        sort_order: existing?.sort_order ?? 0,
        created_at: existing?.created_at ?? now,
        updated_at: now,
        read_only: existing?.read_only ?? false,
      };
      const saved = await profilesUpsert(profile);
      if (opts.password) {
        await profilesSetPassword(saved.id, opts.password);
        sessionPasswords.set(saved.id, opts.password);
      }
      try {
        await extDriverStart(saved.id);
      } catch (err) {
        // A failed FIRST connect leaves nothing behind: the profile row
        // and both keyring slots go with it (#2395 review — fail-open
        // partial persistence otherwise strands a profile with no
        // session). profiles_delete clears both keyring slots. An EDIT
        // keeps its profile — the row was saved before this dialog, and
        // a transient start failure must not delete it; the next
        // ensureConnected retries the session under the new config.
        if (opts.id == null) {
          await profilesDelete(saved.id).catch(() => undefined);
          sessionPasswords.delete(saved.id);
        } else if ((deleteEpoch.get(saved.id) ?? 0) === entry.epoch) {
          // #2448: the failed EDIT's profile now carries the NEW config —
          // re-materialize the row (disconnected) so the store, the
          // profile and the keyring agree, and the next ensureConnected
          // retries under it.
          upsert({ ...rowFromSaved(saved), connected: false });
        } else {
          // A deletion landed mid-flight — the row stays deleted and the
          // profile this run resurrected gets compensated (the same
          // compensation the gate-closed tail applies).
          await compensateDeletedRun(saved.id);
        }
        throw err;
      }
      // #2448: materialize the row — the sidebar/tree render the store,
      // and a driver session has no ConnectionRegistry entry to appear
      // through. The tail mirrors the built-in connect helpers: the gate
      // closes this run's session when a deletion superseded it.
      const conn = rowFromSaved(saved);
      const gate = await connectTailGate(conn, null, entry);
      if (gate === "closed") {
        // The delete gate fired (a generation-less run is never
        // superseded): compensate for the profile this run's upsert may
        // have resurrected after remove() — the store row is gone, and
        // an orphaned profile would outlive the connection.
        await compensateDeletedRun(saved.id);
        return saved;
      }
      upsert(conn);
      if (gate === "upsert-only") return saved;
      const nav = useShellNavStore();
      nav.setExpanded(conn.id, true);
      nav.selectConnection(conn.id);
      status.setConnection(conn.name, endpointLabel(conn));
      clearConnectionError(saved.id, opts.name);
      status.setDone(`Connected · ${saved.name}`);
      return saved;
    } catch (err) {
      const msg = formatConnectionError(err);
      // #2684: a superseded run's failure does not repaint the winner.
      if (tailOwnsStatusPaint(entry)) status.setError(msg);
      pushConnectionErrorIfLive(opts.id, opts.name, msg, entry.epoch);
      throw err;
    }
  }

  async function ensureConnected(id: string, initiatingGen?: number) {
    const conn = byId.get(id);
    if (!conn || conn.mock) return conn ?? null;
    if (conn.connected) {
      // #2540: a dead tunnel must not short-circuit — tunnelDeathOf
      // un-marks the row (and closes the zombie session), and the
      // reconnect below reopens the tunnel from the cached form.
      // Review (security round): re-check `conn.connected` after the
      // await — a concurrent run may have un-marked the row mid-flight;
      // a gone row (remove() during the liveness await) must not be
      // resurrected by the reconnect.
      if ((await tunnelDeathOf(conn)) === null && conn.connected) return conn;
      if (!byId.has(id)) return null;
    }
    // #2109 review (round 4): capture the delete epoch BEFORE the
    // bastion-form await below — a remove() during that await must still
    // trip the tails' delete gate; the helpers' own capture would happen
    // after the bump and miss it (resurrecting the deleted row).
    const initiatingEpoch = deleteEpoch.get(id) ?? 0;
    // #2448: the driver session runtime IS the session for extension
    // drivers — ext_driver_start reuses a live session and respawns a dead
    // one (the eviction #2375 made lazy is Rust-side), reading the keyring
    // secret itself. No registry session, no tunnel, no SSH form.
    if ("extensionId" in conn) {
      const status = useShellStatusStore();
      status.setBusy(`Connecting ${conn.name}…`);
      // The re-auth dialog's fresh secret lands in the session cache and
      // the built-in helpers ride it into profiles_connect (Rust writes
      // the keyring there). ext_driver_start reads the keyring via
      // driver_inputs — push the cached secret first or a db-reauth
      // dead-ends against the old one.
      const cachedSecret = sessionPasswords.get(conn.id);
      if (cachedSecret != null) {
        await profilesSetPassword(conn.id, cachedSecret);
      }
      // #2655: the extension branch's failure rides the error stack like
      // every sibling connect path (security review, sibling-path-parity).
      try {
        await extDriverStart(conn.id);
      } catch (err) {
        const msg = formatConnectionError(err);
        status.setError(msg);
        pushConnectionErrorIfLive(conn.id, conn.name, msg, initiatingEpoch);
        throw err;
      }
      // The row can be removed DURING the start await — a detached row
      // must not claim a live session; close it and let select()'s
      // tombstone see the vanish (the built-in tails gate the same
      // deletion, #2109).
      if (!byId.has(id) || (deleteEpoch.get(id) ?? 0) !== initiatingEpoch) {
        await closeRowSession(conn).catch(() => undefined);
        return null;
      }
      conn.connected = true;
      clearConnectionError(conn.id, conn.name);
      return conn;
    }
    if (conn.driver === "sqlite") {
      return connectSqlite(conn.path ?? "", {
        name: conn.name,
        folderId: conn.folderId,
        id: conn.id,
        readOnly: conn.readOnly,
        initiatingGen,
        initiatingEpoch,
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
        // #2415: the row's canonical mode (from profile.ssl_mode) rides
        // the reconnect — the session layer raises TLS from it.
        sslMode: conn.sslMode ?? null,
        folderId: conn.folderId,
        id: conn.id,
        ssh: sshForm,
        initiatingGen,
        initiatingEpoch,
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
        // #2415: the row's canonical mode rides the reconnect.
        sslMode: conn.sslMode ?? null,
        folderId: conn.folderId,
        id: conn.id,
        ssh: sshForm,
        initiatingGen,
        initiatingEpoch,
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
      initiatingGen,
      initiatingEpoch,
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
      // #2448: driver rows tear down through ext_driver_stop.
      if (conn && !conn.mock && conn.connected) {
        await closeRowSession(conn);
      }
    } catch (err) {
      // #2129: the finally below still cleans the UI; say why it failed —
      // and keep the error visible instead of overwriting it below.
      failed = true;
      status.setError(formatConnectionError(err));
    } finally {
      if (conn?.sshTunnelId) {
        await sshTunnelClose(conn.sshTunnelId).catch(() => undefined);
        conn.sshTunnelId = null;
      }
      if (conn) {
        // #2105 review round: mock rows share the real-row semantics —
        // a disconnect marks the row disconnected instead of REMOVING
        // it, so every surface (the Connection menu, the panel ctx, the
        // palette commands) gets the same behaviour from the store.
        conn.connected = false;
      } else {
        remove(id);
      }
      /* #2685: the single drop-site — the tree cache dies WITH the
         session on every disconnect path (panel ctx, menu, palette), so a
         reconnect re-fetches the roots instead of serving stale children;
         call-sites no longer carry their own tree.drop. */
      dropTreeCache(id);
      if (nav.selectedConnectionId === id) {
        /* #2462: the workspace must not stay live over the dead session —
           clear the object (its staging Apply could only fail) and the
           query result, and unclaim the name/host so the status dot
           goes dark. The row stays SELECTED for the reconnect-on-click
           paths (select / ensureConnected). The "Disconnected" message
           survives the clear() inside setConnection — it rides as the
           second argument's message, not the name. */
        if (nav.selectedObject?.connectionId === id) nav.clearObject();
        if (!failed) {
          status.setConnection(null, null);
          status.setDone(
            conn ? `Disconnected · ${conn.name}` : "No connection",
          );
        }
        useQueryResultStore().reset();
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
            // #2448: driver rows tear down through ext_driver_stop.
            await closeRowSession(conn);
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
        status.setError(formatConnectionError(err));
      }
    }
    // #2685: the single drop-site — same contract as disconnect()'s
    // finally: the session died even when profilesDelete failed, so the
    // cache must die with it (the row survives, the next ensureConnected
    // re-opens and the tree re-fetches).
    dropTreeCache(id);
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
      // #2465: the successor may be disconnected (or hidden in a collapsed
      // folder) — only claim "Connected" when the row actually is.
      status.setDone(
        next
          ? next.connected
            ? `Connected · ${next.name}`
            : `Selected · ${next.name}`
          : "No connection",
      );
    }
  }

  /** #2109 review (security round): select() has NO in-flight dedup —
   * every click runs its own ensureConnected, and the tails
   * (selectConnection / setConnection / setDone) could land in the OLDER
   * click's order after a newer one, so a caller's own selectObject wrote
   * on top of a stale tail. One store-level generation token: a newer
   * select() supersedes the older run's tail, and the boolean return tells
   * the caller whether its continuation still owns the workspace —
   * false = superseded, or the connection vanished mid-connect. */
  let selectGen = 0;

  async function select(id: string): Promise<boolean> {
    const nav = useShellNavStore();
    const status = useShellStatusStore();
    const gen = ++selectGen;
    let conn = byId.get(id);
    if (!conn) return false;
    // #2108: a user selection persists — the hydrate loop's registration
    // bumps stay in-memory (they would otherwise rewrite the persisted
    // order with the profile-list order on every cold start).
    touchRecency(id, true);
    if (!conn.mock && !conn.connected) {
      try {
        // #2109 review: the run's own generation — ensureConnected
        // awaits (the bastion-form reconstruction) before the connect
        // helper starts, and a newer select() must not let this run's
        // tail pass its supersede gate (#2109 review, security round).
        conn = (await ensureConnected(id, gen)) ?? conn;
      } catch (err) {
        // Still select so Overview/SQL are reachable. An auth-class
        // failure offers re-auth right away (Flutter parity, #2133);
        // other errors keep the status-bar path. The annotation from
        // openSshIfNeeded tells which credential rejected — the dialog
        // must retry THAT slot, not blindly the DB password.
        // #2109 review (security round): a SUPERSEDED run still records
        // the rejection — the re-auth dialog and submitReauthPassword's
        // rollback read reauthTarget, and the signal must survive
        // supersession — but only while the connection lives: remove()
        // cleared a dialog target pointing at a deleted id, and one
        // aimed at a dead id would reopen nothing.
        const superseded = gen !== selectGen;
        const alive = byId.has(id);
        if (alive && isAuthError(err)) {
          const credential =
            typeof err === "object" && err !== null &&
            (err as { queryaCredential?: string }).queryaCredential === "ssh"
              ? ("ssh" as const)
              : ("db" as const);
          reauthTarget.value = { conn, credential };
        }
        if (superseded || !alive) return false;
        nav.selectConnection(id);
        status.setConnection(conn.name, endpointLabel(conn));
        // true — this run owns the tail; the caller's continuation still
        // wins (the object opens on a failed connect by design).
        return true;
      }
    }
    if (gen !== selectGen) return false;
    // #2109 review: the connection can be deleted while ensureConnected
    // ran — a selectObject aimed at a dead id renders nothing. This is
    // the deterministic tombstone (security-round finding): the connect
    // tails' delete gate skips their upsert, so an in-flight connect can
    // no longer refill byId and mask the deletion.
    if (!byId.has(id)) return false;
    nav.selectConnection(id);
    status.setConnection(conn.name, endpointLabel(conn));
    status.setDone(
      conn.mock
        ? "Demo catalog · UI core (no live DB)"
        : `Connected · ${conn.name}`,
    );
    return true;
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
          useShellStatusStore().setError(formatConnectionError(err));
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

  /** #2779 MIN-4: the same WRITE-FIRST contract as setEnvironment below —
   * the row mutates only once the DB acknowledged, so a failed upsert
   * cannot leave the row in the new folder while the DB keeps the old one
   * (drift until restart; hydrate does not overwrite an existing byId).
   * The payload snapshots THIS move's folder, like the environment write. */
  async function moveToFolder(connectionId: string, folderId: string | null) {
    const conn = byId.get(connectionId);
    if (!conn) return;
    if (conn.mock) {
      conn.folderId = folderId;
      return;
    }
    try {
      await profilesUpsert(toProfile({ ...conn, folderId }));
      conn.folderId = folderId;
    } catch (err) {
      const status = useShellStatusStore();
      status.setError(formatConnectionError(err));
    }
  }

  /** #2105: the Connection menu's write path — tag the connection's
   * environment (null untagged) and persist it. WRITE-FIRST: the row
   * mutates only once the DB acknowledged — a failed write cannot leave
   * drift, and a concurrent pick cannot be clobbered by a stale rollback
   * (the pre-await snapshot race, review round). A mock row stays
   * session-only; a failed write surfaces on the status bar. */
  async function setEnvironment(
    id: string,
    environment: ConnectionEnvironment | null,
  ) {
    const conn = byId.get(id);
    if (!conn) return;
    if (conn.mock) {
      conn.environment = environment;
      return;
    }
    try {
      // The payload snapshots THIS write's value — overlapping picks
      // each carry their own tag, the last acknowledged write wins.
      await profilesUpsert(toProfile({ ...conn, environment }));
      conn.environment = environment;
    } catch (err) {
      const status = useShellStatusStore();
      status.setError(formatConnectionError(err));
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
            status.setError(formatConnectionError(err));
          });
        }
      }
    }
  }

  return {
    items,
    byId,
    errorStack,
    hydrated,
    hydrate,
    lastUsedAt,
    launchDemo,
    connectSqlite,
    connectPostgres,
    connectExtensionDriver,
    connectMysql,
    connectRedis,
    connectMongo,
    ensureConnected,
    surfaceTunnelDeath,
    surfaceDriverError,
    disconnect,
    removeConnection,
    select,
    reauthTarget,
    submitReauthPassword,
    dismissReauth,
    moveToFolder,
    detachFolder,
    setEnvironment,
  };
});
