//! #2309: the TS half of the extensions wire contract — the invoke
//! commands, the ExtHostError union the Rust series maps onto, and
//! mountExtensionPanel's session lifecycle (resolve → start → panel.get →
//! diagnostics → stop-on-failure). #2374 generalized the mount: ANY
//! extension id, resolved through ext_extension_executable.
import { describe, expect, it, vi } from "vitest";
import { extHostStderrTail, mountExtensionPanel } from "./extensions";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const SESSION_INFO = {
  sessionId: "hello-panel",
  extensionId: "querya.hello-panel",
  protocolVersion: 1,
  executable: "/opt/querya/querya-ext-hello-panel",
};

const PANEL = { type: "panel", id: "querya.hello-panel", children: [] };

function mockHostCallSequence(opts: {
  panel?: unknown;
  panelError?: unknown;
  tail?: string[];
  /** #2581: the launch shape needs consent — `ext_host_request_consent`
   * parks the mocked gate at `pending` (a `network: none` manifest on
   * the direct path). The default is the enforced-sandbox shape: the
   * request is a no-op and the gate stays `fresh`. */
  consentNeeded?: boolean;
}): void {
  invokeMock.mockReset();
  // #2581: the mock mirrors the Rust gate's REAL state machine instead
  // of a static `consentPending` flag — request moves Fresh→Pending,
  // the pending-check reads it, settle lands Approved/Denied. The tests
  // then exercise the actual first-launch sequence.
  let gate: "fresh" | "pending" | "approved" | "denied" = "fresh";
  invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
    switch (cmd) {
      case "ext_extension_executable":
        return Promise.resolve(SESSION_INFO.executable);
      case "ext_host_start":
        return Promise.resolve(SESSION_INFO);
      case "ext_host_call":
        return opts.panelError
          ? Promise.reject(opts.panelError)
          : Promise.resolve(opts.panel ?? PANEL);
      case "ext_host_stderr_tail":
        return Promise.resolve(opts.tail ?? []);
      case "ext_host_stop":
        return Promise.resolve({ kind: "exited", code: 0 });
      // #2581: the command-layer request — Fresh→Pending for an
      // unenforced launch; anything else leaves the gate untouched.
      case "ext_host_request_consent":
        if (opts.consentNeeded && gate === "fresh") gate = "pending";
        return Promise.resolve(
          Boolean(opts.consentNeeded) && gate === "pending",
        );
      case "ext_host_consent_pending":
        return Promise.resolve(gate === "pending");
      case "ext_host_consent_settle":
        gate = args?.approved === true ? "approved" : "denied";
        return Promise.resolve(undefined);
      default:
        throw new Error(`unexpected invoke: ${String(cmd)}`);
    }
  });
}

describe("mountExtensionPanel (#2309/#2374)", () => {
  it("starts the session, parses the descriptor, keeps the session", async () => {
    mockHostCallSequence({});
    const mounted = await mountExtensionPanel("querya.hello-panel", "hello-panel");
    expect(mounted.sessionId).toBe("hello-panel");
    expect(mounted.descriptor.type).toBe("panel");
    expect(mounted.diagnostics).toEqual([]);
    // The id resolves through the registry-backed command (#2374)…
    expect(invokeMock).toHaveBeenCalledWith("ext_extension_executable", {
      id: "querya.hello-panel",
    });
    // …and the session stays RUNNING for the caller (teardown is theirs).
    // The consent handshake rides between the stop and the start
    // (#2563/#2581): the request comes FIRST (a Fresh gate would
    // otherwise skip the dialog), and an enforced sandbox answers
    // `false` so no pending-check nor settle happens.
    const commands = invokeMock.mock.calls.map(([cmd]) => cmd);
    expect(commands).toEqual([
      "ext_extension_executable",
      "ext_host_stop",
      "ext_host_request_consent",
      "ext_host_consent_pending",
      "ext_host_start",
      "ext_host_call",
    ]);
  });

  it("asks the consent hook on the FIRST launch of an unenforced manifest (#2581)", async () => {
    mockHostCallSequence({ consentNeeded: true });
    const hook = vi.fn().mockResolvedValue(true);
    await mountExtensionPanel("querya.hello-panel", "hello-panel", hook);
    expect(hook).toHaveBeenCalledTimes(1);
    const commands = invokeMock.mock.calls.map(([cmd]) => cmd);
    // The REAL first-launch sequence: the command-layer request parks
    // the gate, the pending-check then sees it, and the settle rides
    // the hook's decision — all BEFORE the start.
    expect(commands).toEqual([
      "ext_extension_executable",
      "ext_host_stop",
      "ext_host_request_consent",
      "ext_host_consent_pending",
      "ext_host_consent_settle",
      "ext_host_start",
      "ext_host_call",
    ]);
    expect(commands).toContain("ext_host_consent_settle");
    // The settle rides the hook's decision — approve here.
    expect(invokeMock).toHaveBeenCalledWith("ext_host_consent_settle", {
      approved: true,
    });
  });

  it("a denied consent still launches (the noted fallback) (#2563)", async () => {
    mockHostCallSequence({ consentNeeded: true });
    const hook = vi.fn().mockResolvedValue(false);
    await mountExtensionPanel("querya.hello-panel", "hello-panel", hook);
    expect(invokeMock).toHaveBeenCalledWith("ext_host_consent_settle", {
      approved: false,
    });
    const commands = invokeMock.mock.calls.map(([cmd]) => cmd);
    expect(commands).toContain("ext_host_start");
  });

  it("a failed panel.get stops the session and wraps stderrTail (#2301)", async () => {
    mockHostCallSequence({
      panelError: { kind: "rpc", message: "panel boom" },
      tail: ["line one", "line two"],
    });
    const failure = await mountExtensionPanel(
      "querya.hello-panel",
      "hello-panel",
    ).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);
    const wrapped = failure as Error & { stderrTail?: string[] };
    expect(wrapped.message).toContain("panel boom");
    // #2301: the diagnostics rode the error, captured BEFORE teardown.
    expect(wrapped.stderrTail).toEqual(["line one", "line two"]);
    const commands = invokeMock.mock.calls.map(([cmd]) => cmd);
    expect(commands[commands.length - 1]).toBe("ext_host_stop");
  });

  it("degrades a broken descriptor with diagnostics (#2303)", async () => {
    mockHostCallSequence({
      panel: {
        type: "panel",
        children: [
          { type: "text", text: "kept" },
          { type: "wizard" }, // unknown type — skipped with a diagnostic
        ],
      },
    });
    const mounted = await mountExtensionPanel("querya.hello-panel", "hello-panel");
    expect(mounted.descriptor.children).toHaveLength(1);
    expect(mounted.diagnostics).toHaveLength(1);
    expect(mounted.diagnostics[0]?.path).toContain("children[1]");
  });

  it("extHostStderrTail passes the command through", async () => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValueOnce(["a", "b"]);
    await expect(extHostStderrTail("hello-panel")).resolves.toEqual([
      "a",
      "b",
    ]);
    expect(invokeMock).toHaveBeenCalledWith("ext_host_stderr_tail", {
      sessionId: "hello-panel",
    });
  });
});
