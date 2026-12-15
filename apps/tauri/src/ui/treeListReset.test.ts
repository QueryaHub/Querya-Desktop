//! #2598: the sidebar tree lists must carry the UA reset. The #2265
//! ConnectionRow split left `.list, .folder-kids` without a rule body — the
//! selectors merged into `.folder` — so the UA disc markers AND the 40px
//! padding-inline-start came back (truncated names, bullet next to
//! "Samples"). The reset lives in the SFCs' scoped styles; assert it on the
//! source, the dialog.test.ts precedent.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(`${process.cwd()}/${p}`, "utf8");

describe("#2598 tree list reset", () => {
  it("ConnectionsPanel resets .list/.folder-kids markers and padding", () => {
    const css = read("src/ui/ConnectionsPanel.vue");
    expect(css).toMatch(
      /\.list,\s*\.folder-kids\s*\{[^}]*list-style:\s*none;[^}]*padding:\s*0;/,
    );
  });

  it("ConnectionRow resets the .nodes tree list", () => {
    const css = read("src/ui/ConnectionRow.vue");
    expect(css).toMatch(
      /\.nodes\s*\{[^}]*list-style:\s*none;[^}]*padding:\s*0;/,
    );
  });
});