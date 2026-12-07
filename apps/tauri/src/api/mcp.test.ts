import { beforeEach, describe, expect, it, vi } from "vitest";
import { mcpClientSnippet, mcpShimExecutable } from "./mcp";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

describe("mcpShimExecutable (#2132)", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("reports the resolved path", async () => {
    invokeMock.mockResolvedValueOnce("/opt/querya-mcp");
    await expect(mcpShimExecutable()).resolves.toEqual({
      path: "/opt/querya-mcp",
      fellBackToBareName: false,
    });
  });

  it("surfaces the bare-name fallback instead of hiding it", async () => {
    invokeMock.mockRejectedValueOnce(new Error("shim not found"));
    const result = await mcpShimExecutable();
    expect(result.fellBackToBareName).toBe(true);
    expect(result.path.length).toBeGreaterThan(0);
  });
});

describe("mcpClientSnippet", () => {
  it("builds Claude / Cursor mcpServers shape", () => {
    const json = JSON.parse(mcpClientSnippet("cursor", "/opt/querya-mcp"));
    expect(json.mcpServers.querya.command).toBe("/opt/querya-mcp");
  });

  it("builds VS Code servers shape", () => {
    const json = JSON.parse(mcpClientSnippet("vscode", "/opt/querya-mcp"));
    expect(json.servers.querya).toEqual({
      type: "stdio",
      command: "/opt/querya-mcp",
    });
  });
});
