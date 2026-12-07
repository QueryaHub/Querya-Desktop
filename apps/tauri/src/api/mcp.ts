import { invoke } from "@tauri-apps/api/core";

export type McpStatus =
  | {
      kind: "running";
      port: number;
      sessionCount: number;
      endpointPath: string;
    }
  | { kind: "stopped"; endpointPath: string };

/** Typed MCP boundary failures from the Rust `McpError` (#2126). */
export type McpError =
  | { kind: "poisoned" }
  | { kind: "session_limit" }
  | { kind: "invalid_token" }
  | { kind: "shim_missing"; message: string }
  | { kind: "handshake"; message: string }
  | { kind: "io"; message: string };

export type McpClientKind = "claude" | "cursor" | "vscode" | "generic";

export async function mcpStart(): Promise<McpStatus> {
  return invoke<McpStatus>("mcp_start");
}

export async function mcpStop(): Promise<McpStatus> {
  return invoke<McpStatus>("mcp_stop");
}

export async function mcpStatus(): Promise<McpStatus> {
  return invoke<McpStatus>("mcp_status");
}

/** Best-effort path to the stdio shim next to the desktop binary. */
export function defaultMcpShimPath(): string {
  const name =
    typeof navigator !== "undefined" && /Win/i.test(navigator.userAgent)
      ? "querya-mcp.exe"
      : "querya-mcp";
  return name;
}

/**
 * Shim executable resolution (#2132): the caller must be able to tell
 * "resolved next to the desktop binary" from "fell back to the bare name" —
 * the bare name only works when the client's PATH lookup finds it, and a
 * copied config should say so instead of pretending.
 */
export type McpShimExecutable = {
  path: string;
  /** True when the bundled shim was not found — `path` is the bare name. */
  fellBackToBareName: boolean;
};

export async function mcpShimExecutable(): Promise<McpShimExecutable> {
  try {
    return {
      path: await invoke<string>("mcp_shim_executable"),
      fellBackToBareName: false,
    };
  } catch {
    return { path: defaultMcpShimPath(), fellBackToBareName: true };
  }
}

export function mcpClientSnippet(
  kind: McpClientKind,
  shimPath: string,
): string {
  const path = shimPath.trim() || defaultMcpShimPath();
  const body =
    kind === "vscode"
      ? {
          servers: {
            querya: { type: "stdio", command: path },
          },
        }
      : {
          mcpServers: {
            querya: { command: path },
          },
        };
  return `${JSON.stringify(body, null, 2)}\n`;
}
