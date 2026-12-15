//! #2636 breakpoint-scale gate — the adaptive pass contract, enforced by
//! grep: every @media/@container width literal under src is a step of the
//! --q-bp-* scale in tokens.css, the window minimum in tauri.conf.json is
//! --q-bp-wide, and the sidebar clamp floor (--q-sidebar-min) matches
//! stores/shell.ts SIDEBAR_MIN. One scale, one source of truth; a new
//! per-component breakpoint that misses the ladder fails here.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { SIDEBAR_MAX, SIDEBAR_MIN } from "../stores/shell";

const src = `${process.cwd()}/src`;
const styles = readFileSync(`${src}/styles/tokens.css`, "utf8");

/** The scale, read from the tokens — the test fails if a token moves and
 * a query does not. */
const scale = new Set(
  [...styles.matchAll(/--q-bp-[a-z]+:\s*(\d+)px/g)].map((m) =>
    Number(m[1]),
  ),
);

function collectSources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) collectSources(path, out);
    else if (/\.(vue|css)$/.test(entry.name)) out.push(path);
  }
  return out;
}

describe("breakpoint scale (#2636)", () => {
  it("declares the four-step ladder", () => {
    expect(scale).toEqual(new Set([420, 520, 700, 900]));
  });

  it("pins every @media/@container width literal to the scale", () => {
    const offenders: string[] = [];
    for (const file of collectSources(src)) {
      // Comments out first — prose mentions of "@media" would otherwise
      // span declarations and drag their px values into the prelude.
      const css = readFileSync(file, "utf8").replace(
        /\/\*[\s\S]*?\*\//g,
        "",
      );
      // At-rule preludes only: `@media …{` / `@container …{` up to the
      // opening brace, so declaration max-widths are not scanned.
      for (const prelude of css.matchAll(
        /@(media|container)[^{]*\{/g,
      )) {
        for (const width of prelude[0].matchAll(/(\d+(?:\.\d+)?)px/g)) {
          if (!scale.has(Number(width[1]))) {
            offenders.push(
              `${file.slice(src.length + 1)}: @${prelude[1]} … ${width[1]}px`,
            );
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("uses the wide step as the window minimum", () => {
    const conf = JSON.parse(
      readFileSync(`${process.cwd()}/src-tauri/tauri.conf.json`, "utf8"),
    ) as { app: { windows: { minWidth: number }[] } };
    expect(conf.app.windows[0].minWidth).toBe(900);
  });

  it("floors the sidebar clamp at --q-sidebar-min in both languages", () => {
    const token = /--q-sidebar-min:\s*(\d+)px/.exec(styles);
    expect(token).not.toBeNull();
    expect(Number(token![1])).toBe(SIDEBAR_MIN);
    expect(SIDEBAR_MIN).toBeLessThan(SIDEBAR_MAX);
  });
});