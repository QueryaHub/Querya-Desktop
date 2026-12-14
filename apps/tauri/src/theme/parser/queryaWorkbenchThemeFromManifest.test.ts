/**
 * Port of `test/core/theme/parser/querya_workbench_theme_from_manifest_test.dart`
 * (#2383).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { parseQueryaThemeColor } from "./color";
import {
  workbenchThemeFromQueryaColors,
  knownWorkbenchColorKeys,
} from "./queryaWorkbenchThemeFromManifest";
import { queryaThemeDarkDefault } from "./queryaTheme";
import { QueryaThemeManifest } from "./queryaThemeManifest";

const fixture = (name: string): string =>
  readFileSync(`${process.cwd()}/fixtures/themes/${name}`, "utf8");

describe("workbenchThemeFromQueryaColors", () => {
  it("the full fixture maps custom workbench values", () => {
    const manifest = QueryaThemeManifest.fromJsonString(
      fixture("querya_custom_dark.json"),
    );
    const workbench = workbenchThemeFromQueryaColors({
      colors: manifest.editorColors,
      fallback: queryaThemeDarkDefault.workbench,
    });

    expect(workbench.canvas).toBe(parseQueryaThemeColor("#09090B"));
    expect(workbench.surface).toBe(parseQueryaThemeColor("#111827"));
    expect(workbench.sidebarBackground).toBe(parseQueryaThemeColor("#0B0F19"));
    expect(workbench.editorBackground).toBe(parseQueryaThemeColor("#0F1117"));
    expect(workbench.accent).toBe(parseQueryaThemeColor("#38BDF8"));
    expect(workbench.gitModified).toBe(parseQueryaThemeColor("#FBBF24"));
    expect(workbench.gitUntracked).toBe(parseQueryaThemeColor("#34D399"));
  });

  it("the minimal fixture falls back for missing workbench fields", () => {
    const manifest = QueryaThemeManifest.fromJsonString(
      fixture("querya_custom_minimal.json"),
    );
    const fallback = queryaThemeDarkDefault.workbench;
    const workbench = workbenchThemeFromQueryaColors({
      colors: manifest.editorColors,
      fallback,
    });

    expect(workbench.canvas).toBe(fallback.canvas);
    expect(workbench.surface).toBe(fallback.surface);
    expect(workbench.accent).toBe(fallback.accent);
    expect(workbench.gitModified).toBe(fallback.gitModified);
  });

  it("an invalid optional color uses the fallback value", () => {
    const fallback = queryaThemeDarkDefault.workbench;
    const workbench = workbenchThemeFromQueryaColors({
      colors: {
        canvas: "#09090B",
        accent: "not-a-color",
        gitModified: "ZZZZZZ",
      },
      fallback,
    });

    expect(workbench.canvas).toBe(parseQueryaThemeColor("#09090B"));
    expect(workbench.accent).toBe(fallback.accent);
    expect(workbench.gitModified).toBe(fallback.gitModified);
  });

  it("does not map the editor background key to the workbench canvas", () => {
    const fallback = queryaThemeDarkDefault.workbench;
    const workbench = workbenchThemeFromQueryaColors({
      colors: { background: "#010203" },
      fallback,
    });

    expect(workbench.canvas).toBe(fallback.canvas);
    expect(workbench.editorBackground).toBe(fallback.editorBackground);
  });

  it("the workbench key vocabulary matches the Flutter set", () => {
    expect([...knownWorkbenchColorKeys].sort()).toEqual(
      [
        "accent",
        "borderSubtle",
        "canvas",
        "destructive",
        "editorBackground",
        "gitModified",
        "gitUntracked",
        "mutedForeground",
        "onAccent",
        "sidebarBackground",
        "success",
        "surface",
        "warning",
      ].sort(),
    );
  });
});