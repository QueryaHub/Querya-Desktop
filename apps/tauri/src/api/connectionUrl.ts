/**
 * #2101: URI intake for connections — the Flutter
 * `connection_url_parser.dart` (validation + field extraction) and
 * `connection_default_name.dart` (#1257 naming) ports.
 *
 * With a URI the name comes from the URI's host and port, not from the
 * form's host field: `Redis: cache.example.com:6380`. The port is the
 * URI's, else the type's default; a `+srv` URI has none. A URI without a
 * host (a malformed one) gives `Redis (URI)`. Without a URI the name is
 * the caller's `fields` text.
 *
 * Parsing is string surgery in the same spirit as the Rust
 * `url_sanitize.rs`: the scheme stays whatever the user typed and the two
 * Flutter recovery passes (the mongo host list #1309 and the raw-password
 * percent-encoding #1315) are mirrored, so a half-pasted URL still
 * produces a name instead of failing here.
 */

export type ConnectionType =
  | "postgresql"
  | "mysql"
  | "sqlite"
  | "redis"
  | "mongodb";

/** The parsed row — the fields Tauri's connect payloads carry. */
export type ParsedConnection = {
  type: ConnectionType;
  /** The canonical name — the #1257 rules. */
  name: string;
  /** SQLite: the database file path (Flutter's `host` for sqlite). */
  host: string | null;
  port: number | null;
  databaseName: string | null;
  username: string | null;
  password: string | null;
  authSource: string | null;
  useSSL: boolean;
  /**
   * Canonical TLS mode for the pg/mysql payloads (#2020): `prefer` |
   * `require` | `verify-ca` | `verify-full` | `disable`; `null` when the
   * URI carried none — the driver default applies.
   */
  sslMode: string | null;
  /** The input as typed — the Flutter row's `connectionString`. */
  connectionString: string;
};

export type ParseResult = {
  row: ParsedConnection | null;
  error: string | null;
};

const TYPE_LABELS: Record<ConnectionType, string> = {
  postgresql: "PostgreSQL",
  mysql: "MySQL",
  sqlite: "SQLite",
  redis: "Redis",
  mongodb: "MongoDB",
};

/** The display label of a type — the Flutter `typeName` mapping. */
export function connectionTypeLabel(type: ConnectionType): string {
  return TYPE_LABELS[type];
}

const DEFAULT_PORTS: Record<ConnectionType, number | null> = {
  postgresql: 5432,
  mysql: 3306,
  sqlite: null,
  redis: 6379,
  mongodb: 27017,
};

/** `_supportedSchemes` — the schemes the parser accepts. */
const SUPPORTED_SCHEMES = new Set([
  "postgresql",
  "postgres",
  "mysql",
  "sqlite",
  "mongodb",
  "mongodb+srv",
  "redis",
  "rediss",
]);

/** `_validPostgresSslModes` + Tauri's canonical `prefer` (#2020). */
const PG_SSL_MODES = new Set([
  "prefer",
  "disable",
  "require",
  "verify-ca",
  "verify-full",
]);

function schemeToType(scheme: string): ConnectionType | null {
  if (scheme === "postgresql" || scheme === "postgres") return "postgresql";
  if (scheme === "mysql") return "mysql";
  if (scheme === "sqlite") return "sqlite";
  if (scheme === "mongodb" || scheme === "mongodb+srv") return "mongodb";
  if (scheme === "redis" || scheme === "rediss") return "redis";
  return null;
}

/* ── Strict URI parsing ─────────────────────────────────────────────── */

type StrictUri = {
  scheme: string;
  userInfo: string | null;
  host: string;
  port: number | null;
  /** The path up to `?`/`#`, leading slash included. */
  path: string;
  query: Map<string, string>;
};

const SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.\-]*):\/\//;

/** Decode a component, keeping the raw text when it is not valid UTF-8 %XX. */
function decodeOnce(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

/** True when the authority carries a `:` whose port is not all digits. */
function hasBadPort(authority: string): boolean {
  const i = authority.lastIndexOf(":");
  if (i === -1) return false;
  const port = authority.slice(i + 1);
  return port.length === 0 || !/^\d+$/.test(port);
}

/**
 * url_sanitize's colon-before-slash guard: the later `@` reads as a real
 * userinfo cut only when the userinfo's `:` sits before its first `/`
 * (`u:p/ss` yes, `path/x:y` no) — or the authority's port is non-numeric
 * (Dart's Uri failure signature, #1315).
 */
function isSwallowedUserinfo(userinfo: string): boolean {
  const colon = userinfo.indexOf(":");
  if (colon === -1) return false;
  const slash = userinfo.indexOf("/");
  return slash === -1 || colon < slash;
}

/**
 * Split the authority (and the tail) into userinfo / host:port / path.
 * The userinfo ends at the LAST `@` (an escaped password may contain
 * `@`, #1315); when the authority holds none, a raw password character
 * (`/`, `?`, `#`) pushed the real `@` past the cut — the later `@` wins
 * when the structure says it is a genuine userinfo (colon before slash)
 * or the authority's port is non-numeric (Dart's Uri failure signature).
 * The recovery mirrors `url_sanitize::userinfo_and_tail`, so the from-URL
 * row and the host-field intake name the SAME server.
 */
function splitAuthority(rest: string): {
  userInfo: string | null;
  hostPort: string;
  path: string;
} | null {
  const delimIdx = rest.search(/[/?#]/);
  const cut = delimIdx === -1 ? rest.length : delimIdx;
  const authority = rest.slice(0, cut);
  const tail = rest.slice(cut);
  const at = authority.lastIndexOf("@");
  if (at >= 0) {
    return {
      userInfo: authority.slice(0, at),
      hostPort: authority.slice(at + 1),
      path: tail,
    };
  }
  // No `@` in the authority: a later one exists only past the cut (the
  // authority holds every character up to it), so `later >= 0` is the
  // only gate needed.
  const later = rest.lastIndexOf("@");
  const recoverable =
    later >= 0 &&
    (hasBadPort(authority) || isSwallowedUserinfo(rest.slice(0, later)));
  if (recoverable) {
    // The userinfo spans the swallowed delimiter — everything before the
    // later `@` is `user[:password]` as written (#1315 keeps it raw here;
    // the decode happens in the row builder).
    const userInfo = rest.slice(0, later);
    const afterAt = rest.slice(later + 1);
    const tailDelim = afterAt.search(/[/?#]/);
    return {
      userInfo,
      hostPort: afterAt.slice(0, tailDelim === -1 ? afterAt.length : tailDelim),
      path: afterAt.slice(tailDelim === -1 ? afterAt.length : tailDelim),
    };
  }
  if (hasBadPort(authority)) {
    // The bad port with no later `@` — Dart's Uri.tryParse fails here too.
    return null;
  }
  return { userInfo: null, hostPort: authority, path: tail };
}

/** One authority seed → `(host, port)`; IPv6 keeps its brackets. */
function splitHostPort(seed: string): { host: string; port: number | null } {
  const close = seed.indexOf("]");
  if (close >= 0 && seed.startsWith("[")) {
    const host = seed.slice(0, close + 1);
    const rest = seed.slice(close + 1);
    let port: number | null = null;
    if (rest.startsWith(":")) {
      const digits = rest.slice(1);
      if (/^\d+$/.test(digits)) {
        const n = Number(digits);
        port = n <= 65535 ? n : null;
      }
    }
    return { host, port };
  }
  const colon = seed.lastIndexOf(":");
  if (colon >= 0) {
    const host = seed.slice(0, colon);
    const portText = seed.slice(colon + 1);
    if (host.length > 0 && /^\d+$/.test(portText)) {
      const n = Number(portText);
      return { host, port: n <= 65535 ? n : null };
    }
  }
  return { host: seed, port: null };
}

function parseQuery(query: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of query.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const key = eq === -1 ? part : part.slice(0, eq);
    const value = eq === -1 ? "" : part.slice(eq + 1);
    if (key) map.set(decodeOnce(key), decodeOnce(value));
  }
  return map;
}

/** Dart's `Uri.tryParse` equivalent — `null` when the string is not a URI. */
function parseStrict(input: string): StrictUri | null {
  const m = SCHEME_RE.exec(input);
  if (!m) return null;
  const scheme = m[1].toLowerCase();
  const rest = input.slice(m[0].length);
  const split = splitAuthority(rest);
  if (!split) return null;
  // A multi-host mongo list is valid MongoDB but not a URI (Dart fails
  // the same way) — the host-list recovery below owns that shape.
  if (split.hostPort.includes(",")) return null;
  const { host, port } = splitHostPort(split.hostPort);
  const qIdx = split.path.indexOf("?");
  const hashIdx = split.path.indexOf("#");
  let path = split.path;
  let query = "";
  if (qIdx >= 0) {
    path = split.path.slice(0, qIdx);
    query = split.path.slice(qIdx + 1);
  }
  if (hashIdx >= 0) path = path.slice(0, hashIdx);
  return {
    scheme,
    userInfo: split.userInfo,
    host,
    port,
    path,
    query: parseQuery(query),
  };
}

/* ── The two Flutter recovery passes ────────────────────────────────── */

/**
 * #1309: a MongoDB host list (`mongodb://h1:27017,h2:27017/db?rs=rs0`)
 * is valid MongoDB but not a URI — read the FIRST seed and keep the
 * path/query, exactly like `MongoUri.tryParse(...).copyWith(hosts:[first])`.
 */
function mongoFirstSeedRecovery(input: string): string | null {
  const m = /^mongodb(?:\+srv)?:\/\//i.exec(input);
  if (!m) return null;
  const rest = input.slice(m[0].length);
  const hash = rest.indexOf("#");
  const noHash = hash >= 0 ? rest.slice(0, hash) : rest;
  const delimIdx = noHash.search(/[/?]/);
  const cut = delimIdx === -1 ? noHash.length : delimIdx;
  let authority = noHash.slice(0, cut);
  const tail = noHash.slice(cut);
  const at = authority.lastIndexOf("@");
  if (at >= 0) authority = authority.slice(at + 1);
  const hosts = authority
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h.length > 0);
  if (!hosts.length) return null;
  return `${input.slice(0, m[0].length)}${hosts[0]}${tail}`;
}

/** #1315: percent-encode the user info of a raw URL (up to the last `@`). */
function encodeOnce(v: string): string {
  return encodeURIComponent(v).replace(/%25([0-9A-Fa-f]{2})/g, "%$1");
}

function percentEncodeUserInfo(input: string): string | null {
  const m = /^([A-Za-z][A-Za-z0-9+.\-]*:\/\/)([\s\S]*)$/.exec(input);
  if (!m) return null;
  const rest = m[2];
  const at = rest.lastIndexOf("@");
  if (at <= 0) return null;
  const userInfo = rest.slice(0, at);
  const colon = userInfo.indexOf(":");
  const user = colon < 0 ? userInfo : userInfo.slice(0, colon);
  const encodedUser = encodeOnce(user);
  const encoded =
    colon < 0
      ? encodedUser
      : `${encodedUser}:${encodeOnce(userInfo.slice(colon + 1))}`;
  return `${m[1]}${encoded}${rest.slice(at)}`;
}

/* ── Naming (#1257) ─────────────────────────────────────────────────── */

/**
 * The #1257 name rules over a parsed URI: `<Type>: <host>:<port>` with
 * the URI's port or the type default; `+srv` carries no port; a hostless
 * URI gives `<Type> (URI)`. An IPv6 host is bracketed so
 * `PostgreSQL: [::1]:5432` reads.
 */
function uriName(
  label: string,
  scheme: string,
  host: string | null,
  port: number | null,
  defaultPort: number | null,
): string {
  if (!host) return `${label} (URI)`;
  if (scheme.endsWith("+srv")) return `${label}: ${host}`;
  const resolved = port ?? defaultPort;
  const cleanHost =
    host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return resolved != null
    ? `${label}: ${cleanHost}:${resolved}`
    : `${label}: ${cleanHost}`;
}

/**
 * The name a connection gets when the user leaves the name field empty
 * — the Flutter `defaultConnectionName` port. With a URI the name comes
 * from the URI; without one, `fields` (the form's host/port/database
 * text) names it. The raw parse has NO recovery passes: a multi-host
 * list or a malformed URI gives `<Label> (URI)`.
 */
export function defaultConnectionName(opts: {
  label: string;
  defaultPort: number | null;
  uri: string;
  fields: string;
}): string {
  const text = opts.uri.trim();
  if (!text) return opts.fields;
  const parsed = parseStrict(text);
  if (!parsed || !parsed.host) return `${opts.label} (URI)`;
  return uriName(
    opts.label,
    parsed.scheme,
    parsed.host,
    parsed.port,
    opts.defaultPort,
  );
}

/* ── The parser ─────────────────────────────────────────────────────── */

function sqlitePath(url: string, strict: StrictUri | null): string {
  if (url.includes(":memory:")) return ":memory:";
  if (url.startsWith("sqlite:///") && strict) {
    let path = strict.path;
    // `sqlite:///C:/data/app.db` is the file `C:/data/app.db`: the slash
    // before a drive letter is the URI's, not the path's.
    if (/^\/[A-Za-z]:[/\\]/.test(path)) path = path.slice(1);
    return path;
  }
  if (url.startsWith("sqlite://")) return url.slice("sqlite://".length);
  if (url.startsWith("sqlite:")) return url.slice("sqlite:".length);
  return strict?.path ?? "";
}

/** `_resolveSslForScheme` — the useSSL/sslmode resolution. SQLite returns
 * before the caller gets here; the parameter excludes it. */
function resolveSsl(
  scheme: string,
  type: Exclude<ConnectionType, "sqlite">,
  uri: StrictUri | null,
): { useSSL: boolean; sslMode: string | null; error: string | null } {
  // `rediss` carries TLS by scheme; the canonical mode for the payload
  // is `require` (#2020 vocabulary).
  let useSSL = scheme === "rediss";
  let sslMode: string | null = scheme === "rediss" ? "require" : null;
  const query = uri?.query;
  if (type === "postgresql") {
    const raw = query?.get("sslmode") ?? query?.get("ssl");
    const mode = raw?.toLowerCase();
    if (mode) {
      if (!PG_SSL_MODES.has(mode)) {
        return {
          useSSL: false,
          sslMode: null,
          error:
            `Unsupported sslmode "${mode}" for PostgreSQL. ` +
            "Supported: prefer, disable, require, verify-ca, verify-full.",
        };
      }
      useSSL = mode !== "disable";
      sslMode = mode;
    }
  } else {
    // Non-PG: `true` and `require` both mean TLS on — mapping them to the
    // canonical `require` keeps `?ssl=true` alive through the intake
    // instead of evaporating into a useSSL bit the payloads cannot carry.
    const raw = query?.get("sslmode") ?? query?.get("ssl");
    if (raw) {
      const lower = raw.toLowerCase();
      if (lower === "true" || lower === "require") {
        useSSL = true;
        sslMode = "require";
      }
    }
  }
  return { useSSL, sslMode, error: null };
}

/**
 * Parse a database connection URL into a {@link ParsedConnection}, or an
 * error message — the Flutter `parseConnectionUrlInput` port. The name
 * follows the #1257 rules; `row` is `null` when `error` is set.
 */
export function parseConnectionUrlInput(input: string): ParseResult {
  const trimmed = input.trim();
  if (!trimmed) return { row: null, error: "URL/URI is required." };

  let url = trimmed;
  let uri = parseStrict(url);
  if (!uri) {
    const recovered = mongoFirstSeedRecovery(url);
    if (recovered) {
      uri = parseStrict(recovered);
      url = recovered;
    }
  }
  if (!uri) {
    const recovered = percentEncodeUserInfo(url);
    if (recovered) {
      uri = parseStrict(recovered);
      url = recovered;
    }
  }

  // `sqlite:foo.db` carries no `//` — the scheme regex owns it, Dart's
  // Uri parses the same string.
  const bareScheme = /^([A-Za-z][A-Za-z0-9+.\-]*):/.exec(trimmed)?.[1];
  const scheme = uri?.scheme ?? bareScheme?.toLowerCase() ?? "";
  if (!scheme) {
    return {
      row: null,
      error: trimmed.includes("@")
        ? "Invalid URL/URI format. If the password contains special " +
          "characters, percent-encode them (@ is %40, / is %2F, # is " +
          "%23, ? is %3F, : is %3A)."
        : "Invalid URL/URI format.",
    };
  }
  if (!SUPPORTED_SCHEMES.has(scheme)) {
    return {
      row: null,
      error:
        `Unsupported protocol "${scheme}". Supported: postgresql, mysql, ` +
        "sqlite, mongodb, redis.",
    };
  }

  const type = schemeToType(scheme);
  if (!type) return { row: null, error: "Failed to parse connection URL." };
  const defaultPort = DEFAULT_PORTS[type];
  const label = TYPE_LABELS[type];

  if (type === "sqlite") {
    const path = sqlitePath(trimmed, uri);
    return {
      row: {
        type,
        name:
          path === ":memory:"
            ? "SQLite (Memory)"
            : `SQLite (${path.split("/").pop() ?? path})`,
        host: path,
        port: null,
        databaseName: null,
        username: null,
        password: null,
        authSource: null,
        useSSL: false,
        sslMode: null,
        connectionString: trimmed,
      },
      error: null,
    };
  }

  const ssl = resolveSsl(scheme, type, uri);
  if (ssl.error) return { row: null, error: ssl.error };

  if (!uri) return { row: null, error: "Failed to parse connection URL." };

  let username: string | null = null;
  let password: string | null = null;
  if (uri.userInfo) {
    const parts = uri.userInfo.split(":");
    if (parts.length > 0 && parts[0]) username = decodeOnce(parts[0]);
    if (parts.length > 1) password = decodeOnce(parts.slice(1).join(":"));
  }

  // Dart's `Uri.host` gives IPv6 WITHOUT brackets and `_connectionName`
  // re-brackets for the name — the row's host stays bare so the drivers
  // dial what they expect.
  const bareHost = uri.host.replace(/^\[|\]$/g, "");
  const host = bareHost || null;
  const firstSegment = uri.path.split("/").find((s) => s.length > 0);
  const databaseName = firstSegment ? decodeOnce(firstSegment) : null;
  const authSource =
    uri.query.get("authSource") ?? uri.query.get("authsource") ?? null;

  return {
    row: {
      type,
      name: uriName(label, scheme, host, uri.port, defaultPort),
      host,
      port: uri.port,
      databaseName,
      username,
      password,
      authSource,
      useSSL: ssl.useSSL,
      sslMode: ssl.sslMode,
      connectionString: trimmed,
    },
    error: null,
  };
}