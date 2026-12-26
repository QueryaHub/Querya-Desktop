//! #2867 policy gate: a glass-card consumer's own scoped box may not
//! carry the #2635 border-scale steps (`--q-border-strong`,
//! `--q-border-hairline`) or `--q-shadow-sm` — the card over the canvas
//! rides `--q-glass-border` + `--q-shadow-md` (or the glass recipe).
//! #2864 proved the class-only pin insufficient: `ErdCanvasEditor.test.ts`
//! checks `q-glass-card` is present, but reverting the ER find-card to
//! strong + shadow-sm left it green — the #2597 regression mechanism
//! again. House style: readFileSync + regex over CSS sources, as
//! dialog.test.ts (#2583/#2654/#2660).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = `${process.cwd()}/src`;
const BANNED = ["--q-border-strong", "--q-border-hairline", "--q-shadow-sm"];

/** Banned-token offenders in the OWN-box rules of the given card classes.
 *  Only compound selectors (`.card`, `.card.row`) count: descendant rules
 *  (`.card h3`, `.search-panel input`) style things INSIDE the card, where
 *  a control may legitimately carry a scale step. */
export function glassCardOffenders(styleCss: string, cardClasses: string[]) {
  const css = styleCss.replace(/\/\*[\s\S]*?\*\//g, " ");
  const out: string[] = [];
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = m[1]
      .split(",")
      .map((s) => s.trim())
      .find(
        (s) =>
          s &&
          !/[ >+~]/.test(s) &&
          cardClasses.some((c) => new RegExp(`\\.${c}(?![\\w-])`).test(s)),
      );
    if (!sel) continue;
    for (const token of BANNED) {
      if (m[2].includes(token)) out.push(`${token} in \`${sel}\``);
    }
  }
  return out;
}

/** Classes co-occurring with `q-glass-card` in static class attributes. */
function cardClasses(source: string) {
  const classes = new Set<string>();
  for (const m of source.matchAll(/class="([^"]*)"/g)) {
    const tokens = m[1].split(/\s+/);
    if (tokens.includes("q-glass-card")) {
      for (const t of tokens) if (t && t !== "q-glass-card") classes.add(t);
    }
  }
  return [...classes];
}

function vueFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...vueFiles(p));
    else if (entry.name.endsWith(".vue")) out.push(p);
  }
  return out;
}

describe("glass-card scoped boxes (#2867)", () => {
  it("no glass-card consumer box carries strong/hairline/shadow-sm", () => {
    const files = vueFiles(SRC);
    expect(files.length).toBeGreaterThan(0);
    const offenders: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const classes = cardClasses(source);
      if (!classes.length) continue;
      for (const style of source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)) {
        for (const o of glassCardOffenders(style[1], classes)) {
          offenders.push(`${file.slice(SRC.length + 1)}: ${o}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("REGRESSION FIXTURE — the #2864 revert (strong + shadow-sm) goes red", () => {
    // The exact box #2864 fixed, reverted: the gate must catch it even
    // though the class pin (ErdCanvasEditor.test.ts) would stay green.
    const fixture = `
      .search-panel {
        border: 1px solid var(--q-border-strong);
        box-shadow: var(--q-shadow-sm);
      }
    `;
    expect(glassCardOffenders(fixture, ["search-panel"])).toEqual([
      "--q-border-strong in `.search-panel`",
      "--q-shadow-sm in `.search-panel`",
    ]);
  });

  it("a control INSIDE the card is not the card's own box", () => {
    // `.search-panel input` legitimately carries --q-border-strong today
    // (ErdSearchPanel) — the gate scopes the ban to the card's own rule.
    const fixture = `
      .search-panel { border: 1px solid var(--q-glass-border); box-shadow: var(--q-shadow-md); }
      .search-panel input { border: 1px solid var(--q-border-strong); }
    `;
    expect(glassCardOffenders(fixture, ["search-panel"])).toEqual([]);
  });
});