//! #2632 motion + a11y contract gate: the shared CSS the polish rides on
//! must stay — the overlay/menu enter-exit transitions on the spring
//! tokens, the house tooltip with its delay and edge placements, and the
//! thin scrollbar + selection-highlight language. Policy half: every
//! dialog/palette/switcher overlay root stays wrapped in the shared
//! `q-overlay` Transition (a v-if overlay without it loses exit motion).
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// import.meta.url URLs are not typed in this tsconfig, so resolve from the
// process cwd (vitest runs in apps/tauri), as dialog.test.ts does.
const read = (rel: string) =>
  readFileSync(`${process.cwd()}/${rel}`, "utf8");

const tooltip = read("src/styles/tooltip.css");
const base = read("src/styles/base.css");
const dialog = read("src/styles/dialog.css");
const menu = read("src/styles/menu.css");

describe("tooltip.css (#2632)", () => {
  it("has the delay token, collapsed under motion Off", () => {
    expect(tooltip).toMatch(/--q-tip-delay:/);
    expect(tooltip).toMatch(
      /\[data-motion="off"\]\s*\{[^}]*--q-tip-delay:\s*0ms/,
    );
  });

  it("covers the edge placements (top / right / start-aligned)", () => {
    for (const pos of [
      "top",
      "right",
      "bottom-start",
      "top-start",
      "top-end",
      "bottom-end",
    ]) {
      expect(tooltip).toContain(`[data-tip-pos="${pos}"]`);
    }
  });

  it("delays only the shown state — a sweep leaves no trail", () => {
    expect(tooltip).toMatch(/transition-delay:\s*0s/);
    expect(tooltip).toMatch(
      /\[data-tip\]:hover::after[^{]*\{[^}]*transition-delay:\s*var\(--q-tip-delay\)/,
    );
  });
});

describe("base.css (#2632)", () => {
  it("styles thin scrollbars with hover/active thumb states", () => {
    expect(base).toMatch(/scrollbar-width:\s*thin/);
    expect(base).toMatch(/scrollbar-color:\s*var\(--q-scrollbar-thumb\)/);
    expect(base).toMatch(/::-webkit-scrollbar-thumb:hover/);
    expect(base).toMatch(/::-webkit-scrollbar-thumb:active/);
  });

  it("gives text selection one token-driven highlight", () => {
    expect(base).toMatch(/::selection\s*\{[^}]*--q-primary/);
  });
});

describe("overlay + menu enter/exit (#2632)", () => {
  it("the dialog card enters on the spring token", () => {
    expect(dialog).toMatch(
      /\.q-overlay-enter-active > \*[^{]*\{[^}]*--q-motion-spring/,
    );
  });

  it("the menu surface pops on the spring token", () => {
    expect(menu).toMatch(
      /\.q-menu-enter-active[^{]*\{[^}]*--q-motion-spring/,
    );
  });
});

describe("overlay transition policy (#2632)", () => {
  it("every overlay-root component is wrapped in <Transition name=\"q-overlay\">", () => {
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
            !src.includes('<Transition name="q-overlay">')
          ) {
            offenders.push(entry.name);
          }
        }
      }
    };
    walk(ui);
    expect(offenders).toEqual([]);
  });
});