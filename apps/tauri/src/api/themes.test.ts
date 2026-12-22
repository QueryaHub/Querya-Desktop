//! #2387: the themes wire contract — the invoke commands the
//! PreferencesDialog theme actions ride on, incl. the sha256-optional
//! mapping the Rust command expects (None, never "").
import { describe, expect, it, vi } from "vitest";

import {
  themesCopy,
  themesDir,
  themesInstallUrl,
  themesList,
  themesRead,
} from "./themes";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

describe("themes api (#2387)", () => {
  it("themes_list / themes_read ride the Rust commands", async () => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue({ themes: [], skipped: [] });
    await themesList();
    expect(invokeMock).toHaveBeenCalledWith("themes_list");
    invokeMock.mockResolvedValue("{}");
    await themesRead("/home/u/.querya/themes/t.json");
    expect(invokeMock).toHaveBeenCalledWith("themes_read", {
      path: "/home/u/.querya/themes/t.json",
    });
  });

  it("themes_copy passes the picked path", async () => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue({});
    await themesCopy("/tmp/picked.jsonc");
    expect(invokeMock).toHaveBeenCalledWith("themes_copy", {
      path: "/tmp/picked.jsonc",
    });
  });

  it("themes_install_url passes the checksum as null when absent", async () => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue({});
    await themesInstallUrl("https://e.test/t.json");
    expect(invokeMock).toHaveBeenCalledWith("themes_install_url", {
      url: "https://e.test/t.json",
      sha256: null,
    });
    await themesInstallUrl("https://e.test/t.json", "abc123");
    expect(invokeMock).toHaveBeenCalledWith("themes_install_url", {
      url: "https://e.test/t.json",
      sha256: "abc123",
    });
  });

  it("themes_dir reveals the themes directory", async () => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue("/home/u/.querya/themes");
    await expect(themesDir()).resolves.toBe("/home/u/.querya/themes");
    expect(invokeMock).toHaveBeenCalledWith("themes_dir");
  });
});