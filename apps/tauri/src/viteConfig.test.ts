//! #2775 guard-test on the vendor→chunk table: every package the table
//! assigns must still exist in the pnpm lock, and every transitive of a
//! listed package must itself be in the lock. A dep that leaves the
//! glide/codemirror/… closure (renamed, dropped, moved out) fails here
//! instead of silently stal-ing the regex rows of vite.config.ts.
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

// The table ships as source text: vite.config.ts belongs to the composite
// tsconfig.node project, which the vue-tsc project cannot import from.
const configSrc = readFileSync(`${process.cwd()}/vite.config.ts`, "utf8");
const VENDOR_PACKAGES: ReadonlyArray<
  readonly [pkg: string, chunk: string]
> = [
  ...configSrc.matchAll(/^ {2}\["(@[^/"]+\/[^/"]+|[^"\]]+)", "([^"]+)"\],?$/gm),
].map((m) => [m[1], m[2]] as const);

const lock = readFileSync(`${process.cwd()}/pnpm-lock.yaml`, "utf8");
const packagesSection = lock.slice(
  lock.indexOf("\npackages:\n"),
  lock.indexOf("\nsnapshots:\n"),
);
const snapshotSection = lock.slice(lock.indexOf("\nsnapshots:\n"));

/** Package names as they appear in the lock's `packages:` keys —
 * `name@version` or scoped `@scope/name@version`. */
const lockPackages = new Set(
  [...packagesSection.matchAll(/^ {2}('?[^@\s:][^:\n]*?)@\d[^\s:]*:$/gm)].map(
    (m) => m[1].replace(/^'|'$/g, ""),
  ),
);

/** Every transitive of `pkg` per the lock's snapshots section. */
const transitivesOf = (pkg: string): string[] => {
  const esc = pkg.replace(/[$()*+.?[\]\\^{|}]/g, "\\$&");
  const block = new RegExp(
    `^  '?${esc}@[^:\\n]+[^\\n]*:$\\n(?:(?: {4}[^\\n]+)\\n?)*`,
    "m",
  ).exec(snapshotSection);
  if (!block) return [];
  return [...block[0].matchAll(/^ {6}'?([^:\n]+)'?: \{/gm)].map((m) =>
    (m[1] ?? "").replace(/\(.*\)$/, ""),
  );
};

describe("vendor→chunk table vs the lock (#2775)", () => {
  it("every listed package resolves in the lock", () => {
    const pkgs = VENDOR_PACKAGES.map(([p]) => p);
    expect(pkgs.length).toBeGreaterThanOrEqual(28);
    const missing = pkgs.filter((p: string) => !lockPackages.has(p));
    expect(missing, `unresolved in pnpm-lock: ${missing.join(", ")}`).toEqual(
      [],
    );
  });

  it("every transitive of a listed package resolves in the lock", () => {
    const missing: string[] = [];
    for (const [pkg] of VENDOR_PACKAGES) {
      for (const t of transitivesOf(pkg)) {
        if (!lockPackages.has(t)) missing.push(`${pkg} → ${t}`);
      }
    }
    expect(missing, `unresolved transitives: ${missing.join(", ")}`).toEqual(
      [],
    );
  });

  it("the chunk table names the expected chunks", () => {
    // The wave D closure: a row losing its chunk label (or a chunk losing
    // all its rows) fails here rather than regrouping silently.
    const byChunk = new Map<string, string[]>();
    for (const [pkg, chunk] of VENDOR_PACKAGES) {
      const list = byChunk.get(chunk) ?? [];
      list.push(pkg);
      byChunk.set(chunk, list);
    }
    expect([...byChunk.keys()].sort()).toEqual(
      ["codemirror", "echarts", "glide", "react", "vue", "vue-flow"].sort(),
    );
    expect(byChunk.get("vue")).toContain("@vue/runtime-dom");
    expect(byChunk.get("glide")).toContain("@glideapps/glide-data-grid");
    expect(byChunk.get("codemirror")).toContain("@lezer/lr");
  });
});