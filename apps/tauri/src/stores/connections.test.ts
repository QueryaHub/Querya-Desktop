import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/connection")>();
  return {
    ...actual, // pure helpers (isAuthError #2133) stay real
    dbDisconnect: vi.fn(async () => {}),
    formatConnectionError: (e: unknown) =>
      e instanceof Error ? e.message : String(e),
    profilesConnectMysql: vi.fn(),
    profilesConnectPostgres: vi.fn(),
    profilesConnectSqlite: vi.fn(),
    profilesBastionForm: vi.fn(async () => null),
    profilesDelete: vi.fn(async () => true),
    profilesList: vi.fn(async () => []),
    profilesSetPassword: vi.fn(async () => {}),
    profilesUpsert: vi.fn(async () => {}),
    recentConnectionIds: vi.fn(async () => []),
    recordRecentConnection: vi.fn(async () => {}),
  };
});
vi.mock("../api/folders", () => ({
  foldersList: vi.fn(async () => []),
  foldersUpsert: vi.fn(async () => {}),
  foldersDelete: vi.fn(async () => true),
}));
vi.mock("../api/extensions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/extensions")>();
  return {
    ...actual,
    extDriverStart: vi.fn(async () => ({
      connectionId: "ch1",
      sessionId: "s1",
      wireId: 1,
      extensionId: "queryahub.clickhouse-driver",
      driverId: "clickhouse",
    })),
    extDriverStop: vi.fn(async () => {}),
  };
});
vi.mock("../api/mongo", () => ({ profilesConnectMongo: vi.fn() }));
vi.mock("../api/redis", () => ({ profilesConnectRedis: vi.fn() }));
vi.mock("../api/sshTunnel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/sshTunnel")>();
  return {
    ...actual, // pure helpers (toBastionPayload) stay real (#2150)
    sshTunnelClose: vi.fn(async () => true),
    sshTunnelOpen: vi.fn(),
    // #2540: the liveness view — every test keeps the registry empty
    // unless it stages a dead tunnel itself.
    sshTunnelList: vi.fn(async () => []),
    toOpenRequest: vi.fn((_form: unknown, host: string, port: number) => ({
      bastionHost: "bastion",
      bastionPort: 22,
      username: "su",
      remoteHost: host,
      remotePort: port,
    })),
  };
});
// #2460: queryResult.run()'s stream transport — the connection-switch
// tests set their own implementation per case (the run-token matrix
// itself lives in queryResult.test.ts).
vi.mock("../api/query", () => ({ dbExecuteQuery: vi.fn() }));

import {
  dbDisconnect,
  profilesBastionForm,
  profilesConnectPostgres,
  profilesConnectSqlite,
  profilesDelete,
  profilesList,
  profilesSetPassword,
  profilesUpsert,
  recordRecentConnection,
  recentConnectionIds,
} from "../api/connection";
import { extDriverStart, extDriverStop } from "../api/extensions";
import { profilesConnectMongo } from "../api/mongo";
import { profilesConnectRedis } from "../api/redis";
import { dbExecuteQuery, type QueryEvent } from "../api/query";
import { useQueryResultStore } from "./queryResult";
import { useShellNavStore } from "./shellNav";
import { useShellStatusStore } from "./shellStatus";
import {
  sshTunnelClose,
  sshTunnelList,
  sshTunnelOpen,
  toOpenRequest,
} from "../api/sshTunnel";
import type { ConnectionProfile } from "../api/connection";
import {
  fromProfile,
  toProfile,
  useConnectionsStore,
  type LiveConnection,
} from "./connections";

// The folders store reads localStorage at setup; jsdom ships one, the
// in-memory stub is belt-and-braces (#2792).
const mem = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
});

const pgProfile = {
  id: "pg1",
  driver: "postgres" as const,
  name: "prod",
  host: "db.example.com",
  port: 5432,
  username: "u",
  database_name: "app",
  folder_id: null,
  sort_order: 0,
  created_at: "0",
  updated_at: "0",
  ssh_enabled: true,
        read_only: false,
};

const sshForm = {
  enabled: true,
  host: "bastion",
  port: 22,
  username: "su",
  authType: "password" as const,
  password: "sp",
  privateKeyPath: "",
  passphrase: "",
  jumpHosts: [],
};

describe("connections store — SSH reconnect (#2029)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    vi.mocked(profilesConnectPostgres).mockResolvedValue({ ...pgProfile });
    vi.mocked(sshTunnelOpen).mockResolvedValue({
      id: "t1",
      localHost: "127.0.0.1",
      localPort: 54321,
      remoteHost: "db.example.com",
      remotePort: 5432,
      dead: false,
    });
    vi.mocked(sshTunnelClose).mockResolvedValue(true);
  });

  it("persists the real host with a tunnel override on connect", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
      ssh: sshForm,
    });

    expect(sshTunnelOpen).toHaveBeenCalledTimes(1);
    expect(profilesConnectPostgres).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "db.example.com",
        tunnelHost: "127.0.0.1",
        tunnelPort: 54321,
        sshEnabled: true,
      }),
    );
  });

  it("reopens the tunnel toward the remote target after disconnect", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
      ssh: sshForm,
    });
    await store.disconnect("pg1");
    expect(sshTunnelClose).toHaveBeenCalledWith("t1");

    await store.ensureConnected("pg1");

    expect(sshTunnelOpen).toHaveBeenCalledTimes(2);
    expect(profilesConnectPostgres).toHaveBeenCalledTimes(2);
    // The reconnect targets the REMOTE host, never the stale local forward.
    expect(toOpenRequest).toHaveBeenLastCalledWith(
      sshForm,
      "db.example.com",
      5432,
    );
    expect(profilesConnectPostgres).toHaveBeenLastCalledWith(
      expect.objectContaining({
        host: "db.example.com",
        tunnelHost: "127.0.0.1",
        sshEnabled: true,
      }),
    );
  });

  /* #2540: dead-tunnel surfacing — a row must not keep claiming a
     session the dead tunnel was serving. */
  it("ensureConnected reopens a dead tunnel instead of short-circuiting (#2540)", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
      ssh: sshForm,
    });
    vi.mocked(sshTunnelList).mockResolvedValueOnce([
      {
        id: "t1",
        localHost: "127.0.0.1",
        localPort: 54321,
        remoteHost: "db.example.com",
        remotePort: 5432,
        dead: true,
        error: "session closed",
      },
    ]);

    await store.ensureConnected("pg1");

    // The dead tunnel did not short-circuit: the row reopened through
    // the cached bastion form.
    expect(sshTunnelOpen).toHaveBeenCalledTimes(2);
    expect(store.byId.get("pg1")?.connected).toBe(true);
  });

  it("a dead tunnel un-marks the row and returns its error (#2540)", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
      ssh: sshForm,
    });
    vi.mocked(sshTunnelList).mockResolvedValueOnce([
      {
        id: "t1",
        localHost: "127.0.0.1",
        localPort: 54321,
        remoteHost: "db.example.com",
        remotePort: 5432,
        dead: true,
        error: "session closed",
      },
    ]);

    const death = await store.surfaceTunnelDeath("pg1");

    expect(death).toBe("session closed");
    expect(store.byId.get("pg1")?.connected).toBe(false);
    expect(store.byId.get("pg1")?.sshTunnelId).toBeNull();
    // The zombie session the registry may still hold closes with the row.
    expect(dbDisconnect).toHaveBeenCalledWith("pg1");
  });

  it("a tunnel missing from the registry counts as dead (#2540)", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
      ssh: sshForm,
    });
    // The registry no longer lists the row's tunnel (purged after death).
    vi.mocked(sshTunnelList).mockResolvedValue([]);

    const death = await store.surfaceTunnelDeath("pg1");

    expect(death).toBe("SSH tunnel died");
    expect(store.byId.get("pg1")?.connected).toBe(false);
    expect(store.byId.get("pg1")?.sshTunnelId).toBeNull();
  });

  it("an unreadable list keeps the fail-open short-circuit (#2540)", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
      ssh: sshForm,
    });
    vi.mocked(sshTunnelList).mockRejectedValueOnce(new Error("ipc down"));

    const death = await store.surfaceTunnelDeath("pg1");

    expect(death).toBeNull();
    expect(store.byId.get("pg1")?.connected).toBe(true);
  });

  it("an alive tunnel keeps the short-circuit (#2540)", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
      ssh: sshForm,
    });
    vi.mocked(sshTunnelList).mockResolvedValueOnce([
      {
        id: "t1",
        localHost: "127.0.0.1",
        localPort: 54321,
        remoteHost: "db.example.com",
        remotePort: 5432,
        dead: false,
        error: null,
      },
    ]);

    await store.ensureConnected("pg1");

    expect(sshTunnelOpen).toHaveBeenCalledTimes(1);
    expect(profilesConnectPostgres).toHaveBeenCalledTimes(1);
  });

  it("keeps the connection when profilesDelete fails (#2129)", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    });
    vi.mocked(profilesDelete).mockRejectedValueOnce(new Error("disk on fire"));
    await store.removeConnection("pg1");
    expect(store.byId.has("pg1")).toBe(true);
    expect(useShellStatusStore().statusMessage).toContain("disk on fire");
    // The row survives with a dead session — ensureConnected must re-open it.
    expect(store.byId.get("pg1")?.connected).toBe(false);
  });

  /* #2462: a disconnect must clear the dead session's surfaces — the
     status bar stops claiming a live name (the dot goes dark) and the
     object selection + query result go with it. */
  it("disconnect clears the status name, object selection and result (#2462)", async () => {
    const store = useConnectionsStore();
    const status = useShellStatusStore();
    const nav = useShellNavStore();
    const query = useQueryResultStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    });
    // A result and an open table object belong to the live session.
    await query.run("SELECT 1");
    nav.selectObject({
      connectionId: "pg1",
      name: "customers",
      kind: "table",
      objectId: "customers",
    });
    expect(status.connectionName).toBe("prod");

    await store.disconnect("pg1");

    expect(store.byId.get("pg1")?.connected).toBe(false);
    expect(status.connectionName).toBeNull();
    expect(status.statusMessage).toContain("Disconnected");
    // The row stays SELECTED — the reconnect-on-click paths need it.
    expect(nav.selectedConnectionId).toBe("pg1");
    expect(nav.selectedObject).toBeNull();
    expect(query.columns).toEqual([]);
    expect(query.rows).toEqual([]);
  });

  it("keeps the disconnect error visible (#2129)", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    });
    vi.mocked(dbDisconnect).mockRejectedValueOnce(new Error("socket gone"));
    await store.disconnect("pg1");
    const message = useShellStatusStore().statusMessage ?? "";
    expect(message).toContain("socket gone");
    expect(message).not.toContain("Disconnected");
  });

  it("surfaces a failed detachFolder upsert (#2129)", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    });
    await store.moveToFolder("pg1", "folder-1");
    vi.mocked(profilesUpsert).mockRejectedValueOnce(new Error("lock busy"));
    store.detachFolder("folder-1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useShellStatusStore().statusMessage).toContain("lock busy");
  });

  it("round-trips the read-only flag through fromProfile/toProfile", () => {
    const p = {
      id: "ro1",
      driver: "sqlite",
      name: "ro",
      path: "/tmp/ro.db",
      host: null,
      port: null,
      username: null,
      database_name: null,
      folder_id: null,
      sort_order: 0,
      created_at: "n",
      updated_at: "n",
      ssh_enabled: false,
      read_only: true,
    } as ConnectionProfile;
    const conn = fromProfile(p) as Extract<
      LiveConnection,
      { driver: "sqlite" }
    > | null;
    expect(conn?.readOnly).toBe(true);
    expect(toProfile(conn!).read_only).toBe(true);
  });

  /* #2104: the live row must carry the persisted flag too — a reconnect
     replays it (the retry sends an explicit boolean, never the tri-state
     None), so dropping it here would silently downgrade the profile. */
  it("keeps the read-only flag across a reconnect", async () => {
    const roProfile = {
      id: "ro1",
      driver: "sqlite" as const,
      name: "ro",
      path: "/tmp/ro.db",
      host: null,
      port: null,
      username: null,
      database_name: null,
      folder_id: null,
      sort_order: 0,
      created_at: "0",
      updated_at: "0",
      ssh_enabled: false,
      read_only: true,
    };
    vi.mocked(profilesConnectSqlite).mockResolvedValue(roProfile);
    const store = useConnectionsStore();
    await store.connectSqlite("/tmp/ro.db", { name: "ro", readOnly: true });
    expect(profilesConnectSqlite).toHaveBeenLastCalledWith(
      expect.objectContaining({ readOnly: true }),
    );
    const conn = store.byId.get("ro1") as
      | Extract<LiveConnection, { driver: "sqlite" }>
      | undefined;
    expect(conn?.readOnly).toBe(true);

    await store.disconnect("ro1");
    await store.ensureConnected("ro1");

    expect(profilesConnectSqlite).toHaveBeenLastCalledWith(
      expect.objectContaining({ readOnly: true }),
    );
  });

  it("keeps ssh_enabled across folder-style upserts", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
      ssh: sshForm,
    });
    await store.moveToFolder("pg1", "folder-9");
    expect(profilesUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ id: "pg1", ssh_enabled: true }),
    );
  });

  it("reopens the bastion tunnel from the persisted profile after a restart (#2150)", async () => {
    // Restart simulation: the in-memory SSH-form cache is empty; hydrate
    // loads the ssh_enabled profile and ensureConnected must reconstruct
    // the bastion form from profile columns + keyring secret.
    vi.mocked(profilesList).mockResolvedValueOnce([
      {
        ...pgProfile,
        // Distinct id: sessionSshForms is module-level and a previous test
        // cached a form under "pg1" — the restart must be a cache MISS.
        id: "pg9",
        ssh_enabled: true,
        read_only: false,
        bastion_host: "bastion",
        bastion_port: 22,
        bastion_username: "su",
        bastion_auth: "password",
        bastion_key_path: null,
      },
    ]);
    vi.mocked(profilesBastionForm).mockResolvedValueOnce(sshForm);

    const store = useConnectionsStore();
    await store.hydrate();
    await store.ensureConnected("pg9");

    expect(profilesBastionForm).toHaveBeenCalledWith("pg9");
    expect(sshTunnelOpen).toHaveBeenCalledTimes(1);
    expect(toOpenRequest).toHaveBeenCalledWith(sshForm, "db.example.com", 5432);
    // The connect persists the reconstructed form back through the payload.
    expect(profilesConnectPostgres).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "db.example.com",
        tunnelHost: "127.0.0.1",
        sshEnabled: true,
        sshBastion: {
          host: "bastion",
          port: 22,
          username: "su",
          authType: "password",
          keyPath: null,
          secret: "sp",
          jumpHosts: [],
        },
      }),
    );
  });
});

describe("connections store — re-auth on select (#2133)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    vi.mocked(profilesConnectPostgres).mockResolvedValue({ ...pgProfile });
    vi.mocked(sshTunnelOpen).mockResolvedValue({
      id: "t1",
      localHost: "127.0.0.1",
      localPort: 54321,
      remoteHost: "db.example.com",
      remotePort: 5432,
      dead: false,
    });
    vi.mocked(sshTunnelClose).mockResolvedValue(true);
  });

  async function deadPgConnection() {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    });
    await store.disconnect("pg1");
    return store;
  }

  const authFailure = new Error("postgres: password authentication failed");

  it("select opens the re-auth target on an auth-class failure", async () => {
    const store = await deadPgConnection();
    vi.mocked(profilesConnectPostgres).mockRejectedValueOnce(authFailure);
    await store.select("pg1");
    expect(store.reauthTarget?.conn.id).toBe("pg1");
    expect(store.reauthTarget?.credential).toBe("db");
  });

  it("submitting a fresh password retries and clears the target", async () => {
    const store = await deadPgConnection();
    vi.mocked(profilesConnectPostgres).mockRejectedValueOnce(authFailure);
    await store.select("pg1");
    expect(store.reauthTarget?.conn.id).toBe("pg1");

    await store.submitReauthPassword("pg1", "new-pw");
    expect(store.reauthTarget).toBeNull();
    // The retry went through the connect command with the new password.
    const calls = vi.mocked(profilesConnectPostgres).mock.calls;
    expect(calls[calls.length - 1]?.[0]).toMatchObject({ password: "new-pw" });
  });

  it("non-auth failures keep the status-bar path (no dialog)", async () => {
    const store = await deadPgConnection();
    vi.mocked(profilesConnectPostgres).mockRejectedValueOnce(
      new Error("postgres: connection refused"),
    );
    await store.select("pg1");
    expect(store.reauthTarget).toBeNull();
  });

  it("ssh-credential failure retries the bastion secret, not the DB password", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
      ssh: sshForm,
    });
    await store.disconnect("pg1");
    vi.mocked(sshTunnelOpen)
      .mockRejectedValueOnce(new Error("SSH password auth failed: rejected"))
      .mockResolvedValue({
        id: "t2",
        localHost: "127.0.0.1",
        localPort: 54321,
        remoteHost: "db.example.com",
        remotePort: 5432,
        dead: false,
      });

    await store.select("pg1");
    expect(store.reauthTarget?.credential).toBe("ssh");

    await store.submitReauthPassword("pg1", "new-ssh", "ssh");
    expect(store.reauthTarget).toBeNull();
    // The retry re-opened the tunnel with the corrected secret — the DB
    // password slot kept the original.
    const calls = vi.mocked(toOpenRequest).mock.calls;
    const form = calls[calls.length - 1]?.[0] as
      | { password?: string }
      | undefined;
    expect(form?.password).toBe("new-ssh");
    const dbCalls = vi.mocked(profilesConnectPostgres).mock.calls;
    expect(dbCalls[dbCalls.length - 1]?.[0]).toMatchObject({ password: "p" });
  });

  it("a rejected ssh retry rolls the form secret back", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
      ssh: sshForm,
    });
    await store.disconnect("pg1");
    vi.mocked(sshTunnelOpen)
      .mockRejectedValueOnce(new Error("SSH password auth failed: first"))
      .mockRejectedValueOnce(new Error("SSH password auth failed: again"))
      .mockResolvedValue({
        id: "t3",
        localHost: "127.0.0.1",
        localPort: 54321,
        remoteHost: "db.example.com",
        remotePort: 5432,
        dead: false,
      });

    await store.select("pg1");
    expect(store.reauthTarget?.credential).toBe("ssh");
    await store.submitReauthPassword("pg1", "new-ssh", "ssh");
    // Rejected again — the dialog re-opens and the secret rolls back.
    expect(store.reauthTarget?.credential).toBe("ssh");

    await store.select("pg1");
    const calls = vi.mocked(toOpenRequest).mock.calls;
    const form = calls[calls.length - 1]?.[0] as
      | { password?: string }
      | undefined;
    expect(form?.password).toBe("sp");
  });

  it("a failed bastion-form fetch keeps the dialog open with the error", async () => {
    const store = useConnectionsStore();
    // Hydrate from the profile row: ssh_enabled is persisted (#2150) but
    // no ssh form is in the session cache, so the ssh branch must
    // reconstruct the form from the keyring — and a rejection there must
    // not throw into the void (#2133 review). A fresh id keeps the
    // module-scoped sessionSshForms cache of earlier tests out of it.
    vi.mocked(profilesList).mockResolvedValueOnce([
      { ...pgProfile, id: "pg-formfetch" },
    ]);
    await store.hydrate();
    vi.mocked(profilesBastionForm).mockRejectedValueOnce(
      new Error("keyring read (bastion): boom"),
    );
    await store.submitReauthPassword("pg-formfetch", "secret", "ssh");
    expect(store.reauthTarget?.credential).toBe("ssh");
    expect(useShellStatusStore().statusMessage).toContain("boom");
  });

  it("removing the connection clears a stale dialog target", async () => {
    const store = await deadPgConnection();
    vi.mocked(profilesConnectPostgres).mockRejectedValueOnce(authFailure);
    await store.select("pg1");
    expect(store.reauthTarget?.conn.id).toBe("pg1");

    await store.removeConnection("pg1");
    expect(store.reauthTarget).toBeNull();
  });
});
/* #2109 review (security round): the select-ordering gates — a newer
 * select() supersedes the older run's tail (boolean verdict), and a
 * deletion issued mid-connect wins: the row is not resurrected and the
 * session closes instead of orphaning. */
describe("connections store — select ordering gates (#2109 review)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    vi.mocked(profilesConnectPostgres).mockResolvedValue({ ...pgProfile });
    vi.mocked(sshTunnelOpen).mockResolvedValue({
      id: "t1",
      localHost: "127.0.0.1",
      localPort: 54321,
      remoteHost: "db.example.com",
      remotePort: 5432,
      dead: false,
    });
    vi.mocked(sshTunnelClose).mockResolvedValue(true);
  });

  async function deadPgConnection() {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    });
    await store.disconnect("pg1");
    return store;
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  type PgProfile = ConnectionProfile;

  const authFailure = new Error("postgres: password authentication failed");

  it("a superseded select() resolves false — the newest click wins", async () => {
    const store = await deadPgConnection();
    const first = deferred<PgProfile>();
    vi.mocked(profilesConnectPostgres)
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ ...pgProfile });
    const run1 = store.select("pg1");
    const run2 = store.select("pg1");
    first.resolve({ ...pgProfile });
    expect(await run2).toBe(true);
    expect(await run1).toBe(false);
  });

  it("a delete during the connect wins — the row stays gone and the session closes", async () => {
    const store = await deadPgConnection();
    const first = deferred<PgProfile>();
    vi.mocked(profilesConnectPostgres).mockReturnValueOnce(first.promise);
    const run = store.select("pg1");
    await store.removeConnection("pg1");
    first.resolve({ ...pgProfile });
    expect(await run).toBe(false);
    expect(store.byId.has("pg1")).toBe(false);
    expect(
      store.items.some((c: LiveConnection) => c.id === "pg1"),
    ).toBe(false);
    // The session the late connect created closes instead of orphaning.
    expect(dbDisconnect).toHaveBeenCalledWith("pg1");
  });

  it("a superseded auth failure still records the re-auth target", async () => {
    const store = await deadPgConnection();
    const first = deferred<PgProfile>();
    vi.mocked(profilesConnectPostgres)
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ ...pgProfile });
    const run1 = store.select("pg1");
    const run2 = store.select("pg1");
    first.reject(authFailure);
    expect(await run2).toBe(true);
    expect(await run1).toBe(false);
    expect(store.reauthTarget?.conn.id).toBe("pg1");
  });

  it("a deleted connection does not target the re-auth dialog", async () => {
    const store = await deadPgConnection();
    const first = deferred<PgProfile>();
    vi.mocked(profilesConnectPostgres).mockReturnValueOnce(first.promise);
    const run = store.select("pg1");
    await store.removeConnection("pg1");
    first.reject(authFailure);
    expect(await run).toBe(false);
    expect(store.reauthTarget).toBeNull();
  });

  it("a superseded run's connect tail does not re-select the older connection", async () => {
    // #2109 review round 3: ensureConnected awaits the bastion-form
    // reconstruction BEFORE the connect helper starts — the initiating
    // generation must be threaded through, not re-captured from the
    // live selectGen. Without it, run1's tail passes its own supersede
    // gate (capturing run2's generation) and re-selects pg1 after the
    // user's last click was pg2.
    const store = useConnectionsStore();
    vi.mocked(profilesConnectPostgres)
      .mockResolvedValueOnce({ ...pgProfile })
      .mockResolvedValueOnce({ ...pgProfile, id: "pg2", name: "second" });
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    });
    await store.connectPostgres({
      name: "second",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    });
    await store.disconnect("pg1");
    await store.disconnect("pg2");

    const nav = useShellNavStore();
    let resolveForm!: (value: unknown) => void;
    const formGate = new Promise((resolve) => {
      resolveForm = resolve;
    });
    // pg1's ssh_enabled trips the bastion-form await in ensureConnected.
    vi.mocked(profilesBastionForm).mockReturnValueOnce(
      formGate as ReturnType<typeof profilesBastionForm>,
    );
    vi.mocked(profilesConnectPostgres).mockResolvedValue({ ...pgProfile });

    const run1 = store.select("pg1"); // parks on the form gate
    const run2 = store.select("pg2"); // supersedes
    resolveForm(null);
    expect(await run2).toBe(true);
    expect(await run1).toBe(false);
    expect(nav.selectedConnectionId).toBe("pg2");
  });

  it("a superseded run's tail un-marks the row its dbDisconnect emptied", async () => {
    // #2109 review round 4: the registry keys by id, so the loser's
    // dbDisconnect closes the id's CURRENT session — the row must read
    // disconnected afterwards, or ensureConnected would short-circuit on
    // a dead session and the documented reconnect-on-click never fires.
    const store = await deadPgConnection();
    const first = deferred<PgProfile>();
    vi.mocked(profilesConnectPostgres)
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ ...pgProfile });
    const run1 = store.select("pg1");
    const run2 = store.select("pg1");
    await run2; // the winner's tail completes first
    first.resolve({ ...pgProfile });
    expect(await run1).toBe(false);
    expect(store.byId.get("pg1")?.connected).toBe(false);
    // Round 5 finding 3: the un-mark resyncs the surface — the status
    // bar stops claiming a live session (mirror of disconnect()'s finally).
    expect(useShellStatusStore().statusMessage).toContain("Disconnected");
  });

  it("a superseded connect failure does not repaint the winner's status bar (#2684)", async () => {
    // Slow-fail A + fast-success B: the catch tail gates by generation —
    // status.setError skips the superseded run, the error card still
    // pushes (the failure is real).
    const store = useConnectionsStore();
    vi.mocked(profilesConnectPostgres)
      .mockResolvedValueOnce({ ...pgProfile })
      .mockResolvedValueOnce({ ...pgProfile, id: "pg2", name: "second" });
    const pgOpts = {
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    };
    await store.connectPostgres(pgOpts);
    await store.connectPostgres({ ...pgOpts, name: "second" });
    await store.disconnect("pg1");
    await store.disconnect("pg2");

    const first = deferred<PgProfile>();
    vi.mocked(profilesConnectPostgres)
      .mockReturnValueOnce(first.promise) // pg1: slow, will fail
      .mockResolvedValueOnce({ ...pgProfile, id: "pg2", name: "second" });
    const run1 = store.select("pg1"); // gen 1 — parks on the deferred
    const run2 = store.select("pg2"); // gen 2 — wins
    expect(await run2).toBe(true);
    first.reject(new Error("stale failure"));
    expect(await run1).toBe(false);

    const status = useShellStatusStore();
    expect(status.statusMessage).toContain("Connected · second");
    expect(status.statusMessage).not.toContain("stale failure");
    expect(store.errorStack.some((e) => e.message === "stale failure")).toBe(
      true,
    );
  });

  it("a dialog connect that loses the workspace race still goes live", async () => {
    // Round 5 finding 1: generation-less runs keep their row, but the
    // NAVIGATION stays with the newer select() — no workspace steal.
    const store = useConnectionsStore();
    const nav = useShellNavStore();
    vi.mocked(profilesConnectPostgres)
      .mockResolvedValueOnce({ ...pgProfile })
      .mockResolvedValueOnce({ ...pgProfile, id: "pg2", name: "second" });
    await store.connectPostgres({
      name: "prod", host: "db.example.com", port: 5432,
      database: "app", user: "u", password: "p",
    });
    await store.connectPostgres({
      name: "second", host: "db.example.com", port: 5432,
      database: "app", user: "u", password: "p",
    });
    await store.disconnect("pg1");
    await store.disconnect("pg2");

    const first = deferred<PgProfile>();
    vi.mocked(profilesConnectPostgres)
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue({ ...pgProfile, id: "pg2", name: "second" });
    const dialog = store.connectPostgres({
      name: "prod", host: "db.example.com", port: 5432,
      database: "app", user: "u", password: "p",
    });
    await store.select("pg2");
    first.resolve({ ...pgProfile });
    await dialog;
    expect(store.byId.get("pg1")?.connected).toBe(true); // row goes live
    expect(nav.selectedConnectionId).toBe("pg2"); // workspace not stolen
  });

  it("the un-mark closes the winner's tunnel instead of orphaning it", async () => {
    // Round 5 finding 2: on a same-id double connect the row can carry
    // the WINNER's tunnel; nulling it without closing would orphan it.
    const store = useConnectionsStore();
    vi.mocked(profilesConnectPostgres).mockResolvedValue({ ...pgProfile });
    const tunnel = (id: string) => ({
      id,
      localHost: "127.0.0.1",
      localPort: 54321,
      remoteHost: "db.example.com",
      remotePort: 5432,
      dead: false,
    });
    vi.mocked(sshTunnelOpen)
      .mockResolvedValueOnce(tunnel("tFixture"))
      .mockResolvedValueOnce(tunnel("tLoser"))
      .mockResolvedValueOnce(tunnel("tWinner"))
      .mockResolvedValue(tunnel("tFallback"));
    await store.connectPostgres({
      name: "prod", host: "db.example.com", port: 5432,
      database: "app", user: "u", password: "p", ssh: sshForm,
    });
    await store.disconnect("pg1");

    const first = deferred<PgProfile>();
    vi.mocked(profilesConnectPostgres).mockReturnValueOnce(first.promise);
    const run1 = store.select("pg1");
    const run2 = store.select("pg1");
    await run2;
    first.resolve({ ...pgProfile });
    expect(await run1).toBe(false);
    expect(store.byId.get("pg1")?.connected).toBe(false);
    expect(sshTunnelClose).toHaveBeenCalledWith("tWinner");
  });

  it("a remove() during the bastion-form await still trips the delete gate", async () => {
    // #2109 review round 4: ensureConnected awaits the bastion-form
    // reconstruction BEFORE the connect helper starts — the delete epoch
    // must be captured before that await (initiatingEpoch), or a
    // remove() during it resurfaces the deleted row via the tail's
    // upsert.
    const store = await deadPgConnection();
    let resolveForm!: (value: unknown) => void;
    const formGate = new Promise((resolve) => {
      resolveForm = resolve;
    });
    vi.mocked(profilesBastionForm).mockReturnValueOnce(
      formGate as ReturnType<typeof profilesBastionForm>,
    );
    vi.mocked(profilesConnectPostgres).mockResolvedValue({ ...pgProfile });
    const run = store.select("pg1"); // parks on the form gate
    await store.removeConnection("pg1");
    resolveForm(null);
    expect(await run).toBe(false);
    expect(store.byId.has("pg1")).toBe(false);
  });
});

describe("connections store — edit-save write path (#2103)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    vi.mocked(profilesConnectPostgres).mockResolvedValue({ ...pgProfile });
    vi.mocked(sshTunnelOpen).mockResolvedValue({
      id: "t1",
      localHost: "127.0.0.1",
      localPort: 54321,
      remoteHost: "db.example.com",
      remotePort: 5432,
      dead: false,
    });
    vi.mocked(sshTunnelClose).mockResolvedValue(true);
    vi.mocked(dbDisconnect).mockResolvedValue(undefined);
  });

  it("a blank password keeps the saved secret — the command reads the keyring", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "",
      id: "pg1",
    });
    expect(profilesConnectPostgres).toHaveBeenCalledWith(
      expect.objectContaining({ password: null, clearPassword: false, id: "pg1" }),
    );
  });

  /* #2412: the edit form's clear toggle — a blank password PLUS the
     flag deletes the keyring secret instead of keeping it. */
  it("a blank password with the clear flag deletes the saved secret", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "",
      clearPassword: true,
      id: "pg1",
    });
    expect(profilesConnectPostgres).toHaveBeenCalledWith(
      expect.objectContaining({ password: null, clearPassword: true, id: "pg1" }),
    );
  });

  /* #2412 review: the clear's session-cache delete runs BEFORE the
     await — the command deletes the keyring slot before its own connect
     can fail, so a failed clear-save must not leave the stale secret
     cached for the next reconnect to resurrect. */
  it("a failed clear-save does not resurrect the cached secret", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    });
    vi.mocked(profilesConnectPostgres).mockRejectedValueOnce(
      new Error("auth failed"),
    );
    await expect(
      store.connectPostgres({
        name: "prod",
        host: "db.example.com",
        port: 5432,
        database: "app",
        user: "u",
        password: "",
        clearPassword: true,
        id: "pg1",
      }),
    ).rejects.toThrow("auth failed");
    // Reconnect: the stale secret is gone from the session cache.
    vi.mocked(profilesConnectPostgres).mockResolvedValue({ ...pgProfile });
    await store.ensureConnected("pg1");
    expect(profilesConnectPostgres).toHaveBeenLastCalledWith(
      expect.objectContaining({ password: null }),
    );
  });

  it("edit-save closes the live session and its tunnel before rewriting", async () => {
    const store = useConnectionsStore();
    // The row is live through a bastion — the pre-edit config owns it.
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
      ssh: sshForm,
    });
    expect(store.byId.get("pg1")?.connected).toBe(true);
    vi.clearAllMocks();
    vi.mocked(profilesConnectPostgres).mockResolvedValue({ ...pgProfile });
    vi.mocked(sshTunnelOpen).mockResolvedValue({
      id: "t2",
      localHost: "127.0.0.1",
      localPort: 54322,
      remoteHost: "db.example.com",
      remotePort: 5432,
      dead: false,
    });
    vi.mocked(sshTunnelClose).mockResolvedValue(true);
    vi.mocked(dbDisconnect).mockResolvedValue(undefined);

    await store.connectPostgres({
      name: "prod",
      host: "db2.example.com",
      port: 6543,
      database: "app",
      user: "u",
      password: "new",
      id: "pg1",
    });

    expect(dbDisconnect).toHaveBeenCalledWith("pg1");
    expect(sshTunnelClose).toHaveBeenCalledWith("t1");
    // One write path: the same profiles_connect command updates the
    // existing profile with the fresh secret.
    expect(profilesConnectPostgres).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: "pg1",
        host: "db2.example.com",
        port: 6543,
        password: "new",
      }),
    );
    expect(store.byId.get("pg1")?.connected).toBe(true);
  });

  it("a failed edit-save leaves the row unmarked — reconnect can reopen it", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    });
    vi.mocked(profilesConnectPostgres).mockRejectedValueOnce(
      new Error("postgres: password authentication failed"),
    );
    await expect(
      store.connectPostgres({
        name: "prod",
        host: "db.example.com",
        port: 5432,
        database: "app",
        user: "u",
        password: "typo",
        id: "pg1",
      }),
    ).rejects.toThrow();
    expect(dbDisconnect).toHaveBeenCalledWith("pg1");
    expect(store.byId.get("pg1")?.connected).toBe(false);
  });

  it("an edit that turns the bastion off persists sshEnabled false (#2103)", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
      ssh: sshForm,
    });
    expect(store.byId.get("pg1")?.sshEnabled).toBe(true);

    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
      ssh: { ...sshForm, enabled: false },
      id: "pg1",
    });

    // The explicit disabled form wins over the row's stale flag — the
    // re-connect must not reopen a tunnel the user just removed.
    expect(profilesConnectPostgres).toHaveBeenLastCalledWith(
      expect.objectContaining({ sshEnabled: false }),
    );
    expect(store.byId.get("pg1")?.sshEnabled).toBe(false);
  });
});

/* #2101 follow-up (item 24): the from-URL raw URI rides the profile —
   the connect commands write it, a reconnect without it keeps the
   persisted one, and the folder-move round trip carries it. */
describe("connections store — URI round-trip (#2101 follow-up)", () => {
  const URI = "postgres://u:p@db.example.com:5432/app?application_name=querya";

  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    vi.mocked(profilesConnectPostgres).mockResolvedValue({
      ...pgProfile,
      connection_string: URI,
    });
  });

  it("forwards the from-URL URI to the connect command", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
      connectionString: URI,
    });
    expect(profilesConnectPostgres).toHaveBeenCalledWith(
      expect.objectContaining({ connectionString: URI }),
    );
  });

  it("a reconnect without the URI keeps the persisted one (null)", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    });
    expect(profilesConnectPostgres).toHaveBeenCalledWith(
      expect.objectContaining({ connectionString: null }),
    );
  });

  it("keeps the raw URI across folder-style upserts", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
      connectionString: URI,
    });
    await store.moveToFolder("pg1", "folder-1");
    expect(profilesUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ id: "pg1", connection_string: URI }),
    );
  });

  /* #2779 MIN-4 — moveToFolder is WRITE-FIRST like setEnvironment: a
     rejected upsert leaves the row in its OLD folder (no row/DB drift
     until the restart), and the failure names itself on the status bar. */
  it("a failed move keeps the row in its old folder (#2779 MIN-4)", async () => {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    });
    await store.moveToFolder("pg1", "folder-1");
    expect(store.byId.get("pg1")?.folderId).toBe("folder-1");
    vi.mocked(profilesUpsert).mockRejectedValueOnce(new Error("lock busy"));
    await store.moveToFolder("pg1", "folder-2");
    expect(store.byId.get("pg1")?.folderId).toBe("folder-1");
    expect(useShellStatusStore().statusMessage).toContain("lock busy");
  });

  it("round-trips the URI through fromProfile/toProfile", () => {
    const conn = fromProfile({ ...pgProfile, connection_string: URI });
    expect(conn?.connectionString).toBe(URI);
    expect(toProfile(conn!).connection_string).toBe(URI);
  });
});

/* #2105: the environment tag — the badge/tint culture reads it, the
   Connection menu's pick persists it, and the round trip carries it like
   the URI does (a folder move must not drop the tag). */
describe("connections store — environment tag (#2105)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    vi.mocked(profilesConnectPostgres).mockResolvedValue({ ...pgProfile });
  });

  it("round-trips the tag through fromProfile/toProfile", () => {
    const conn = fromProfile({ ...pgProfile, environment: "production" });
    expect(conn?.environment).toBe("production");
    expect(toProfile(conn!).environment).toBe("production");
  });

  it("an unknown or absent tag reads as untagged (the Flutter null parity)", () => {
    expect(fromProfile({ ...pgProfile, environment: "sandbox" })?.environment).toBeNull();
    expect(fromProfile(pgProfile)?.environment).toBeNull();
    expect(toProfile(fromProfile(pgProfile)!).environment).toBeNull();
  });

  it("the connect tail carries the persisted tag onto the row", async () => {
    vi.mocked(profilesConnectPostgres).mockResolvedValue({
      ...pgProfile,
      environment: "production",
    });
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    });
    expect(store.byId.get("pg1")?.environment).toBe("production");
  });

  it("setEnvironment tags the row and persists it (the menu's write path)", async () => {
    vi.mocked(profilesConnectPostgres).mockResolvedValue({
      ...pgProfile,
      environment: "staging",
    });
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    });

    await store.setEnvironment("pg1", "development");
    expect(store.byId.get("pg1")?.environment).toBe("development");
    expect(profilesUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ id: "pg1", environment: "development" }),
    );

    // "None" untags — the persisted profile rides the null.
    await store.setEnvironment("pg1", null);
    expect(store.byId.get("pg1")?.environment).toBeNull();
    expect(profilesUpsert).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "pg1", environment: null }),
    );
  });

  /* #2105 security review: WRITE-FIRST — a failed write never touches
     the row, so the DB-acknowledged tag stands and the failure names
     itself on the status bar. */
  it("a failed write keeps the persisted tag and names itself", async () => {
    vi.mocked(profilesConnectPostgres).mockResolvedValue({
      ...pgProfile,
      environment: "staging",
    });
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    });
    vi.mocked(profilesUpsert).mockRejectedValueOnce(new Error("lock busy"));
    await store.setEnvironment("pg1", "production");
    expect(store.byId.get("pg1")?.environment).toBe("staging");
    expect(useShellStatusStore().statusMessage).toContain("lock busy");
  });

  /* #2105 review round 2: overlapping picks — the failed write's stale
     snapshot must not clobber the later acknowledged one (the pre-await
     rollback race the review flagged). */
  it("concurrent picks resolve to the last acknowledged write", async () => {
    vi.mocked(profilesConnectPostgres).mockResolvedValue({
      ...pgProfile,
      environment: "staging",
    });
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    });
    vi.mocked(profilesUpsert).mockRejectedValueOnce(new Error("boom"));
    // Both writes overlap: the first rejects, the second lands.
    const failing = store.setEnvironment("pg1", "production");
    const ok = store.setEnvironment("pg1", "development");
    await Promise.all([failing, ok]);
    expect(store.byId.get("pg1")?.environment).toBe("development");
    expect(profilesUpsert).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "pg1", environment: "development" }),
    );
  });

  /* #2105 review round 2: the mock-row guard lives in the store —
     disconnect shares the real-row semantics on every surface (marks
     disconnected, never removes). */
  it("disconnect keeps a mock row instead of removing it", async () => {
    const store = useConnectionsStore();
    const demo = {
      id: "demo1",
      driver: "sqlite" as const,
      name: "Demo (offline)",
      path: "/demo.db",
      mock: true,
      connected: true,
    };
    store.items.push(demo);
    store.byId.set(demo.id, demo);
    await store.disconnect("demo1");
    expect(store.byId.has("demo1")).toBe(true);
    expect(store.byId.get("demo1")?.connected).toBe(false);
  });

  it("a folder-style upsert keeps the tag (toProfile carries it)", async () => {
    vi.mocked(profilesConnectPostgres).mockResolvedValue({
      ...pgProfile,
      environment: "production",
    });
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    });
    await store.moveToFolder("pg1", "folder-1");
    expect(profilesUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ id: "pg1", environment: "production" }),
    );
  });
});

describe("connections store — session-layer TLS re-carried (#2415)", () => {
  const redisProfile: ConnectionProfile = {
    id: "r1",
    driver: "redis",
    name: "cache",
    host: "cache.example.com",
    port: 6379,
    database_name: "0",
    ssl_mode: "require",
    sort_order: 0,
    created_at: "0",
    updated_at: "0",
    read_only: false,
  };
  const mongoProfile: ConnectionProfile = {
    ...redisProfile,
    id: "m1",
    driver: "mongo",
    name: "docs",
    port: 27017,
    database_name: "app",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    vi.mocked(profilesConnectRedis).mockResolvedValue({ ...redisProfile });
    vi.mocked(profilesConnectMongo).mockResolvedValue({ ...mongoProfile });
    vi.mocked(dbDisconnect).mockResolvedValue(undefined);
  });

  it("reconnect re-carries the row's ssl mode into the redis session", async () => {
    const store = useConnectionsStore();
    await store.connectRedis({
      name: "cache",
      host: "cache.example.com",
      port: 6379,
      database: "0",
      sslMode: "require",
    });
    await store.disconnect("r1");
    await store.ensureConnected("r1");
    // The TLS intent survives disconnect → reconnect: the row's canonical
    // mode rides the reconnect payload, not just the persisted profile.
    expect(profilesConnectRedis).toHaveBeenLastCalledWith(
      expect.objectContaining({ sslMode: "require" }),
    );
  });

  it("reconnect re-carries the row's ssl mode into the mongo session", async () => {
    const store = useConnectionsStore();
    await store.connectMongo({
      name: "docs",
      host: "docs.example.com",
      port: 27017,
      database: "app",
      sslMode: "require",
    });
    await store.disconnect("m1");
    await store.ensureConnected("m1");
    expect(profilesConnectMongo).toHaveBeenLastCalledWith(
      expect.objectContaining({ sslMode: "require" }),
    );
  });
});

describe("connections store — extension-driver materialization (#2448)", () => {
  const driverProfile: ConnectionProfile = {
    id: "ch1",
    driver: "clickhouse",
    name: "analytics",
    host: "click.example.com",
    port: 8443,
    username: "analytics",
    database_name: "default",
    extension_id: "queryahub.clickhouse-driver",
    driver_options: '{"safeMode":true}',
    folder_id: null,
    sort_order: 0,
    created_at: "0",
    updated_at: "0",
    read_only: false,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    // The connect tail reads the upsert's return (saved.id/…).
    vi.mocked(profilesUpsert).mockImplementation(async (p) => ({ ...p }));
  });

  it("fromProfile materializes a saved driver connection", () => {
    const conn = fromProfile(driverProfile);
    expect(conn).toMatchObject({
      id: "ch1",
      driver: "clickhouse",
      extensionId: "queryahub.clickhouse-driver",
      name: "analytics",
      host: "click.example.com",
      port: 8443,
      database: "default",
      user: "analytics",
      driverOptions: '{"safeMode":true}',
      connected: false,
    });
  });

  it("round-trips a driver profile through toProfile", () => {
    const conn = fromProfile(driverProfile);
    const back = toProfile(conn!);
    expect(back).toMatchObject({
      id: "ch1",
      driver: "clickhouse",
      extension_id: "queryahub.clickhouse-driver",
      host: "click.example.com",
      port: 8443,
      username: "analytics",
      database_name: "default",
      // The options bag rides the round trip like connection_string
      // (#2101) — a folder move must not drop safeMode.
      driver_options: '{"safeMode":true}',
      ssh_enabled: false,
    });
    // …and re-materializes into the same variant.
    expect(fromProfile(back)).toMatchObject({
      driver: "clickhouse",
      extensionId: "queryahub.clickhouse-driver",
      driverOptions: '{"safeMode":true}',
    });
  });

  it("hydrate materializes the driver row into the sidebar", async () => {
    vi.mocked(profilesList).mockResolvedValue([driverProfile]);
    const store = useConnectionsStore();
    await store.hydrate();
    expect(store.items.map((c) => c.id)).toEqual(["ch1"]);
    expect(store.byId.get("ch1")).toMatchObject({
      driver: "clickhouse",
      extensionId: "queryahub.clickhouse-driver",
      host: "click.example.com",
    });
  });

  it("ensureConnected reconnects a driver row through ext_driver_start", async () => {
    vi.mocked(profilesList).mockResolvedValue([driverProfile]);
    const store = useConnectionsStore();
    await store.hydrate();
    await store.ensureConnected("ch1");
    expect(extDriverStart).toHaveBeenCalledWith("ch1");
    expect(store.byId.get("ch1")?.connected).toBe(true);
    // A driver row has no ConnectionRegistry session — db_disconnect
    // would miss NotFound on it.
    expect(dbDisconnect).not.toHaveBeenCalled();
  });

  it("disconnect tears a driver row down through ext_driver_stop", async () => {
    vi.mocked(profilesList).mockResolvedValue([driverProfile]);
    const store = useConnectionsStore();
    await store.hydrate();
    await store.ensureConnected("ch1");
    await store.disconnect("ch1");
    expect(extDriverStop).toHaveBeenCalledWith("ch1");
    expect(dbDisconnect).not.toHaveBeenCalled();
    expect(store.byId.get("ch1")?.connected).toBe(false);
  });

  it("connectExtensionDriver materializes the row for the sidebar", async () => {
    const store = useConnectionsStore();
    await store.connectExtensionDriver({
      driverId: "clickhouse",
      extensionId: "queryahub.clickhouse-driver",
      name: "analytics",
      host: "click.example.com",
      port: 8443,
      database: "default",
      user: "analytics",
      password: "secret",
      safeMode: true,
    });
    const conn = store.items.find((c) => c.driver === "clickhouse");
    expect(conn).toMatchObject({
      extensionId: "queryahub.clickhouse-driver",
      host: "click.example.com",
      port: 8443,
      database: "default",
      user: "analytics",
      driverOptions: '{"safeMode":true}',
      connected: true,
    });
    expect(extDriverStart).toHaveBeenCalled();
  });
});

/* ─── #2448 review-round: the gate/secret edges the security pass flagged ─── */
describe("connections store — extension-driver review edges (#2448)", () => {
  const driverProfile: ConnectionProfile = {
    id: "ch1",
    driver: "clickhouse",
    name: "analytics",
    host: "click.example.com",
    port: 8443,
    username: "analytics",
    database_name: "default",
    extension_id: "queryahub.clickhouse-driver",
    driver_options: '{"safeMode":true}',
    folder_id: null,
    sort_order: 0,
    created_at: "0",
    updated_at: "0",
    read_only: false,
  };

  const connectOpts = {
    driverId: "clickhouse",
    extensionId: "queryahub.clickhouse-driver",
    name: "analytics",
    host: "click.example.com",
    port: 8443,
    database: "default",
    user: "analytics",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    vi.mocked(profilesUpsert).mockImplementation(async (p) => ({ ...p }));
  });

  it("a reconnect pushes the cached secret to the keyring before ext_driver_start", async () => {
    const store = useConnectionsStore();
    await store.connectExtensionDriver({ ...connectOpts, password: "secret" });
    const id = store.items[0].id;
    await store.disconnect(id);
    await store.ensureConnected(id);
    // The re-auth dialog's secret lands in the session cache; the driver
    // session reads the KEYRING — the reconnect must push the cached one
    // there first, or a db-reauth dead-ends against the old secret.
    expect(profilesSetPassword).toHaveBeenLastCalledWith(id, "secret");
    expect(extDriverStart).toHaveBeenCalledTimes(2);
  });

  it("a failed EDIT keeps the saved profile", async () => {
    vi.mocked(profilesList).mockResolvedValue([driverProfile]);
    const store = useConnectionsStore();
    await store.hydrate();
    vi.mocked(extDriverStart).mockRejectedValueOnce(new Error("start boom"));
    await expect(
      store.connectExtensionDriver({ ...connectOpts, id: "ch1" }),
    ).rejects.toThrow("start boom");
    // The row was saved before the dialog — a transient start failure
    // must not delete it (the create path's fail-open cleanup is #2395's).
    expect(profilesDelete).not.toHaveBeenCalled();
  });

  it("a deletion during the start closes the orphaned session and skips the upsert", async () => {
    vi.mocked(profilesList).mockResolvedValue([driverProfile]);
    const store = useConnectionsStore();
    await store.hydrate();
    vi.mocked(extDriverStart).mockImplementationOnce(async (id) => {
      await store.removeConnection(id);
      return {
        connectionId: id,
        sessionId: "s1",
        wireId: 1,
        extensionId: "queryahub.clickhouse-driver",
        driverId: "clickhouse",
      };
    });
    await store.connectExtensionDriver({ ...connectOpts, id: "ch1" });
    // The tail's delete gate: ext_driver_stop (not db_disconnect — a
    // driver row has no registry session) and no resurrected row.
    expect(extDriverStop).toHaveBeenCalledWith("ch1");
    expect(dbDisconnect).not.toHaveBeenCalled();
    expect(store.items.some((c) => c.id === "ch1")).toBe(false);
  });

  it("a removal during the reconnect start detaches the row without claiming a session", async () => {
    vi.mocked(profilesList).mockResolvedValue([driverProfile]);
    const store = useConnectionsStore();
    await store.hydrate();
    vi.mocked(extDriverStart).mockImplementationOnce(async (id) => {
      await store.removeConnection(id);
      return {
        connectionId: id,
        sessionId: "s1",
        wireId: 1,
        extensionId: "queryahub.clickhouse-driver",
        driverId: "clickhouse",
      };
    });
    await store.ensureConnected("ch1");
    expect(extDriverStop).toHaveBeenCalledWith("ch1");
    expect(store.byId.has("ch1")).toBe(false);
  });

  it("a failed EDIT re-materializes the row under the new config", async () => {
    vi.mocked(profilesList).mockResolvedValue([driverProfile]);
    const store = useConnectionsStore();
    await store.hydrate();
    vi.mocked(extDriverStart).mockRejectedValueOnce(new Error("start boom"));
    await expect(
      store.connectExtensionDriver({
        ...connectOpts,
        host: "new.example.com",
        id: "ch1",
      }),
    ).rejects.toThrow("start boom");
    // The persisted profile carries the new config — the store row must
    // agree (disconnected), or it would show a host the next reconnect
    // does not dial.
    expect(store.byId.get("ch1")).toMatchObject({
      host: "new.example.com",
      connected: false,
    });
  });

  it("a deletion before the upsert leaves no orphaned profile", async () => {
    vi.mocked(profilesList).mockResolvedValue([driverProfile]);
    const store = useConnectionsStore();
    await store.hydrate();
    vi.mocked(profilesUpsert).mockImplementationOnce(async (p) => {
      // The remove lands between the entry capture and the profile
      // write — the gate's "closed" verdict compensates the profile.
      await store.removeConnection("ch1");
      return { ...p };
    });
    await store.connectExtensionDriver({ ...connectOpts, id: "ch1" });
    expect(store.items.some((c) => c.id === "ch1")).toBe(false);
    const deletes = vi
      .mocked(profilesDelete)
      .mock.calls.filter(([id]) => id === "ch1");
    // removeConnection's delete + the gate's compensation.
    expect(deletes.length).toBe(2);
  });

  /* #2779 MIN-5 — the EDIT path round-trips the persisted fields the
     dialog does not own: profiles_upsert is a full-row replacement, so a
     from-scratch literal used to re-stamp created_at, reset sort_order
     and erase connection_string on every driver edit. */
  it("an EDIT preserves created_at / sort_order / connection_string (#2779 MIN-5)", async () => {
    vi.mocked(profilesList).mockResolvedValue([
      {
        ...driverProfile,
        sort_order: 7,
        created_at: "111",
        connection_string: "clickhouse://persisted",
      },
    ]);
    const store = useConnectionsStore();
    await store.hydrate();
    await store.connectExtensionDriver({ ...connectOpts, id: "ch1" });
    expect(profilesUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "ch1",
        sort_order: 7,
        created_at: "111",
        connection_string: "clickhouse://persisted",
      }),
    );
    // The CREATE path still stamps fresh values.
    await store.connectExtensionDriver({ ...connectOpts });
    const created = vi.mocked(profilesUpsert).mock.calls.at(-1)![0];
    expect(created.created_at).not.toBe("111");
    expect(created.sort_order).toBe(0);
    expect(created.connection_string).toBeNull();
  });

  /* #2779 review — the dialog's safeMode OVERLAYS the persisted bag:
     keys the dialog does not own survive, and the persisted read_only
     rides the round trip instead of being reset. */
  it("an EDIT merges safeMode over the persisted options bag (#2779 review)", async () => {
    vi.mocked(profilesList).mockResolvedValue([
      {
        ...driverProfile,
        driver_options: '{"safeMode":true,"keepMe":1}',
        read_only: true,
      },
    ]);
    const store = useConnectionsStore();
    await store.hydrate();
    await store.connectExtensionDriver({
      ...connectOpts,
      id: "ch1",
      safeMode: false,
    });
    expect(profilesUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "ch1",
        driver_options: '{"safeMode":false,"keepMe":1}',
        read_only: true,
      }),
    );
  });

  it("a deletion during the failed EDIT leaves no orphaned profile", async () => {
    vi.mocked(profilesList).mockResolvedValue([driverProfile]);
    const store = useConnectionsStore();
    await store.hydrate();
    vi.mocked(extDriverStart).mockRejectedValueOnce(new Error("start boom"));
    vi.mocked(profilesUpsert).mockImplementationOnce(async (p) => {
      // The remove lands between the entry capture and the profile
      // write — the failed run must compensate the resurrected profile.
      await store.removeConnection("ch1");
      return { ...p };
    });
    await expect(
      store.connectExtensionDriver({ ...connectOpts, id: "ch1" }),
    ).rejects.toThrow("start boom");
    expect(store.items.some((c) => c.id === "ch1")).toBe(false);
    const deletes = vi
      .mocked(profilesDelete)
      .mock.calls.filter(([id]) => id === "ch1");
    // removeConnection's delete + the failed-run compensation.
    expect(deletes.length).toBe(2);
  });

  /* #2663 C10 — upsert's rename migration pinned: the failed-EDIT path
     re-materializes the row under the NEW name before the start failure
     propagates, so the old-name card must follow the row (renameInStack)
     instead of orphaning under the name nothing carries anymore. */
  it("a rename migrates the failure card instead of orphaning it (#2663 C10)", async () => {
    vi.mocked(profilesList).mockResolvedValue([driverProfile]);
    const store = useConnectionsStore();
    await store.hydrate();
    vi.mocked(extDriverStart).mockRejectedValueOnce(new Error("start boom"));
    await expect(
      store.connectExtensionDriver({ ...connectOpts, id: "ch1" }),
    ).rejects.toThrow("start boom");
    expect(store.errorStack).toHaveLength(1);
    expect(store.errorStack[0].name).toBe("analytics");

    // The same id comes back renamed — the failed EDIT's upsert migrates
    // the card, and the second failure adds its own card under the new name.
    vi.mocked(extDriverStart).mockRejectedValueOnce(new Error("start again"));
    await expect(
      store.connectExtensionDriver({
        ...connectOpts,
        name: "renamed",
        id: "ch1",
      }),
    ).rejects.toThrow("start again");
    expect(store.errorStack.map((e) => e.name)).toEqual([
      "renamed",
      "renamed",
    ]);
    expect(store.errorStack[0].message).toContain("start boom");
  });
});

describe("connections store — recents persistence (#2108)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    vi.mocked(profilesList).mockResolvedValue([pgProfile]);
    vi.mocked(recentConnectionIds).mockResolvedValue([]);
    vi.mocked(recordRecentConnection).mockResolvedValue(undefined);
    vi.mocked(profilesConnectPostgres).mockResolvedValue({ ...pgProfile });
    vi.mocked(sshTunnelOpen).mockResolvedValue({
      id: "t1",
      localHost: "127.0.0.1",
      localPort: 54321,
      remoteHost: "db.example.com",
      remotePort: 5432,
      dead: false,
    });
    vi.mocked(sshTunnelClose).mockResolvedValue(true);
  });

  it("select() records the persisted recents", async () => {
    const store = useConnectionsStore();
    await store.hydrate();
    await store.select("pg1");
    expect(recordRecentConnection).toHaveBeenCalledWith("pg1");
  });

  it("hydrate seeds lastUsedAt newest-first from the persisted list", async () => {
    vi.mocked(recentConnectionIds).mockResolvedValue(["c1", "c2", "c3"]);
    const store = useConnectionsStore();
    await store.hydrate();
    const at = (id: string) => store.lastUsedAt.get(id) ?? 0;
    expect(at("c1")).toBeGreaterThanOrEqual(at("c2"));
    expect(at("c2")).toBeGreaterThanOrEqual(at("c3"));
    // The registration bump of a saved connection stays an in-memory-only
    // floor: hydrate itself records nothing.
    expect(recordRecentConnection).not.toHaveBeenCalled();
  });
});

/* #2460: the result state belongs to ONE connection — the switch resets
   the queryResult store (generation bump), so neither a stale grid nor
   the old connection's in-flight stream paints under the new one. */
describe("connections store — query result on connection switch (#2460)", () => {
  const secondProfile = { ...pgProfile, id: "pg2", name: "second" };

  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    vi.mocked(profilesConnectPostgres).mockResolvedValue({ ...pgProfile });
    vi.mocked(sshTunnelOpen).mockResolvedValue({
      id: "t1",
      localHost: "127.0.0.1",
      localPort: 54321,
      remoteHost: "db.example.com",
      remotePort: 5432,
      dead: false,
    });
    vi.mocked(sshTunnelClose).mockResolvedValue(true);
  });

  /** Connect A and B, then land back on A — the pre-switch baseline. */
  async function connectedPair() {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    });
    vi.mocked(profilesConnectPostgres).mockResolvedValue({ ...secondProfile });
    await store.connectPostgres({
      name: "second",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    });
    await store.select("pg1");
    return store;
  }

  it("connect A → run → select B: B shows no grid and no stale status", async () => {
    const store = await connectedPair();
    const query = useQueryResultStore();
    const status = useShellStatusStore();
    const nav = useShellNavStore();

    vi.mocked(dbExecuteQuery).mockImplementation(
      async (_id, _sql, onEvent) => {
        onEvent({ type: "columns", names: ["id", "name"] });
        onEvent({ type: "rows", rows: [[1, "a"]], offset: 0 });
        onEvent({
          type: "done",
          row_count: 1,
          truncated: false,
          elapsed_ms: 4,
        });
      },
    );
    await query.run("SELECT id, name FROM t");
    expect(query.columns).toEqual(["id", "name"]);
    expect(query.rowCount).toBe(1);
    expect(status.statusMessage).toContain("1 rows");

    await store.select("pg2");
    expect(nav.selectedConnectionId).toBe("pg2");
    // No grid: A's columns/rows are gone — SqlWorkspace's hasGrid flips
    // false and its everHadGrid latch re-latches off (#2247).
    expect(query.columns).toEqual([]);
    expect(query.rows).toEqual([]);
    expect(query.rowCount).toBe(0);
    expect(query.running).toBe(false);
    // No stale status: the run's "1 rows" summary does not survive.
    expect(status.statusMessage).toContain("Connected · second");
    expect(status.statusMessage).not.toContain("rows");
  });

  it("a mid-stream switch drops the old connection's rows and status", async () => {
    const store = await connectedPair();
    const query = useQueryResultStore();
    const status = useShellStatusStore();

    let emit!: (ev: QueryEvent) => void;
    let settle!: () => void;
    vi.mocked(dbExecuteQuery).mockImplementation((_id, _sql, onEvent) => {
      emit = onEvent;
      return new Promise<void>((resolve) => {
        settle = resolve;
      });
    });
    const runPromise = query.run("SELECT id FROM big");
    // A's grid is forming while the stream is still in flight.
    emit({ type: "columns", names: ["id"] });
    emit({ type: "rows", rows: [[1]], offset: 0 });
    expect(query.columns).toEqual(["id"]);

    // The user switches to B mid-stream — the select's tail resets the
    // store and bumps the generation.
    await store.select("pg2");

    // A's stream keeps delivering: guardFeed(genA) must drop every event.
    emit({ type: "rows", rows: [[2]], offset: 1 });
    emit({ type: "done", row_count: 2, truncated: false, elapsed_ms: 9 });
    settle();
    await runPromise;

    expect(query.columns).toEqual([]);
    expect(query.rows).toEqual([]);
    expect(query.running).toBe(false);
    // The stale run's finally must not write "2 rows…" over "Connected · B".
    expect(status.statusMessage).toContain("Connected · second");
    expect(status.statusMessage).not.toContain("rows");
  });

  /* #2460 review round (security): every selectedConnectionId write routes
     through one gated mutator — the guard's retention side and the two
     sibling mutators (reset-to-empty, selectObject hand-off) get the same
     invalidation as the switch tail. */

  it("a re-select of the SAME connection keeps its result", async () => {
    const store = await connectedPair();
    const query = useQueryResultStore();

    vi.mocked(dbExecuteQuery).mockImplementation(async (_id, _sql, onEvent) => {
      onEvent({ type: "columns", names: ["id"] });
      onEvent({ type: "rows", rows: [[1]], offset: 0 });
      onEvent({ type: "done", row_count: 1, truncated: false, elapsed_ms: 2 });
    });
    await query.run("SELECT id FROM t");
    expect(query.columns).toEqual(["id"]);

    await store.select("pg1"); // same id — not a switch
    expect(query.columns).toEqual(["id"]);
    expect(query.rowCount).toBe(1);
  });

  it("removing the last connection resets its result (reset-to-empty)", async () => {
    const store = useConnectionsStore();
    const query = useQueryResultStore();
    const nav = useShellNavStore();

    vi.mocked(dbExecuteQuery).mockImplementation(async (_id, _sql, onEvent) => {
      onEvent({ type: "columns", names: ["id"] });
      onEvent({ type: "rows", rows: [[1]], offset: 0 });
      onEvent({ type: "done", row_count: 1, truncated: false, elapsed_ms: 2 });
    });
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    }); // its tail selects pg1
    await query.run("SELECT id FROM t");
    expect(query.columns).toEqual(["id"]);

    await store.removeConnection("pg1"); // no next — nav.reset()
    expect(nav.selectedConnectionId).toBeNull();
    expect(query.columns).toEqual([]);
    expect(query.rowCount).toBe(0);
  });

  it("an object hand-off to another connection resets the old result", async () => {
    await connectedPair();
    const query = useQueryResultStore();
    const nav = useShellNavStore();

    vi.mocked(dbExecuteQuery).mockImplementation(async (_id, _sql, onEvent) => {
      onEvent({ type: "columns", names: ["id"] });
      onEvent({ type: "rows", rows: [[1]], offset: 0 });
      onEvent({ type: "done", row_count: 1, truncated: false, elapsed_ms: 2 });
    });
    await query.run("SELECT id FROM t");
    expect(query.columns).toEqual(["id"]);

    nav.selectObject({ connectionId: "pg2", name: "t", kind: "table" });
    expect(query.columns).toEqual([]);
    expect(query.rowCount).toBe(0);
    expect(nav.selectedConnectionId).toBe("pg2");
  });
});

describe("connections store — removeConnection successor status (#2465)", () => {
  const secondProfile = { ...pgProfile, id: "pg2", name: "second" };

  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    vi.mocked(profilesConnectPostgres).mockResolvedValue({ ...pgProfile });
    vi.mocked(sshTunnelOpen).mockResolvedValue({
      id: "t1",
      localHost: "127.0.0.1",
      localPort: 54321,
      remoteHost: "db.example.com",
      remotePort: 5432,
      dead: false,
    });
    vi.mocked(sshTunnelClose).mockResolvedValue(true);
  });

  async function pairThenSelectFirst() {
    const store = useConnectionsStore();
    await store.connectPostgres({
      name: "prod",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    });
    vi.mocked(profilesConnectPostgres).mockResolvedValue({ ...secondProfile });
    await store.connectPostgres({
      name: "second",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "u",
      password: "p",
    });
    await store.select("pg1");
    return store;
  }

  it("paints SELECTED · for a disconnected successor, never Connected ·", async () => {
    const store = await pairThenSelectFirst();
    await store.disconnect("pg2"); // the successor goes dark

    await store.removeConnection("pg1");
    const status = useShellStatusStore();
    expect(status.statusMessage).toContain("Selected · second");
    expect(status.statusMessage).not.toContain("Connected");
  });

  it("still paints Connected · when the successor is live", async () => {
    const store = await pairThenSelectFirst();
    await store.disconnect("pg2");
    await store.ensureConnected("pg2"); // the successor is back

    await store.removeConnection("pg1");
    expect(useShellStatusStore().statusMessage).toContain("Connected · second");
  });

  it("paints No connection when nothing survives the removal", async () => {
    const store = await pairThenSelectFirst();
    await store.disconnect("pg2");
    await store.removeConnection("pg2");

    await store.removeConnection("pg1");
    expect(useShellStatusStore().statusMessage).toContain("No connection");
  });
});

/* #2655: the deduped connection-error stack — one entry per
   (connection, error); a repeat attempt pushes nothing; a successful
   connect dismisses the connection's entries. */
describe("connections store — error stack (#2655)", () => {
  const refused = new Error("Could not connect to localhost: Connection refused");
  const pgOpts = {
    name: "prod",
    host: "db.example.com",
    port: 5432,
    database: "app",
    user: "u",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
  });

  it("a repeat failed connect keeps one entry per (connection, error)", async () => {
    const store = useConnectionsStore();
    vi.mocked(profilesConnectPostgres).mockRejectedValue(refused);
    await expect(
      store.connectPostgres({ ...pgOpts, id: "pg1" }),
    ).rejects.toThrow();
    // The retry (same connection, same error) pushes nothing new.
    await expect(
      store.connectPostgres({ ...pgOpts, id: "pg1" }),
    ).rejects.toThrow();
    expect(store.errorStack).toHaveLength(1);
    expect(store.errorStack[0].message).toBe(refused.message);
  });

  it("a different error on the same connection is its own entry", async () => {
    const store = useConnectionsStore();
    vi.mocked(profilesConnectPostgres)
      .mockRejectedValueOnce(refused)
      .mockRejectedValueOnce(new Error("auth failed"));
    await expect(
      store.connectPostgres({ ...pgOpts, id: "pg1" }),
    ).rejects.toThrow();
    await expect(
      store.connectPostgres({ ...pgOpts, id: "pg1" }),
    ).rejects.toThrow();
    expect(store.errorStack).toHaveLength(2);
  });

  it("a successful connect dismisses the connection's entries", async () => {
    const store = useConnectionsStore();
    vi.mocked(profilesConnectPostgres).mockRejectedValueOnce(refused);
    await expect(
      store.connectPostgres({ ...pgOpts, id: "pg1" }),
    ).rejects.toThrow();
    expect(store.errorStack).toHaveLength(1);

    vi.mocked(profilesConnectPostgres).mockResolvedValue({ ...pgProfile });
    await store.connectPostgres({ ...pgOpts, id: "pg1" });
    expect(store.errorStack).toHaveLength(0);
  });

  /* #2779 MAJ-1 — the repro: a slow/black-hole PG, Connect, delete the
     connection while it still says "Connecting…", then the reject lands.
     remove() filtered the stack BEFORE the catch arrived, and the gone id
     never matches entryBelongsTo again — the ungated push used to leave a
     zombie card until the restart. */
  it("a connect failure after a mid-flight remove() leaves no zombie card", async () => {
    const store = useConnectionsStore();
    vi.mocked(profilesConnectPostgres).mockResolvedValue({ ...pgProfile });
    await store.connectPostgres({ ...pgOpts, id: "pg1" });
    await store.disconnect("pg1");

    let rejectRun!: (e: Error) => void;
    const parked = new Promise<never>((_r, rej) => (rejectRun = rej));
    vi.mocked(profilesConnectPostgres).mockReturnValueOnce(
      parked as unknown as ReturnType<typeof profilesConnectPostgres>,
    );
    const run = store.connectPostgres({ ...pgOpts, id: "pg1" });
    // The delete lands while the connect is still in flight.
    await store.removeConnection("pg1");
    rejectRun(refused);
    await expect(run).rejects.toThrow();
    expect(store.errorStack).toHaveLength(0);
  });

  /* The control: the same failure WITHOUT the mid-flight remove keeps its
     card — the gate only silences deleted rows. */
  it("a connect failure on a surviving row still pushes the card", async () => {
    const store = useConnectionsStore();
    vi.mocked(profilesConnectPostgres).mockResolvedValue({ ...pgProfile });
    await store.connectPostgres({ ...pgOpts, id: "pg1" });
    await store.disconnect("pg1");
    vi.mocked(profilesConnectPostgres).mockRejectedValueOnce(refused);
    await expect(
      store.connectPostgres({ ...pgOpts, id: "pg1" }),
    ).rejects.toThrow();
    expect(store.errorStack).toHaveLength(1);
  });

  /* #2663 C10 — remove()'s teardown pinned: the deleted row's card leaves
     the stack in the SAME call (the entryBelongsTo filter in remove()),
     not only via the mid-flight push gate above. */
  it("remove() tears the deleted connection's card off the stack", async () => {
    const store = useConnectionsStore();
    vi.mocked(profilesConnectPostgres).mockRejectedValue(refused);
    await expect(
      store.connectPostgres({ ...pgOpts, id: "pg1" }),
    ).rejects.toThrow();
    expect(store.errorStack).toHaveLength(1);
    await store.removeConnection("pg1");
    expect(store.errorStack).toHaveLength(0);
  });
});
