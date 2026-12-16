//! #2583 regression gate: the dialog-chrome `.shell` card rule in
//! dialog.css must stay scoped under `.overlay`. The bare `.shell`
//! selector leaked onto the main window root (App.vue's
//! `<div class="shell" data-testid="main-screen">`), which squeezed the
//! whole UI into a 520px dialog card inside a 1280×800 window.
import { readFileSync } from "node:fs";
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
import { readdirSync } from "node:fs";
import { join } from "node:path";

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
    const prefs = readFileSync(
      `${process.cwd()}/src/ui/PreferencesDialog.vue`,
      "utf8",
    );
    expect(prefs).toMatch(
      /\.field-control select option\s*\{[^}]*background:\s*var\(--q-card\)/,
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
      /\.q-overlay-enter-from,\s*\.q-overlay-leave-to\s*\{[^}]*background-color:\s*transparent/,
    );
    const scrimRoot = css.match(
      /\.q-overlay-enter-from,\s*\.q-overlay-leave-to\s*\{[^}]*\}/,
    );
    expect(scrimRoot?.[0]).not.toMatch(/opacity:\s*0/);
  });
});
