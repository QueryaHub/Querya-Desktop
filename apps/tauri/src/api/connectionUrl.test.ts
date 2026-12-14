//! #2101: the URI intake port — `parseConnectionUrlInput` keeps the
//! Flutter parser's behaviour (validation, field extraction, the #1309
//! host-list and #1315 raw-password recovery passes), and the names follow
//! the #1257 rules (`<Type>: host:port`, `+srv` without port, hostless →
//! `<Type> (URI)`).
import { describe, expect, it } from "vitest";
import {
  connectionTypeLabel,
  defaultConnectionName,
  parseConnectionUrlInput,
} from "./connectionUrl";

describe("parseConnectionUrlInput (#2101)", () => {
  it("names a URI connection after the URI's host and port", () => {
    const pg = parseConnectionUrlInput(
      "postgresql://u:p@pg.example.com:5433/app",
    );
    expect(pg.error).toBeNull();
    expect(pg.row).toMatchObject({
      type: "postgresql",
      name: "PostgreSQL: pg.example.com:5433",
      host: "pg.example.com",
      port: 5433,
      databaseName: "app",
      username: "u",
      password: "p",
    });

    const mysql = parseConnectionUrlInput(
      "mysql://u:p@my.example.com:3307/app",
    );
    expect(mysql.row?.name).toBe("MySQL: my.example.com:3307");

    const redis = parseConnectionUrlInput("redis://:p@cache.example.com:6380");
    expect(redis.row).toMatchObject({
      type: "redis",
      name: "Redis: cache.example.com:6380",
      password: "p",
      useSSL: false,
    });

    const mongo = parseConnectionUrlInput(
      "mongodb://u:p@mongo.example.com:27018/app",
    );
    expect(mongo.row?.name).toBe("MongoDB: mongo.example.com:27018");
  });

  it("names a +srv URI without a port", () => {
    const row = parseConnectionUrlInput("mongodb+srv://cluster0.example.com/app");
    expect(row.row).toMatchObject({
      type: "mongodb",
      name: "MongoDB: cluster0.example.com",
      host: "cluster0.example.com",
      port: null,
    });
  });

  it("falls back to the type's default port when the URI has none", () => {
    const row = parseConnectionUrlInput("postgres://db.example.com/app");
    expect(row.row).toMatchObject({
      name: "PostgreSQL: db.example.com:5432",
      port: null,
    });
  });

  it("names a hostless URI as <Type> (URI) and leaves it unconnectable", () => {
    const row = parseConnectionUrlInput("postgres:///app");
    expect(row.row).toMatchObject({ name: "PostgreSQL (URI)", host: null });
    // The dialog's Create gate: a null host means no dial target.
    expect((row.row?.host ?? "").trim().length).toBe(0);
  });

  it("recovers a multi-host mongo list to its first seed (#1309)", () => {
    const row = parseConnectionUrlInput(
      "mongodb://h1:27017,h2:27017/db?replicaSet=rs0",
    );
    expect(row.error).toBeNull();
    expect(row.row).toMatchObject({
      type: "mongodb",
      name: "MongoDB: h1:27017",
      host: "h1",
      port: 27017,
      databaseName: "db",
    });
    // The row keeps the whole typed string (#1309).
    expect(row.row?.connectionString).toBe(
      "mongodb://h1:27017,h2:27017/db?replicaSet=rs0",
    );
  });

  it("recovers a raw-password URL at the last @ (#1315)", () => {
    const row = parseConnectionUrlInput("postgres://u:p/ss@host.example.com/db");
    expect(row.error).toBeNull();
    expect(row.row).toMatchObject({
      name: "PostgreSQL: host.example.com:5432",
      host: "host.example.com",
      password: "p/ss",
    });
  });

  it("reads a numeric password with a raw slash structurally", () => {
    // The security-review differential: the authority `u:5` LOOKS like a
    // clean host:port, but the later `@` with its colon before the first
    // slash marks a swallowed userinfo — the url_sanitize guard shape.
    // Without it the row would dial `u` instead of the real host.
    const row = parseConnectionUrlInput(
      "postgres://u:5/ss@host.example.com/db",
    );
    expect(row.error).toBeNull();
    expect(row.row).toMatchObject({
      host: "host.example.com",
      username: "u",
      password: "5/ss",
      name: "PostgreSQL: host.example.com:5432",
    });
  });

  it("keeps the url_sanitize leak shape unrecovered (colon after slash)", () => {
    // `postgres://a/b:c@h` — the userinfo's `:` sits AFTER its first `/`,
    // so the authority reads as-is: host `a` (the documented leak — every
    // driver parser cuts the authority at the same `/`).
    const row = parseConnectionUrlInput("postgres://a/b:c@h");
    expect(row.row?.host).toBe("a");
  });

  it("maps the TLS intent to a canonical mode (rediss, ?ssl=true)", () => {
    expect(parseConnectionUrlInput("rediss://:p@h:6380").row).toMatchObject({
      useSSL: true,
      sslMode: "require",
    });
    expect(
      parseConnectionUrlInput("mysql://h:3306/app?ssl=true").row,
    ).toMatchObject({ useSSL: true, sslMode: "require" });
    // A plain redis URI carries no TLS intent.
    expect(parseConnectionUrlInput("redis://:p@h:6380").row).toMatchObject({
      useSSL: false,
      sslMode: null,
    });
  });

  it("brackets an IPv6 host in the name only", () => {
    const row = parseConnectionUrlInput("postgres://u@[::1]:5432/app");
    expect(row.row).toMatchObject({
      name: "PostgreSQL: [::1]:5432",
      host: "::1",
      port: 5432,
    });
  });

  it("validates the PostgreSQL sslmode and resolves useSSL", () => {
    const bad = parseConnectionUrlInput("postgres://h/app?sslmode=bogus");
    expect(bad.row).toBeNull();
    expect(bad.error).toContain('Unsupported sslmode "bogus"');

    const require = parseConnectionUrlInput("postgres://h/app?sslmode=require");
    expect(require.row).toMatchObject({ useSSL: true, sslMode: "require" });

    const disable = parseConnectionUrlInput(
      "postgres://h/app?sslmode=disable",
    );
    expect(disable.row).toMatchObject({ useSSL: false, sslMode: "disable" });

    const prefer = parseConnectionUrlInput("postgres://h/app?sslmode=prefer");
    expect(prefer.row).toMatchObject({ useSSL: true, sslMode: "prefer" });

    // rediss carries TLS by scheme; mysql reads ?ssl=true.
    expect(parseConnectionUrlInput("rediss://:p@h:6380").row).toMatchObject({
      useSSL: true,
    });
    expect(
      parseConnectionUrlInput("mysql://h:3306/app?ssl=true").row,
    ).toMatchObject({ useSSL: true });
  });

  it("rejects an empty input and an unsupported scheme", () => {
    expect(parseConnectionUrlInput("   ").error).toBe("URL/URI is required.");
    const ftp = parseConnectionUrlInput("ftp://h/db");
    expect(ftp.row).toBeNull();
    expect(ftp.error).toContain('Unsupported protocol "ftp"');
    const junk = parseConnectionUrlInput("not a uri");
    expect(junk.row).toBeNull();
    expect(junk.error).toBe("Invalid URL/URI format.");
  });

  it("reads authSource from the query", () => {
    const row = parseConnectionUrlInput(
      "mongodb://u:p@h:27017/app?authSource=other",
    );
    expect(row.row?.authSource).toBe("other");
  });

  it("maps the sqlite URLs to their file paths", () => {
    expect(
      parseConnectionUrlInput("sqlite:///data/app.db").row,
    ).toMatchObject({
      type: "sqlite",
      name: "SQLite (app.db)",
      host: "/data/app.db",
    });
    // A Windows drive keeps its slash-free path (Dart's rule).
    expect(
      parseConnectionUrlInput("sqlite:///C:/data/app.db").row,
    ).toMatchObject({ host: "C:/data/app.db", name: "SQLite (app.db)" });
    expect(parseConnectionUrlInput("sqlite::memory:").row).toMatchObject({
      name: "SQLite (Memory)",
      host: ":memory:",
    });
  });
});

describe("defaultConnectionName (#1257)", () => {
  it("names a URI connection after the URI's host and port", () => {
    expect(
      defaultConnectionName({
        label: "Redis",
        defaultPort: 6379,
        uri: "redis://:p@cache.example.com:6380",
        fields: "Redis localhost:6379",
      }),
    ).toBe("Redis: cache.example.com:6380");
  });

  it("uses the type default when the URI has no port, and none for +srv", () => {
    expect(
      defaultConnectionName({
        label: "MySQL",
        defaultPort: 3306,
        uri: "mysql://u@my.example.com/app",
        fields: "MySQL localhost:3306/app",
      }),
    ).toBe("MySQL: my.example.com:3306");
    expect(
      defaultConnectionName({
        label: "MongoDB",
        defaultPort: 27017,
        uri: "mongodb+srv://cluster0.example.com/app",
        fields: "MongoDB localhost:27017/app",
      }),
    ).toBe("MongoDB: cluster0.example.com");
  });

  it("gives <Type> (URI) for a hostless or multi-host URI", () => {
    expect(
      defaultConnectionName({
        label: "Redis",
        defaultPort: 6379,
        uri: "redis://",
        fields: "Redis localhost:6379",
      }),
    ).toBe("Redis (URI)");
    // A multi-host replica-set list is not a URI — #1257's raw-parse rule.
    expect(
      defaultConnectionName({
        label: "MongoDB",
        defaultPort: 27017,
        uri: "mongodb://h1:27017,h2:27017/db",
        fields: "MongoDB localhost:27017/db",
      }),
    ).toBe("MongoDB (URI)");
  });

  it("falls back to the form's fields without a URI", () => {
    expect(
      defaultConnectionName({
        label: "PostgreSQL",
        defaultPort: 5432,
        uri: "  ",
        fields: "PostgreSQL localhost:5432/querya",
      }),
    ).toBe("PostgreSQL localhost:5432/querya");
  });
});

describe("connectionTypeLabel", () => {
  it("mirrors the Flutter typeName mapping", () => {
    expect(connectionTypeLabel("postgresql")).toBe("PostgreSQL");
    expect(connectionTypeLabel("mysql")).toBe("MySQL");
    expect(connectionTypeLabel("sqlite")).toBe("SQLite");
    expect(connectionTypeLabel("redis")).toBe("Redis");
    expect(connectionTypeLabel("mongodb")).toBe("MongoDB");
  });
});