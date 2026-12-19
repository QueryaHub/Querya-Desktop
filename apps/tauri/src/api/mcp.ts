import { invoke } from "@tauri-apps/api/core";

export type McpStatus =
  | {
      kind: "running";
      port: number;
      sessionCount: number;
      endpointPath: string;
      /** The live handshake token (#2098): the pane shows and copies it. */
      token: string;
      /** #2776 (sshTunnel `dead` convention): the accept loop died after
       * MAX_ACCEPT_RETRIES — key liveness off this, not the port. */
      dead: boolean;
      /** The first accept error that killed the loop (#2776), if any. */
      error: string | null;
    }
  | { kind: "stopped"; endpointPath: string };

/** One recorded MCP tool call (#2098) — Rust `McpActivityEntry` parity. */
export type McpActivityEntry = {
  /** UTC ISO-8601. */
  recordedAt: string;
  /** The client's `initialize` clientInfo name (`"unknown"` without it). */
  client: string;
  tool: string;
  connectionId: string | null;
  connectionName: string | null;
  sqlText: string | null;
  rowCount: number | null;
  durationMs: number;
  error: string | null;
  /** The guard rule that refused the call, when one did. */
  refusalRule: string | null;
};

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

/** Stop + start the host with a fresh token (#2098, Flutter
 *  `regenerateToken` parity); connected clients reconnect on next start. */
export async function mcpRegenerate(): Promise<McpStatus> {
  return invoke<McpStatus>("mcp_regenerate");
}

/** The newest MCP tool calls, newest first (#2098). */
export async function mcpListActivity(limit = 50): Promise<McpActivityEntry[]> {
  return invoke<McpActivityEntry[]>("mcp_list_activity", { limit });
}

/** Drop the whole MCP activity log (#2098). */
export async function mcpClearActivity(): Promise<void> {
  return invoke("mcp_clear_activity");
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

/** #2039: persist the GUI's shared-connection ids under the headless
 * MCP's `mcp_read_connection_ids` app_settings key — the headless process
 * reads the list on its own startup. */
export async function mcpSetSharedIds(ids: string[]): Promise<void> {
  return invoke("mcp_set_shared_ids", { ids });
}
