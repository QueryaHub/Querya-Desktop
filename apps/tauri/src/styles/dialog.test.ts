//! #2583 regression gate: the dialog-chrome `.shell` card rule in
//! dialog.css must stay scoped under `.overlay`. The bare `.shell`
//! selector leaked onto the main window root (App.vue's
//! `<div class="shell" data-testid="main-screen">`), which squeezed the
//! whole UI into a 520px dialog card inside a 1280×800 window.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// import.meta.url URLs are not typed in this tsconfig, so resolve from the
// process cwd (vitest runs in apps/tauri), as parse.test.ts does.
const css = readFileSync(`${process.cwd()}/src/styles/dialog.css`, "utf8");

describe("dialog.css shell chrome (#2583)", () => {
  it("scopes the dialog card rule under .overlay", () => {
    expect(css).toMatch(/\.overlay \.shell\s*\{/);
  });

  it("has no bare top-level .shell selector", () => {
    // A bare `.shell {` at the start of a rule would hit the main shell.
    const bare = css.match(/^\s*\.shell\s*[,{]/m);
    expect(bare).toBeNull();
  });
});
// ── #2654/#2656 dialog surface + scrim gates ───────────────────────────

const glass = readFileSync(`${process.cwd()}/src/styles/glass.css`, "utf8");

describe("dialog surface opacity (#2654)", () => {
  it("dark overrides --q-vibrancy-card to the stronger step", () => {
    // The light :root default stays 68% (the #2629 flat-sheet lesson);
    // the dark blocks must re-declare it above that.
    const darkBlocks = glass.match(
      /:root\[data-theme="dark"\]\s*\{[^}]*\}|@media \(prefers-color-scheme: dark\)\s*\{[\s\S]*?\n\}/g,
    );
    expect(darkBlocks).not.toBeNull();
    const withVibrancy = (darkBlocks ?? []).filter((b) =>
      /--q-vibrancy-card:\s*color-mix\(in srgb, var\(--q-card\) (7[0-9]|8[0-9]|9[0-9])%/.test(
        b,
      ),
    );
    expect(withVibrancy.length).toBe(2);
  });

  it("the open select option list is opaque card, not the glass fill", () => {
    // #2660 moved the material to the shared `.q-select` kit class.
    const selectCss = readFileSync(
      `${process.cwd()}/src/styles/select.css`,
      "utf8",
    );
    expect(selectCss).toMatch(
      /\.q-select option\s*\{[^}]*background:\s*var\(--q-card\)/,
    );
  });
});

describe("scrim blur policy (#2656)", () => {
  it("every overlay root carries the q-modal-scrim blur", () => {
    const ui = `${process.cwd()}/src/ui`;
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".vue")) {
          const src = readFileSync(full, "utf8");
          if (
            src.includes('class="overlay') &&
            !src.includes("q-modal-scrim")
          ) {
            offenders.push(entry.name);
          }
        }
      }
    };
    walk(ui);
    expect(offenders).toEqual([]);
  });

  it("enter/exit fades the tint, never the backdrop blur", () => {
    // opacity:0 on the scrim root would ramp backdrop-filter from 0 —
    // #1341 keeps the blur constant and fades only the tint.
    expect(css).toMatch(
      /\.q-overlay-enter-active,\s*\.q-overlay-leave-active\s*\{[^}]*transition:\s*background-color/,
    );
    expect(css).toMatch(
      /\.q-overlay-leave-to\s*\{[^}]*background-color:\s*transparent/,
    );
    // #2692: the enter-from frame must NOT be transparent — WebKitGTK's
    // DMABUF-off raster path builds the scrim's backdrop-filter layer on
    // the element's first paint, and a transparent first frame leaves that
    // layer unblurred. Per-selector negation: a lone `.q-overlay-enter-from`
    // rule with transparent must fail the gate, not just the old combined
    // enter-from+leave-to form.
    // Every rule that mentions the enter-from frame (lone or combined with
    // .q-overlay-leave-to) must keep the tint — a transparent body on any
    // of those shapes fails the gate.
    const enterFromRules =
      css.match(/\.q-overlay-enter-from[^{]*\{[^}]*\}/g) ?? [];
    for (const rule of enterFromRules) {
      expect(rule).not.toMatch(/background-color:\s*transparent/);
    }
    const scrimRoot = css.match(/\.q-overlay-leave-to\s*\{[^}]*\}/);
    expect(scrimRoot?.[0]).not.toMatch(/opacity:\s*0/);
  });

  it("the dialog card rides the scrim's blur, not its own (#2692)", () => {
    // dialog.css owns the whole dialog material; ANY backdrop-filter
    // declaration here nests a second filter in the scrim's, which kills
    // the scrim's blur on WebKitGTK's DMABUF-off raster path. Positive
    // shape: zero declarations, so a new one fails by default, not by
    // regex luck over one selector. The (?:^|[;{\s]) prefix keeps the
    // @supports prelude probes (preceded by "(") out of the count while
    // still catching inline mid-line declarations.
    const decls =
      css.match(/(?:^|[;{\s])(?:-webkit-)?backdrop-filter\s*:/gm) ?? [];
    expect(decls).toEqual([]);
  });
});

// ── #2660 controls-glass gates ─────────────────────────────────────────
describe("controls glass tokens (#2660)", () => {
  const btn = readFileSync(`${process.cwd()}/src/styles/button.css`, "utf8");
  const prefs = readFileSync(
    `${process.cwd()}/src/ui/PreferencesDialog.vue`,
    "utf8",
  );
  const slider = readFileSync(
    `${process.cwd()}/src/ui/InterfaceScaleSlider.vue`,
    "utf8",
  );
  const sw = readFileSync(`${process.cwd()}/src/ui/QueryaSwitch.vue`, "utf8");

  it("secondary buttons are glass: frost fill + hairline + highlight edge", () => {
    expect(btn).toMatch(
      /\.q-btn--secondary\s*\{[^}]*background:\s*var\(--q-glass-bg\)/,
    );
    expect(btn).toMatch(
      /\.q-btn--secondary\s*\{[^}]*border-color:\s*var\(--q-border-hairline\)/,
    );
    expect(btn).toMatch(
      /\.q-btn--secondary\s*\{[^}]*box-shadow:\s*var\(--q-vibrancy-edge\)/,
    );
  });

  it("the rail selected pill is the glass material, hover the fg step", () => {
    expect(prefs).toMatch(
      /\.rail-tile\.on\s*\{[^}]*background:\s*var\(--q-glass-bg\)/,
    );
    expect(prefs).toMatch(
      /\.rail-tile:hover\s*\{[^}]*background:\s*color-mix\(in srgb, var\(--q-foreground\) 8%/,
    );
  });

  it("the filter field is glass", () => {
    expect(prefs).toMatch(
      /\.search-wrap\s*\{[^}]*background:\s*var\(--q-glass-bg\)/,
    );
    expect(prefs).toMatch(
      /\.search-wrap\s*\{[^}]*border:\s*1px solid var\(--q-glass-border\)/,
    );
    expect(prefs).toMatch(/\.search-wrap:focus-within\s*\{[^}]*outline:\s*var\(--q-focus-ring\)/);
  });

  it("the scale slider thumb is a glass knob on a hairline rail", () => {
    expect(slider).toMatch(
      /::-webkit-slider-thumb\s*\{[^}]*background:\s*var\(--q-card\)/,
    );
    expect(slider).toMatch(/--scale-track:[\s\S]*?var\(--q-border-hairline\)/);
  });

  it("the switch knob carries the frost highlight edge", () => {
    expect(sw).toMatch(
      /\.q-switch__thumb\s*\{[^}]*box-shadow:\s*inset 0 1px 0 var\(--q-glass-highlight\)/,
    );
  });
});

describe("q-select kit coverage (#2660)", () => {
  it("every <select> in src/ui carries the q-select kit class", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const p = `${dir}/${ent.name}`;
        if (ent.isDirectory()) walk(p);
        else if (ent.name.endsWith(".vue")) {
          const src = readFileSync(p, "utf8");
          for (const m of src.matchAll(/<select\b[^>]*>/gs)) {
            if (!m[0].includes("q-select")) offenders.push(`${p}: ${m[0]}`);
          }
        }
      }
    };
    walk(`${process.cwd()}/src/ui`);
    expect(offenders).toEqual([]);
  });
});
