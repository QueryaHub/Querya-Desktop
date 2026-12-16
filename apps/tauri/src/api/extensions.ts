import { invoke } from "@tauri-apps/api/core";
import type { SduiPanelNode } from "../sdui";
import { parseSduiPanelWithDiagnostics, type SduiDiagnostic } from "../sdui";

export type ExtensionSessionInfo = {
  sessionId: string;
  extensionId: string;
  protocolVersion: unknown;
  executable: string;
};

export async function resolveHelloPanelExecutable(): Promise<string> {
  return invoke<string>("ext_hello_panel_executable");
}

export async function extHostStart(opts: {
  sessionId: string;
  executable: string;
  args?: string[];
  handshakeParams?: Record<string, unknown>;
}): Promise<ExtensionSessionInfo> {
  return invoke<ExtensionSessionInfo>("ext_host_start", {
    sessionId: opts.sessionId,
    executable: opts.executable,
    args: opts.args ?? [],
    handshakeParams: opts.handshakeParams ?? {},
  });
}

/// #2563: whether the sandbox consent dialog is pending — a DIRECT
/// launch of a `network: none` manifest parks on the Rust gate until
/// settled; an enforced sandbox (bwrap/seatbelt) never shows it.
export async function extHostConsentPending(): Promise<boolean> {
  return invoke<boolean>("ext_host_consent_pending");
}

/// #2563: settle the consent dialog — approve lets the unenforced
/// launch proceed; cancel falls back to the R1-R3 sandbox_note.
export async function extHostConsentSettle(approved: boolean): Promise<void> {
  await invoke("ext_host_consent_settle", { approved });
}

/// #2581: request the consent dialog for an executable's launch shape —
/// the command layer parses the manifest and parks the gate at `Pending`
/// for a DIRECT launch of a `network: none` manifest. MUST run before
/// `extHostAwaitConsent`: the pending-check alone reads a `Fresh` gate on
/// the FIRST launch (the pre-#2581 race — the dialog never showed).
/// Returns whether a dialog was requested.
export async function extHostRequestConsent(
  executable: string,
): Promise<boolean> {
  return invoke<boolean>("ext_host_request_consent", { executable });
}

/// #2563: the mount path's consent handshake — the dialog lives in the
/// TS layer (the ConfirmDialog family): when the gate is pending (or
/// becomes pending while `onRequest` awaits the user), settle it and
/// resolve. `extHostRequestConsent` moved the gate to `Pending` first
/// (#2581); the Rust `start` parks on the gate until this settles.
/// `onRequest` returns the user's decision; a missing hook (no UI to
/// ask) settles as denied — the noted fallback.
export async function extHostAwaitConsent(
  onRequest: () => Promise<boolean>,
): Promise<void> {
  if (!(await extHostConsentPending())) return;
  await extHostConsentSettle(await onRequest());
}

export async function extHostCall(
  sessionId: string,
  method: string,
  params?: unknown,
): Promise<unknown> {
  return invoke("ext_host_call", { sessionId, method, params: params ?? null });
}

/** How an extension session's child ended during stop (#2134, #2299):
 * a crash reports `crashed` with its exit status — never a fabricated
 * `killed`. */
export type ExtensionStopOutcome =
  | { kind: "exited"; code?: number | null }
  | { kind: "crashed"; code: number | null; signal: number | null }
  | { kind: "killed" };

/** Typed extension-host failures from the Rust `ExtHostError` (#2126). */
export type ExtHostError =
  | { kind: "alreadyRunning"; sessionId: string }
  | { kind: "unknownSession"; sessionId: string }
  | { kind: "notInCatalog"; executable: string }
  | { kind: "spawn"; message: string }
  | { kind: "handshake"; message: string }
  | { kind: "protocol"; message: string }
  | { kind: "rpc"; message: string; code?: number | null; data?: unknown }
  | { kind: "crashed"; message: string }
  | { kind: "manifest"; message: string }
  | { kind: "catalog"; message: string }
  | { kind: "exit"; message: string };

/// Recent stderr lines from the extension child (#2301; #2023's ring
/// buffer) — bounded diagnostics, oldest first. Empty when the session
/// is gone (the buffer belongs to the session).
export async function extHostStderrTail(sessionId: string): Promise<string[]> {
  return invoke<string[]>("ext_host_stderr_tail", { sessionId });
}

export async function extHostStop(
  sessionId: string,
): Promise<ExtensionStopOutcome> {
  return invoke("ext_host_stop", { sessionId });
}

/// One installed extension — the manifest IS the identity (#2317, M1).
/// One contributed database driver — the manifest half of an extension
/// driver choice (parity: `DriverContribution` in the Flutter model).
export interface DriverContribution {
  driverId: string;
  displayName?: string;
  defaultPort?: number;
  /** Relative path to the SDUI connection-form JSON — recognized and
   * carried; the form renderer itself is a filed follow-up (#2375). */
  connectionFormSchema?: string;
  icon?: string;
  /** Dialect family (#2485) — the quoting axis's input: a MySQL-family
   * extension driver names "mysql" so sqlIdent gives it backticks.
   * Absent means the driver id IS its own family. */
  family?: string;
}

export interface InstalledExtension {
  id: string;
  name?: string;
  version?: string;
  publisher?: string;
  /** The extension root — contains manifest.json and main. */
  path: string;
  /** The resolved executable (path + manifest main), verified a file. */
  executable: string;
  /** Whether the extension ships a runnable entry point (#2376) — a
   * mainless theme's placeholder is not a spawn surface. */
  spawns: boolean;
  /** The manifest `type` — the wire text (database_driver, theme,
   * script). Absent on manifests that predate the field (#2376). */
  type?: string;
  /** Drivers the extension contributes — a `database_driver` extension
   * names the driver ids its binary serves (#2375). */
  drivers?: DriverContribution[];
  sduiPanels: boolean;
  commands: { id: string; title?: string; category?: string; aliases?: string[] }[];
  /** "install" = ~/.querya/extensions; "catalog" = the dev sample tree. */
  source: "install" | "catalog";
}

/// One silent drop WITH its reason (M5) — the UI lists these instead of
/// extensions mysteriously not being there.
export interface RegistrySkip {
  dir: string;
  reason: string;
  source: "install" | "catalog";
}

/// The whole discovery scan (#2317). `warnings` carries the
/// non-dropping complaints (#2376) — unknown manifest fields, missing/
/// unknown type, unknown capability flags, sandbox-policy violations —
/// in the same shape as the skips, in the same place they are visible.
export interface RegistryScan {
  installed: InstalledExtension[];
  skipped: RegistrySkip[];
  warnings: RegistrySkip[];
}

/// One marketplace index entry — the platform build resolved (#2319).
export interface MarketplaceEntry {
  id: string;
  name?: string;
  description?: string;
  publisher?: string;
  version?: string;
  downloadUrl: string;
  sha256: string;
}

/// How the index document parsed (#2378): the tab distinguishes empty
/// from broken from incompatible — and the drop reasons stay visible.
export type IndexParseStats = {
  parsed: number;
  kept: number;
  dropped: string[];
  /// The Rust `Option<i64>` serialises as `null` — the wire shape is
  /// nullable, not optional (#2378 review).
  schema: number | null;
  broken: boolean;
};

/// The marketplace list surface (#2378): entries + parse stats + the
/// stale marker — a failed refresh keeps the last-good index instead of
/// emptying the tab.
export type MarketplaceIndexListing = {
  entries: MarketplaceEntry[];
  stats: IndexParseStats;
  stale: boolean;
};

/// The marketplace catalog for the UI (#2319): every non-yanked entry
/// with a platform build for this machine.
export async function extMarketplaceList(
  indexUrl?: string,
): Promise<MarketplaceIndexListing> {
  return invoke("ext_marketplace_list", { indexUrl: indexUrl ?? null });
}

export async function extRegistryScan(): Promise<RegistryScan> {
  return invoke("ext_registry_scan");
}

/// One live driver session (#2375/#2379) — the palette target surface:
/// the owning extension's id plus the connection it serves.
export type DriverSession = {
  connectionId: string;
  sessionId: string;
  wireId: number;
  extensionId: string;
  driverId: string;
  serverVersion?: string;
};

/// One palette command contribution (#2379) — the flutter
/// `ExtensionCommandSync` surface: the manifest's command with the
/// sync's fallbacks already applied (title = the command id when the
/// manifest omits it, category = the extension name).
export type PaletteCommandEntry = {
  extensionId: string;
  extensionName: string;
  commandId: string;
  title: string;
  category: string;
  aliases: string[];
};

/// The palette contributions of every discovered extension (#2379).
export async function extPaletteCommands(): Promise<PaletteCommandEntry[]> {
  return invoke("ext_palette_commands");
}

/// The live driver sessions of one extension (#2379) — none / one / many
/// map to the flutter picker's none / ready / ambiguous (#892).
export async function extCommandTargets(
  extensionId: string,
): Promise<DriverSession[]> {
  return invoke("ext_command_targets", { extensionId });
}

/// Start (or reuse) the driver session of a connection (#2375) —
/// ensureConnected parity: spawn → injectCredentials → db.connect.
export async function extDriverStart(
  connectionId: string,
): Promise<DriverSession> {
  return invoke("ext_driver_start", { connectionId });
}

/// #2448 teardown: stop the connection's driver session (db.disconnect,
/// then shutdown) and evict its tree cache. A driver row has NO
/// ConnectionRegistry session, so db_disconnect would miss NotFound.
export async function extDriverStop(connectionId: string): Promise<void> {
  return invoke("ext_driver_stop", { connectionId });
}

/// #2403: the RECOMMENDED-methods bridge — `db.getCapabilities` for the
/// detail panel's driver fallback. The shape is driver-defined (a JSON
/// object); a driver that does not serve the method rejects.
export async function extDriverCapabilities(
  connectionId: string,
): Promise<Record<string, unknown>> {
  return invoke("ext_driver_capabilities", { connectionId });
}

/// #2403: `db.getServerStats` bridge — same driver-defined shape.
export async function extDriverServerStats(
  connectionId: string,
): Promise<Record<string, unknown>> {
  return invoke("ext_driver_server_stats", { connectionId });
}

/// #2403: `db.getObjectMetadata` bridge — the node id/type pass through
/// as the tree reported them.
export async function extDriverObjectMetadata(
  connectionId: string,
  nodeId: string,
  nodeType: string,
): Promise<Record<string, unknown>> {
  return invoke("ext_driver_object_metadata", {
    connectionId,
    nodeId,
    nodeType,
  });
}

/// The install directory, created on first reveal (#2377): the same
/// resolution the registry scan uses, so install and discovery never
/// disagree about a location.
export async function extExtensionsDir(): Promise<string> {
  return invoke("ext_extensions_dir");
}

/// Execute one palette command on a connection's driver session (#2379).
/// The owning extension rides along: the sink re-enforces the prefix
/// gate and the ownership check the sync surface applied.
export async function extCommandExecute(
  connectionId: string,
  extensionId: string,
  commandId: string,
): Promise<unknown> {
  return invoke("ext_command_execute", {
    connectionId,
    extensionId,
    commandId,
  });
}

/** Install one local archive (.zip/.qext) — sha256 fail-closed (#2318). */
export async function extInstallArchive(
  path: string,
  expectedSha256?: string,
): Promise<InstalledExtension> {
  return invoke("ext_install_archive", { path, expectedSha256: expectedSha256 ?? null });
}

/** Install from the marketplace index: fetch → download (one retry) →
 * verify → extract → register (#2318). */
export async function extInstallMarketplace(
  id: string,
  indexUrl?: string,
): Promise<InstalledExtension> {
  return invoke("ext_install_marketplace", { id, indexUrl: indexUrl ?? null });
}

/** Remove one installed extension; a missing directory is not an error. */
export async function extUninstall(id: string): Promise<void> {
  return invoke("ext_uninstall", { id });
}

/// The progress event payload (#2318; UI-EXT-4 flow).
export interface InstallProgress {
  /** "fetch" | "download" | "verify" | "extract" | "register". */
  phase: string;
  percent: number;
}

/** Resolve one extension's executable by manifest id (#2374): the Rust
 * side checks the registry scan (install shadows catalog) and falls back
 * to the sidecar convention for the packaged shape. */
export async function extExtensionExecutable(id: string): Promise<string> {
  return invoke<string>("ext_extension_executable", { id });
}

/// The sample extension's manifest id (#2374): the palette command and the
/// default panel mount hang off it.
export const HELLO_PANEL_ID = "querya.hello-panel";

/** Mount ANY extension's SDUI panel (#2374): resolve its executable, start
 * the session, fetch the descriptor, leave the session running for the
 * caller. */
export async function mountExtensionPanel(
  extensionId: string,
  sessionId: string,
  /** #2563: ask the user whether the unenforced direct launch may
   * proceed — called ONLY when the Rust consent gate is pending; the
   * resolved boolean settles it. Without a hook the launch falls back
   * to the R1-R3 sandbox_note (denied). */
  onConsent?: () => Promise<boolean>,
): Promise<{
  sessionId: string;
  descriptor: SduiPanelNode;
  /** #2303: the descriptor's degradation trail — skipped nodes and enum
   * fallbacks, each with its JSON path. */
  diagnostics: SduiDiagnostic[];
}> {
  // The session id is a PARAMETER (#2302): the dialog mounts once per
  // boot with a generation-keyed id, so a re-entrant open can never stop
  // the session an in-flight boot just created.
  const executable = await extExtensionExecutable(extensionId);
  await extHostStop(sessionId).catch(() => undefined);
  // #2563/#2581: a DIRECT launch of a `network: none` manifest parks on
  // the Rust consent gate — the command layer requests the dialog FIRST
  // (the pending-check alone saw a `Fresh` gate on the first launch),
  // then the dialog is asked BEFORE the start blocks on it (an enforced
  // sandbox / a settled gate never parks at all).
  await extHostRequestConsent(executable);
  await extHostAwaitConsent(async () => (await onConsent?.()) ?? false);
  await extHostStart({
    sessionId,
    executable,
    handshakeParams: {
      // queryaVersion is injected by the host (#2300): a UI hardcode
      // would go stale against CARGO_PKG_VERSION.
      pluginId: extensionId,
    },
  });
  try {
    const raw = await extHostCall(sessionId, "panel.get");
    const { panel, diagnostics } = parseSduiPanelWithDiagnostics(raw);
    return { sessionId, descriptor: panel, diagnostics };
  } catch (err) {
    // #2301: capture the child's stderr WHILE the session is still alive —
    // after stop() the diagnostics go with it. (When START itself failed
    // the session never registered, and the tail is simply empty.)
    const tail = await extHostStderrTail(sessionId).catch(
      () => [] as string[],
    );
    await extHostStop(sessionId).catch(() => undefined);
    // The Rust side serialises ExtHostError as a plain object (the serde
    // tag) — `String(err)` would say "[object Object]"; its `message`
    // field is the real story.
    const message = (err as { message?: unknown })?.message;
    const wrapped =
      err instanceof Error
        ? err
        : new Error(typeof message === "string" ? message : String(err));
    (wrapped as Error & { stderrTail?: string[] }).stderrTail = tail;
    throw wrapped;
  }
}
