import { invoke } from "@tauri-apps/api/core";

export type SshAuthType = "password" | "privateKey" | "agent";

/** Non-secret + session secrets for the New Connection SSH section. */
export type SshTunnelForm = {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  authType: SshAuthType;
  password: string;
  privateKeyPath: string;
  passphrase: string;
  /** ProxyJump chain dialled BEFORE the bastion (#2102) — each hop
   * carries its own password or key path (per-hop keys/passwords). */
  jumpHosts: SshJumpHostForm[];
};

/** One jump-host row of the form (#2102): a key path switches the row to
 * key auth (the passphrase becomes the secret), otherwise the password
 * is the secret — the same one-secret convention as the bastion form. */
export type SshJumpHostForm = {
  host: string;
  port: number;
  username: string;
  password: string;
  privateKeyPath: string;
  passphrase: string;
};

export type SshTunnelOpenRequest = {
  bastionHost: string;
  bastionPort: number;
  username: string;
  password?: string | null;
  privateKeyPem?: string | null;
  privateKeyPath?: string | null;
  privateKeyPassphrase?: string | null;
  /** Authenticate the bastion via the local ssh-agent (#2102). */
  agent?: boolean;
  /** Wire shape of the Rust `SshJumpHost` (serde camelCase). */
  jumpHosts?: SshJumpHostWire[];
  remoteHost: string;
  remotePort: number;
};

export type SshJumpHostWire = {
  host: string;
  port: number;
  username: string;
  password?: string | null;
  privateKeyPath?: string | null;
  privateKeyPassphrase?: string | null;
};

/** Wire format of the persisted bastion form (#2150) — mirrors the Rust
 * `SshBastionForm`: non-secret half + the single keyring secret. */
export type SshBastionPayload = {
  host: string;
  port: number;
  username: string;
  /* #2709 — the Rust field is a String, but its doc pins the frontend
   * vocabulary; typed, fromBastionPayload's narrowing is the only
   * legacy-garbage guard it needs to stay. */
  authType: SshAuthType;
  keyPath?: string | null;
  secret?: string | null;
  /** Persisted jump chain (#2102) — mirrors the Rust `SshJumpPayload`;
   * the whole list (secrets included) rides the `.bastion.jumps` keyring
   * slot, so the payload carries it directly. */
  jumpHosts?: SshJumpPayload[] | null;
};

/** Persisted jump hop (#2102): the same secret-slot convention as the
 * bastion — `keyPath` present means key auth and `secret` is the
 * passphrase, otherwise `secret` is the password. */
export type SshJumpPayload = {
  host: string;
  port: number;
  username: string;
  keyPath?: string | null;
  secret?: string | null;
};

/** Form → persisted payload: the secret slot carries the password (password
 * auth) or the passphrase (key auth) — the form allows exactly one. */
export function toBastionPayload(ssh: SshTunnelForm): SshBastionPayload {
  return {
    host: ssh.host.trim(),
    port: Number(ssh.port) || 22,
    username: ssh.username.trim(),
    authType: ssh.authType,
    keyPath:
      ssh.authType === "privateKey" ? ssh.privateKeyPath.trim() || null : null,
    secret:
      ssh.authType === "password" ? ssh.password || null : ssh.passphrase || null,
    jumpHosts: ssh.jumpHosts.map(toJumpPayload),
  };
}

function toJumpPayload(hop: SshJumpHostForm): SshJumpPayload {
  const keyed = hop.privateKeyPath.trim().length > 0;
  return {
    host: hop.host.trim(),
    port: Number(hop.port) || 22,
    username: hop.username.trim(),
    keyPath: keyed ? hop.privateKeyPath.trim() : null,
    secret: keyed ? hop.passphrase || null : hop.password || null,
  };
}

/** Persisted payload → live form: what `ensureConnected` reopens with
 * after a restart (#2150). */
export function fromBastionPayload(p: SshBastionPayload): SshTunnelForm {
  /* #2709 — typed SshAuthType: the legacy-fallback branches below are
   * dead per the type but stay as the runtime guard for hand-edited
   * keyring rows. */
  const authType: SshAuthType =
    p.authType === "privateKey" || p.authType === "agent"
      ? p.authType
      : "password";
  return {
    enabled: true,
    host: p.host,
    port: p.port,
    username: p.username,
    authType,
    password: authType === "password" ? (p.secret ?? "") : "",
    privateKeyPath: p.keyPath ?? "",
    passphrase: authType === "privateKey" ? (p.secret ?? "") : "",
    jumpHosts: (p.jumpHosts ?? []).map((hop) => {
      const keyed = (hop.keyPath ?? "").trim().length > 0;
      return {
        host: hop.host,
        port: hop.port,
        username: hop.username,
        password: keyed ? "" : (hop.secret ?? ""),
        privateKeyPath: hop.keyPath ?? "",
        passphrase: keyed ? (hop.secret ?? "") : "",
      };
    }),
  };
}

export type SshTunnelInfo = {
  id: string;
  localHost: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  /** #2034: the session died. #2678: the watcher prunes the row on death,
   * so a flagged-dead row surfaces at most once — a missing id is the
   * death too (tunnelDeathOf handles both). */
  dead: boolean;
  /** #2034: the first relay/accept/session error the tunnel saw. An error
   * does NOT imply death — a per-connection relay failure leaves the
   * tunnel alive; key liveness off `dead` (Rust `SshTunnelInfo` parity). */
  error?: string | null;
};

/** Typed SSH boundary failures from the Rust `SshTunnelError` (#2126). */
export type SshTunnelError =
  | { kind: "poisoned" }
  | { kind: "invalid_config"; message: string }
  | { kind: "auth_failed"; message: string }
  | { kind: "connect"; message: string }
  | { kind: "channel_io"; message: string };

export function emptySshTunnelForm(): SshTunnelForm {
  return {
    enabled: false,
    host: "",
    port: 22,
    username: "",
    authType: "password",
    password: "",
    privateKeyPath: "",
    passphrase: "",
    jumpHosts: [],
  };
}

/** A fresh (empty) jump-host row (#2102). */
export function emptySshJumpHost(): SshJumpHostForm {
  return {
    host: "",
    port: 22,
    username: "",
    password: "",
    privateKeyPath: "",
    passphrase: "",
  };
}

/** A jump row is valid with host + user + (password OR key path) — the
 * passphrase only matters for key auth (#2102). */
export function sshJumpHostIsValid(hop: SshJumpHostForm): boolean {
  const port = Number(hop.port);
  const keyed = hop.privateKeyPath.trim().length > 0;
  return (
    hop.host.trim().length > 0 &&
    hop.username.trim().length > 0 &&
    Number.isFinite(port) &&
    port > 0 &&
    port <= 65535 &&
    (keyed || hop.password.length > 0)
  );
}

export function sshFormIsValid(form: SshTunnelForm): boolean {
  if (!form.enabled) return true;
  const port = Number(form.port);
  return (
    form.host.trim().length > 0 &&
    form.username.trim().length > 0 &&
    Number.isFinite(port) &&
    port > 0 &&
    port <= 65535 &&
    (form.authType === "password"
      ? form.password.length > 0
      : form.authType === "privateKey"
        ? form.privateKeyPath.trim().length > 0
        : true) &&
    form.jumpHosts.every(sshJumpHostIsValid)
  );
}

export function toOpenRequest(
  form: SshTunnelForm,
  remoteHost: string,
  remotePort: number,
): SshTunnelOpenRequest {
  return {
    bastionHost: form.host.trim(),
    bastionPort: Number(form.port) || 22,
    username: form.username.trim(),
    password:
      form.authType === "password" ? form.password || null : null,
    privateKeyPath:
      form.authType === "privateKey"
        ? form.privateKeyPath.trim() || null
        : null,
    privateKeyPassphrase:
      form.authType === "privateKey"
        ? form.passphrase || null
        : null,
    agent: form.authType === "agent",
    jumpHosts: form.jumpHosts.map((hop) => {
      const keyed = hop.privateKeyPath.trim().length > 0;
      return {
        host: hop.host.trim(),
        port: Number(hop.port) || 22,
        username: hop.username.trim(),
        password: keyed ? null : hop.password || null,
        privateKeyPath: keyed ? hop.privateKeyPath.trim() : null,
        privateKeyPassphrase: keyed ? hop.passphrase || null : null,
      };
    }),
    remoteHost,
    remotePort,
  };
}

export async function sshTunnelOpen(
  request: SshTunnelOpenRequest,
): Promise<SshTunnelInfo> {
  return invoke<SshTunnelInfo>("ssh_tunnel_open", { request });
}

export async function sshTunnelClose(id: string): Promise<boolean> {
  return invoke<boolean>("ssh_tunnel_close", { id });
}

/** #2540: the registry's live view — `list` merges the liveness flags, so
 * a zombie row reports `dead` + its first error (Rust
 * `SshTunnelRegistry::list` parity). */
export async function sshTunnelList(): Promise<SshTunnelInfo[]> {
  return invoke<SshTunnelInfo[]>("ssh_tunnel_list");
}

/** Open then close — verifies bastion auth + forward path. */
export async function sshTunnelTest(
  form: SshTunnelForm,
  remoteHost: string,
  remotePort: number,
): Promise<SshTunnelInfo> {
  const info = await sshTunnelOpen(toOpenRequest(form, remoteHost, remotePort));
  await sshTunnelClose(info.id).catch(() => undefined);
  return info;
}
