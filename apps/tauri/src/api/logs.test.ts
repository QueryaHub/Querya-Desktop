//! #2691: the log surface wire contract — the folder opener rejects on an
//! opener error, and the diagnostics report keeps the Flutter shape
//! (header + the end of the log) with the Tauri runtime line.
import { describe, expect, it, vi } from "vitest";

import {
  buildDiagnosticsReport,
  copyDiagnostics,
  openLogsFolder,
} from "./logs";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
const openPathMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: openPathMock }));

const INFO = {
  name: "Querya",
  stack: "tauri2-vue3",
  version: "0.5.0-3",
  os: "linux",
};

describe("logs api (#2691)", () => {
  it("openLogsFolder opens the reported directory and throws on an opener error", async () => {
    invokeMock.mockResolvedValue("/home/u/.local/share/Querya/logs");
    openPathMock.mockResolvedValue(undefined);
    await expect(openLogsFolder()).resolves.toBe(
      "/home/u/.local/share/Querya/logs",
    );
    expect(openPathMock).toHaveBeenCalledWith(
      "/home/u/.local/share/Querya/logs",
    );

    openPathMock.mockRejectedValue(new Error("no file manager"));
    await expect(openLogsFolder()).rejects.toThrow("no file manager");
  });

  it("buildDiagnosticsReport keeps the Flutter report shape", () => {
    const report = buildDiagnosticsReport(
      INFO,
      ["2026-12-16T00:00:00Z INFO  [querya] hello"],
      new Date("2026-12-16T00:00:00Z"),
    );
    expect(report.split("\n").slice(0, 7)).toEqual([
      "Querya diagnostics",
      "Generated: 2026-12-16T00:00:00.000Z",
      "Version: 0.5.0-3",
      "OS: linux",
      "Runtime: tauri2-vue3",
      "",
      "Last 1 log lines:",
    ]);
    expect(report).toContain("[querya] hello");
  });

  it("buildDiagnosticsReport says so when the log is empty", () => {
    const report = buildDiagnosticsReport(INFO, [], new Date(0));
    expect(report).toContain("(the log is empty)");
  });

  it("copyDiagnostics tails the log and writes the report to the clipboard", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "app_info") return Promise.resolve(INFO);
      if (command === "log_tail") return Promise.resolve(["line-1"]);
      return Promise.resolve(null);
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const report = await copyDiagnostics();
    expect(invokeMock).toHaveBeenCalledWith("log_tail", { count: 200 });
    expect(writeText).toHaveBeenCalledWith(report);
    expect(report).toContain("line-1");
  });
});