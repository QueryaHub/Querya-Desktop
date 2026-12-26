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

/** Canvas-overlay boxes (#2869, the #2867 thread): pinned by family, not
 *  by the q-glass-card class — `.banner` (canvas status pill) and Vue
 *  Flow `.vue-flow__controls` (zoom panel) float over the dark canvas
 *  like the find-card and ride the same glass recipe: --q-glass-border +
 *  --q-shadow-md, no #2635 scale step on their OWN box. */
const CANVAS_OVERLAY_CLASSES = ["banner", "vue-flow__controls"];

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Banned-token offenders in the OWN-box rules of the given card classes.
 *  Own box = the LAST compound of a selector carries the card class:
 *  `.card`, `.card.row` and `.sidebar .card` qualify; `.card h3` and
 *  `.search-panel input` (things INSIDE the card, where a control may
 *  legitimately carry a scale step) do not. At-rule nesting (@media /
 *  @supports) is covered — the regex matches the inner rule blocks. */
export function glassCardOffenders(styleCss: string, cardClasses: string[]) {
  const css = styleCss.replace(/\/\*[\s\S]*?\*\//g, " ");
  const out: string[] = [];
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = m[1]
      .split(",")
      .map((s) => s.trim())
      .find((s) => {
        if (!s) return false;
        const last = s.split(/[ >+~]/).pop() ?? "";
        return cardClasses.some((c) =>
          new RegExp(`\\.${escapeRe(c)}(?![\\w-])`).test(last),
        );
      });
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
  // Fail-open guard: a `:class`-bound card is invisible to the static scan,
  // but its own `.q-glass-card` rule (in this file's style block) is gated.
  if (/q-glass-card/.test(source)) classes.add("q-glass-card");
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
      const classes = [...new Set([...cardClasses(source), ...CANVAS_OVERLAY_CLASSES])];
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

  it("REGRESSION FIXTURE — the #2869 canvas overlays go red on the scale steps", () => {
    // The family pin, not the class pin: `.banner` and the Vue Flow
    // controls panel are gated by CANVAS_OVERLAY_CLASSES even without
    // `q-glass-card` on them. The controls-button divider is inner
    // structure — its own compound, not the panel's box.
    const fixture = `
      .banner { border: 1px solid var(--q-border-hairline); }
      :deep(.vue-flow__controls) { box-shadow: var(--q-shadow-sm); }
      :deep(.vue-flow__controls-button) { border-bottom: 1px solid var(--q-border-hairline); }
    `;
    expect(glassCardOffenders(fixture, CANVAS_OVERLAY_CLASSES)).toEqual([
      "--q-border-hairline in `.banner`",
      "--q-shadow-sm in `:deep(.vue-flow__controls)`",
    ]);
  });

  it("at-rule-nested and ancestor selectors are gated too", () => {
    // @media/@supports bodies match as inner rules; an ancestor selector
    // (`.sidebar .search-panel`) still styles the card's own box.
    const fixture = `
      @media (max-width: 700px) {
        .sidebar .search-panel { box-shadow: var(--q-shadow-sm); }
      }
    `;
    expect(glassCardOffenders(fixture, ["search-panel"])).toEqual([
      "--q-shadow-sm in `.sidebar .search-panel`",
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