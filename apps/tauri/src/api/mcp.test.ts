import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  mcpClearActivity,
  mcpClientSnippet,
  mcpListActivity,
  mcpRegenerate,
  mcpShimExecutable,
  mcpStatus,
} from "./mcp";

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

  /// #2098: the generic kind is the mcpServers shape, like Claude/Cursor.
  it("builds the generic stdio shape", () => {
    const json = JSON.parse(mcpClientSnippet("generic", "/opt/querya-mcp"));
    expect(json.mcpServers.querya.command).toBe("/opt/querya-mcp");
  });
});

describe("token + activity commands (#2098)", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("mcpStatus passes the running token through", async () => {
    const status = {
      kind: "running",
      port: 1,
      sessionCount: 0,
      endpointPath: "/ep",
      token: "tok",
    };
    invokeMock.mockResolvedValueOnce(status);
    await expect(mcpStatus()).resolves.toEqual(status);
    expect(invokeMock).toHaveBeenCalledWith("mcp_status");
  });

  it("mcpRegenerate invokes the regenerate command", async () => {
    invokeMock.mockResolvedValueOnce({ kind: "stopped", endpointPath: "/ep" });
    await mcpRegenerate();
    expect(invokeMock).toHaveBeenCalledWith("mcp_regenerate");
  });

  it("mcpListActivity passes the limit and returns the rows", async () => {
    const rows = [
      {
        recordedAt: "2026-12-15T10:00:00.000Z",
        client: "claude",
        tool: "run_query",
        connectionId: "c1",
        connectionName: "shop",
        sqlText: "SELECT 1",
        rowCount: 2,
        durationMs: 7,
        error: null,
        refusalRule: null,
      },
    ];
    invokeMock.mockResolvedValueOnce(rows);
    await expect(mcpListActivity(7)).resolves.toEqual(rows);
    expect(invokeMock).toHaveBeenCalledWith("mcp_list_activity", { limit: 7 });
  });

  it("mcpClearActivity invokes the clear command", async () => {
    invokeMock.mockResolvedValueOnce(undefined);
    await mcpClearActivity();
    expect(invokeMock).toHaveBeenCalledWith("mcp_clear_activity");
  });
});
