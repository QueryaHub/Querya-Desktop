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
  return [...block[0].matchAll(/^ {6}'?([^:(\n]+?)'?(?:\([^)]*\))?: /gm)].map(
    (m) => m[1] ?? "",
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
    // Vacuity guard: the block matcher must actually find dependency lists,
    // otherwise a lock-format change would pass the loop below silently.
    expect(transitivesOf("echarts").length).toBeGreaterThan(0);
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

  it("the chunk table is the pinned wave D closure", () => {
    // Exact pin of the whole table: a row dropped, added or relabelled by a
    // reformat/migration fails here instead of hiding under a soft floor.
    const pinned = VENDOR_PACKAGES.map(([pkg, chunk]) => `${chunk}:${pkg}`);
    expect(pinned).toHaveLength(42);
    expect(pinned).toContain("vue:vue");
    expect(pinned).toContain("vue:@vue/runtime-dom");
    expect(pinned).toContain("vue:@vue/runtime-core");
    expect(pinned).toContain("vue:@vue/reactivity");
    expect(pinned).toContain("vue:@vue/shared");
    expect(pinned).toContain("react:react");
    expect(pinned).toContain("react:react-dom");
    expect(pinned).toContain("react:scheduler");
    expect(pinned).toContain("glide:@glideapps/glide-data-grid");
    expect(pinned).toContain("glide:@linaria/core");
    expect(pinned).toContain("glide:@linaria/logger");
    expect(pinned).toContain("glide:@linaria/react");
    expect(pinned).toContain("glide:@linaria/tags");
    expect(pinned).toContain("glide:@linaria/utils");
    expect(pinned).toContain("glide:@emotion/is-prop-valid");
    expect(pinned).toContain("glide:@emotion/memoize");
    expect(pinned).toContain("glide:canvas-hypertxt");
    expect(pinned).toContain("glide:classnames");
    expect(pinned).toContain("glide:marked");
    expect(pinned).toContain("glide:prop-types");
    expect(pinned).toContain("glide:react-easy-swipe");
    expect(pinned).toContain("glide:react-number-format");
    expect(pinned).toContain("glide:react-responsive-carousel");
    expect(pinned).toContain("glide:lodash");
    expect(pinned).toContain("echarts:zrender");
    expect(pinned).toContain("echarts:echarts");
    expect(pinned).toContain("codemirror:@codemirror/commands");
    expect(pinned).toContain("codemirror:@codemirror/lang-sql");
    expect(pinned).toContain("codemirror:@codemirror/language");
    expect(pinned).toContain("codemirror:@codemirror/state");
    expect(pinned).toContain("codemirror:@codemirror/view");
    expect(pinned).toContain("codemirror:@codemirror/autocomplete");
    expect(pinned).toContain("codemirror:@codemirror/streamparser");
    expect(pinned).toContain("codemirror:@lezer/common");
    expect(pinned).toContain("codemirror:@lezer/highlight");
    expect(pinned).toContain("codemirror:@lezer/lr");
    expect(pinned).toContain("codemirror:crelt");
    expect(pinned).toContain("codemirror:style-mod");
    expect(pinned).toContain("codemirror:w3c-keyname");
    expect(pinned).toContain("vue-flow:@vue-flow/core");
    expect(pinned).toContain("vue-flow:@vue-flow/background");
    expect(pinned).toContain("vue-flow:@vue-flow/controls");
  });
});