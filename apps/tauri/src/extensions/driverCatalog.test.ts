/// #2395: the driver catalog — the dialog's driver choices resolve from
/// the SAME registry scan the runtime uses.
import { describe, expect, it, vi } from "vitest";
import { dialectFamily, driverCatalog, sqlBackslashEscapes } from "./driverCatalog";
import { extRegistryScan, type InstalledExtension } from "../api/extensions";
import type { LiveConnection } from "../stores/connections";

// #2080: the dialect axis of the SQL formatter needs the registry scan
// for extension drivers only — the built-ins short-circuit it.
vi.mock("../api/extensions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/extensions")>()),
  extRegistryScan: vi.fn(),
}));

function ext(overrides: Partial<InstalledExtension>): InstalledExtension {
  return {
    id: "querya.test-ext",
    name: "Test Extension",
    version: "1.0.0",
    path: "/tmp/test-ext",
    executable: "/tmp/test-ext/bin",
    spawns: true,
    type: "database_driver",
    drivers: [],
    sduiPanels: false,
    commands: [],
    source: "install",
    ...overrides,
  };
}

describe("driverCatalog (#2395)", () => {
  it("lists the contributions of every database_driver extension", () => {
    const entries = driverCatalog({
      installed: [
        ext({
          id: "queryahub.clickhouse-driver",
          name: "ClickHouse Database Driver",
          drivers: [
            {
              driverId: "clickhouse",
              displayName: "ClickHouse (Analyst Edition)",
              defaultPort: 8123,
              connectionFormSchema: "assets/connection_form.json",
              icon: "assets/icon.svg",
            },
          ],
        }),
      ],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({
      extensionId: "queryahub.clickhouse-driver",
      extensionName: "ClickHouse Database Driver",
      driverId: "clickhouse",
      displayName: "ClickHouse (Analyst Edition)",
      defaultPort: 8123,
      icon: "assets/icon.svg",
      connectionFormSchema: "assets/connection_form.json",
    });
  });

  it("skips the non-driver extensions", () => {
    const entries = driverCatalog({
      installed: [
        ext({ id: "querya.script-ext", type: "script", drivers: [] }),
        ext({ id: "querya.theme-ext", type: "theme" }),
        ext({ id: "querya.typeless-ext", type: undefined }),
        ext({ id: "querya.driverless-ext", drivers: [] }),
      ],
    });
    expect(entries).toHaveLength(0);
  });

  it("falls back to the driver id for the display name and the extension name", () => {
    const entries = driverCatalog({
      installed: [
        ext({
          id: "q.bare",
          name: undefined,
          drivers: [{ driverId: "bare-driver" }],
        }),
      ],
    });
    expect(entries[0].displayName).toBe("bare-driver");
    expect(entries[0].extensionName).toBe("q.bare");
    expect(entries[0].defaultPort).toBeUndefined();
  });

  it("drops driver ids the built-in grid already owns (#2395 review)", () => {
    const entries = driverCatalog(
      {
        installed: [
          ext({
            id: "q.collide",
            drivers: [
              { driverId: "postgres" },
              { driverId: "clickhouse" },
            ],
          }),
        ],
      },
      new Set(["postgres", "mysql"]),
    );
    expect(entries.map((e) => e.driverId)).toEqual(["clickhouse"]);
  });

  it("carries the dialect family and resolves it (#2485)", () => {
    const entries = driverCatalog({
      installed: [
        ext({
          id: "q.family",
          drivers: [
            { driverId: "tidb", family: "mysql" },
            { driverId: "bare-driver" },
          ],
        }),
      ],
    });
    expect(entries.find((e) => e.driverId === "tidb")?.family).toBe("mysql");
    expect(dialectFamily("tidb", entries)).toBe("mysql");
    // Absent family → the driver id IS its own family (built-in axis).
    expect(dialectFamily("bare-driver", entries)).toBe("bare-driver");
    expect(dialectFamily("postgres", entries)).toBe("postgres");
  });

  it("normalizes the family at the resolution boundary (#2485 review)", () => {
    const entries = driverCatalog({
      installed: [
        ext({
          id: "q.norm",
          drivers: [
            { driverId: "sloppy", family: " MySQL " },
            { driverId: "blank", family: "   " },
          ],
        }),
      ],
    });
    // Trimmed + lowercased — the consumers' exact-match axis sees one vocabulary.
    expect(dialectFamily("sloppy", entries)).toBe("mysql");
    // Blank-after-trim counts as absent → the driver id stays its own family.
    expect(dialectFamily("blank", entries)).toBe("blank");
    // The fallback branch normalizes too — one vocabulary on every branch.
    expect(dialectFamily(" MySQL ", entries)).toBe("mysql");
  });

  it("keeps the scan's order — install shadows catalog upstream", () => {
    const entries = driverCatalog({
      installed: [
        ext({
          id: "q.first",
          drivers: [{ driverId: "first" }, { driverId: "second" }],
        }),
        ext({ id: "q.second", drivers: [{ driverId: "third" }] }),
      ],
    });
    expect(entries.map((e) => e.driverId)).toEqual(["first", "second", "third"]);
  });
});

describe("sqlBackslashEscapes (#2080)", () => {
  function conn(overrides: Partial<LiveConnection>): LiveConnection {
    return {
      id: "c1",
      name: "Test",
      ...overrides,
    } as LiveConnection;
  }

  it("no connection keeps the escapes — Flutter's unknown-dialect rule", async () => {
    expect(await sqlBackslashEscapes(null)).toBe(true);
    expect(await sqlBackslashEscapes(undefined)).toBe(true);
  });

  it("postgres and sqlite: off; mysql and unknown drivers: on", async () => {
    expect(
      await sqlBackslashEscapes(
        conn({ driver: "postgres", host: "h", port: 5432, database: "d", user: "u" }),
      ),
    ).toBe(false);
    expect(
      await sqlBackslashEscapes(conn({ driver: "sqlite", path: "/tmp/x.db" })),
    ).toBe(false);
    expect(
      await sqlBackslashEscapes(
        conn({ driver: "mysql", host: "h", port: 3306, database: "d", user: "u" }),
      ),
    ).toBe(true);
  });

  it("an extension driver rides the manifest family", async () => {
    vi.mocked(extRegistryScan).mockResolvedValue({
      installed: [
        ext({
          id: "q.pg",
          drivers: [{ driverId: "pgx", family: "postgres" }],
        }),
      ],
      skipped: [],
      warnings: [],
    });
    expect(
      await sqlBackslashEscapes(
        conn({
          driver: "pgx",
          extensionId: "q.pg",
          host: "h",
          port: 5432,
          database: "d",
          user: "u",
        }),
      ),
    ).toBe(false);
  });

  it("a failed scan degrades to the driver-id axis", async () => {
    vi.mocked(extRegistryScan).mockRejectedValue(new Error("scan boom"));
    expect(
      await sqlBackslashEscapes(
        conn({
          driver: "pgx",
          extensionId: "q.pg",
          host: "h",
          port: 5432,
          database: "d",
          user: "u",
        }),
      ),
    ).toBe(true);
  });
});