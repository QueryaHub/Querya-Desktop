/// The driver catalog (#2395): the installed drivers the New Connection
/// dialog offers next to the built-ins — resolved from the SAME registry
/// scan the runtime's `resolve_driver` uses (install shadows catalog —
/// the scan's own rule), so a driver the runtime can serve is a driver
/// the user can create.
import { extRegistryScan, type InstalledExtension, type RegistryScan } from "../api/extensions";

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
/// literal for them).
export function dialectFamily(
  driverId: string,
  entries: ReadonlyArray<DriverCatalogEntry>,
): string {
  return entries.find((e) => e.driverId === driverId)?.family ?? driverId;
}

let scanCache: Promise<RegistryScan> | null = null;

/// #2485: the memoized registry scan behind family lookups — a table
/// view resolves dialect families without re-scanning per load. The
/// cache resets on failure so the next load retries.
export function catalogScan(): Promise<RegistryScan> {
  scanCache ??= extRegistryScan().catch((err: unknown) => {
    scanCache = null;
    throw err;
  });
  return scanCache;
}