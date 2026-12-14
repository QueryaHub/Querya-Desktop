/// semver-lite comparison for the index versions (#2378): the core
/// x.y.z is numeric, then the pre-release ordering — `1.0.0-beta <
/// 1.0.0`, so a pre-release→release update IS offered (the old
/// [.+-]-split counted `1.0.0-beta == 1.0.0` and silently never did).
///
/// Pre-release identifiers compare per semver: numeric identifiers
/// numerically, alphanumeric lexicographically, numeric ranks below
/// alphanumeric, and fewer identifiers rank lower when all preceding ones
/// are equal. Build metadata (`+build`) is ignored. A missing or
/// unparseable version reads as `0.0.0` — the lowest, the old behavior.
export function compareVersions(a?: string, b?: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);

  for (let i = 0; i < 3; i++) {
    const diff = pa.core[i] - pb.core[i];
    if (diff !== 0) return diff;
  }

  // A version WITHOUT a pre-release outranks one WITH it (semver 11).
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;

  const ida = pa.pre.split(".");
  const idb = pb.pre.split(".");
  for (let i = 0; i < Math.min(ida.length, idb.length); i++) {
    const xa = ida[i];
    const xb = idb[i];
    const na = Number.parseInt(xa, 10);
    const nb = Number.parseInt(xb, 10);
    const aNumeric = String(na) === xa;
    const bNumeric = String(nb) === xb;
    if (aNumeric && bNumeric) {
      if (na !== nb) return na < nb ? -1 : 1;
    } else if (aNumeric !== bNumeric) {
      // Numeric identifiers always have lower precedence (semver 11).
      return aNumeric ? -1 : 1;
    } else if (xa !== xb) {
      return xa < xb ? -1 : 1;
    }
  }
  // All preceding identifiers equal: fewer identifiers rank lower.
  if (ida.length !== idb.length) return ida.length < idb.length ? -1 : 1;
  return 0;
}

type ParsedVersion = { core: [number, number, number]; pre: string | null };

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseVersion(version?: string): ParsedVersion {
  const match = (version ?? "").trim().match(VERSION_RE);
  if (!match) {
    // Missing or malformed — the lowest reading, the old behavior's.
    return { core: [0, 0, 0], pre: null };
  }
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ?? null,
  };
}