//! #2895: zero app-version literals across the TS/Vue surface — the
//! version rides api/appInfo.ts (one fetch, one UNKNOWN_VERSION fallback),
//! so a re-introduced "0.4.0"-form literal fails here. The guard culture
//! of #2883/#2884: the rule gets a holder, not another manual fix.
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const SRC = `${process.cwd()}/src`;

/** Exempt files, each with its reason (#2895): the e2e harness's
 * `version: "0.4.0-e2e"` (and the mock redis "3.45.0") is a STUB — fixture
 * data, never shipped UI; the theme studio's `"1.0.0"` is a theme-draft
 * fallback, not an app version. */
const EXEMPT = new Set(["e2e/harness.ts", "theme/themeStudio.ts"]);

/** A quoted x.y.z literal — IPs like "127.0.0.1" pass (a fourth octet
 * follows, so they are hosts, not versions). Comments' backticked forms
 * (`1.0.0-beta`) pass too: only quotes count. */
const VERSION_LITERAL = /['"]\d+\.\d+\.\d+(?![\d.])/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const p = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(p);
    return /\.(ts|vue)$/.test(p) && !p.endsWith(".test.ts") ? [p] : [];
  });
}

describe("#2895 zero version literals", () => {
  it("no quoted x.y.z literal outside the exempt files", () => {
    const hits: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const rel = file.slice(SRC.length + 1);
      if (EXEMPT.has(rel)) continue;
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (VERSION_LITERAL.test(line)) hits.push(`${rel}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(hits).toEqual([]);
  });
});