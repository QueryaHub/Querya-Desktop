/// The driver catalog (#2395): the installed drivers the New Connection
/// dialog offers next to the built-ins — resolved from the SAME registry
/// scan the runtime's `resolve_driver` uses (install shadows catalog —
/// the scan's own rule), so a driver the runtime can serve is a driver
/// the user can create.
import { extRegistryScan, type InstalledExtension } from "../api/extensions";
import type { LiveConnection } from "../stores/connections";

export type DriverCatalogEntry = {
  extensionId: string;
  extensionName: string;
  driverId: string;
  displayName: string;
  defaultPort?: number;
  icon?: string;
  connectionFormSchema?: string;
  /** Dialect family (#2485) — the manifest's `family` field; absent
   * means the driver id IS its own family (see `dialectFamily`). */
  family?: string;
};

/// Resolve the catalog from a scan: every `database_driver` extension's
/// `contributions.drivers` — the display name falls back to the driver
/// id (the manifest's `displayName ?? driverId` convention).
///
/// `excludeDriverIds` drops ids the built-in pick grid already owns:
/// two cards with the same id collide as Vue keys and as the selection
/// (the runtime's resolve_driver would serve the extension's driver for
/// a colliding id — the grid just cannot show both).
export function driverCatalog(
  scan: { installed: InstalledExtension[] },
  excludeDriverIds?: ReadonlySet<string>,
): DriverCatalogEntry[] {
  const out: DriverCatalogEntry[] = [];
  for (const ext of scan.installed) {
    if (ext.type !== "database_driver") continue;
    for (const driver of ext.drivers ?? []) {
      if (excludeDriverIds?.has(driver.driverId)) continue;
      out.push({
        extensionId: ext.id,
        extensionName: ext.name ?? ext.id,
        driverId: driver.driverId,
        displayName: driver.displayName ?? driver.driverId,
        defaultPort: driver.defaultPort,
        icon: driver.icon,
        connectionFormSchema: driver.connectionFormSchema,
        family: driver.family,
      });
    }
  }
  return out;
}

/// #2485: the dialect family of a driver, resolved from the catalog — the
/// manifest's `family` field when the driver names one, else the driver
/// id itself (the built-ins are their own family: the "mysql" axis stays
/// literal for them). This function IS the normalization boundary: both
/// branches come out trimmed and lowercased, so the consumers'
/// exact-match axis ("mysql") sees one vocabulary whichever branch ran;
/// blank-after-trim family counts as absent. The catalog LOOKUP key stays
/// exact — the runtime resolves drivers by exact id, and a manifest
/// id that varies in case is the runtime's problem, not the axis's.
export function dialectFamily(
  driverId: string,
  entries: ReadonlyArray<DriverCatalogEntry>,
): string {
  const family = entries
    .find((e) => e.driverId === driverId)
    ?.family?.trim()
    .toLowerCase();
  return family || driverId.trim().toLowerCase();
}

/// The Flutter `formatSqlScript` dialect axis (#2080): `'...'` literals
/// honour backslash escapes in MySQL and when the dialect is UNKNOWN, not
/// in PostgreSQL or SQLite (there a literal ending in `\` must not swallow
/// the next one). The family resolves through the same catalog boundary as
/// #2485; a failed scan degrades to the driver-id axis — the format still
/// lands, as before.
export async function sqlBackslashEscapes(
  conn: LiveConnection | null | undefined,
): Promise<boolean> {
  if (!conn) return true;
  const family =
    "extensionId" in conn
      ? dialectFamily(
          conn.driver,
          await extRegistryScan()
            .then(driverCatalog)
            .catch(() => [] as DriverCatalogEntry[]),
        )
      : conn.driver;
  return family !== "postgres" && family !== "sqlite";
}