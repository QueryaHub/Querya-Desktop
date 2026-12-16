//! #2583 regression gate: the dialog-chrome `.shell` card rule in
//! dialog.css must stay scoped under `.overlay`. The bare `.shell`
//! selector leaked onto the main window root (App.vue's
//! `<div class="shell" data-testid="main-screen">`), which squeezed the
//! whole UI into a 520px dialog card inside a 1280×800 window.
import { readdirSync, readFileSync } from "node:fs";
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
