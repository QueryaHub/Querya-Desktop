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

  // The core is a variable-length numeric run (the old dot-split handled
  // 2- and 4-segment versions — positionally, missing reads 0).
  for (let i = 0; i < Math.max(pa.core.length, pb.core.length); i++) {
    const diff = (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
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

type ParsedVersion = { core: number[]; pre: string | null };

/// The core is the leading dot-separated numeric run of ANY length
/// (2- and 4-segment versions keep their relative order — the old
/// dot-split behaviour); the pre-release follows the first '-', build
/// metadata a '+'.
///
/// The boundary is gated on a FULLY numeric, dot-separated core: garbage
/// with a dash ("not-a-version") reads as the lowest, not as core+pre —
/// the old dot-split collapsed it to zeros, and cutting at the first
/// dash would have invented a pre-release out of junk (#2378 review).
/// Segments validate strictly (`/^\d+$/`): "3beta" reads 0, not 3 — the
/// parseInt prefix-tolerance made partially-junk versions equal clean
/// ones.
function parseVersion(version?: string): ParsedVersion {
  const text = (version ?? "").trim();
  if (!text) return { core: [], pre: null };
  const separator = text.search(/[-+]/);
  let coreText = text;
  let pre: string | null = null;
  if (separator !== -1) {
    const candidate = text.slice(0, separator);
    if (/^\d+(\.\d+)*$/.test(candidate)) {
      coreText = candidate;
      if (text[separator] === "-") {
        const plus = text.indexOf("+", separator);
        const preText =
          plus === -1
            ? text.slice(separator + 1)
            : text.slice(separator + 1, plus);
        pre = preText || null;
      }
      // A '+' boundary is build metadata — dropped either way.
    }
    // Otherwise the whole string is malformed — it reads as the lowest.
  }
  const core = coreText
    .split(".")
    .map((segment) => (/^\d+$/.test(segment) ? Number.parseInt(segment, 10) : 0));
  return { core, pre };
}