/// The driver catalog (#2395): the installed drivers the New Connection
/// dialog offers next to the built-ins — resolved from the SAME registry
/// scan the runtime's `resolve_driver` uses (install shadows catalog —
/// the scan's own rule), so a driver the runtime can serve is a driver
/// the user can create.
import type { InstalledExtension } from "../api/extensions";

export type DriverCatalogEntry = {
  extensionId: string;
  extensionName: string;
  driverId: string;
  displayName: string;
  defaultPort?: number;
  icon?: string;
  connectionFormSchema?: string;
};

/// Resolve the catalog from a scan: every `database_driver` extension's
/// `contributions.drivers` — the display name falls back to the driver
/// id (the manifest's `displayName ?? driverId` convention).
export function driverCatalog(
  scan: { installed: InstalledExtension[] },
): DriverCatalogEntry[] {
  const out: DriverCatalogEntry[] = [];
  for (const ext of scan.installed) {
    if (ext.type !== "database_driver") continue;
    for (const driver of ext.drivers ?? []) {
      out.push({
        extensionId: ext.id,
        extensionName: ext.name ?? ext.id,
        driverId: driver.driverId,
        displayName: driver.displayName ?? driver.driverId,
        defaultPort: driver.defaultPort,
        icon: driver.icon,
        connectionFormSchema: driver.connectionFormSchema,
      });
    }
  }
  return out;
}