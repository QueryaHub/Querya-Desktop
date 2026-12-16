# Authoring extensions for the Tauri host

What an extension needs to run on the **Tauri** port (`apps/tauri`) today:
the wire-method surface, the manifest contract and the spawn expectations.
The Flutter client speaks the same protocol from its own stack — the
marketplace pipeline around it (discovery, installer, Marketplace/Updates UI)
is documented in [extension-registry.md](extension-registry.md), whose
«Tauri port» section lists what has landed where.

The in-repo samples are the fastest reference: the
[hello-panel](../apps/tauri/extensions/hello-panel/README.md) package (a
`script` that mounts an SDUI panel) and the `querya-ext-echo` binary
(`src-tauri/src/bin/querya_ext_echo.rs`). The external
[extension-template](https://github.com/QueryaHub/extension-template) is the
starting point for a database driver.

## The wire surface

NDJSON **JSON-RPC 2.0 over stdio**, hand-rolled (`extensions/rpc.rs`) — not
`json_rpc_2`; the contract lives in `tz-block-c-rpc-bridge.md` §2.1/§5:

- one message per line; **stdout carries responses only** (every log line
  belongs to `stderr`, which the host drains into a bounded 200-line ring,
  4 KiB per line, surfaced by the UI's error state — #2301);
- a line is capped at **32 MiB counted before decode** (parity with the Dart
  client); larger lines fail the request, they never OOM the host;
- one request: **30 s** by default; the handshake **15 s**, the shutdown
  **5 s**. A manifest may declare
  `sandbox.permissions.resources.timeout_seconds` for its own session's
  calls (clamped to 3600 s) — #2376.

The host calls the extension; the extension never calls the host (the
notifications-without-`id` exception of Block D §2 is dead — logs ride
`stderr`).

### Method canon (16 sendRequest + the panel)

The same sixteen methods as the Flutter host, with the same required /
recommended levels — the source of truth is `ExtensionProtocolProfile` and
the driver session (`tz-block-c-rpc-bridge.md` §2.1). The Tauri host drives
all of them; the table below says when:

| Method | Level | When the Tauri host sends it |
|--------|-------|------------------------------|
| `system.handshake` | required | every start — see the handshake contract below |
| `system.shutdown` | required | stop / dismiss / app exit |
| `system.ping` | recommended | liveness probes |
| `system.injectCredentials` | recommended | driver session, before `db.connect` (secrets ride JSON-RPC — never env/argv) |
| `db.connect` / `db.disconnect` | required | driver session lifecycle — `ensureConnected` parity (resolve → inject → connect), stop (disconnect → shutdown) |
| `db.query` | required | read queries via `DriverSession::query`; the SQL-editor streaming path still rides the built-in pools, so today `db.query` arrives through the CI live test and the `ext_driver_call` escape hatch |
| `db.getSchemaTree` | required | lazy tree first paint (#2396 — the driver session IS the tree source for extension-driver connections) |
| `db.getCapabilities` / `db.getServerStats` / `db.getObjectMetadata` | recommended | driver features (#2375) — dedicated `ext_driver_*` commands |
| `db.getTableSchema` / `db.mutate` / `db.cancelQuery` / `db.expandTreeNode` | recommended | the driver session and the object-tree provider (#2396) call these from inside Rust; `ext_driver_call` is the generic bridge |
| `commands.execute` | recommended | a palette contribution fires (`contributions.commands[]`) — #2379 |
| `panel.get` | — (SDUI) | the UI mounts a panel for an extension with `capabilities.sduiPanels` |

The historical names (`fetchTreeChildren`, `executeSql`,
`getConnectionSchema`, `extension.getConnectionForm`, `extension.getTreeSchema`)
are not on the wire — the mapping is in `extension-system-tz.md` §4 and
`tz-block-c-rpc-bridge.md` §2.1.

### The handshake contract (#2300, #2375)

The host spawns the child, then sends `system.handshake` with
`{ pluginId, queryaVersion, …caller params }`. The child answers
`{ extensionId, protocolVersion }`:

- `protocolVersion` **must be `1`** — any other value is a startup error,
  not a silent mismatch;
- identity comes from the **manifest**, not the handshake: a child may omit
  `extensionId` and the host falls back to the `pluginId` it sent (the
  clickhouse driver's shape);
- the manifest beside the executable is found and validated at start
  (`ExtensionManifest::find_near`) — its id seeds the sandbox env and the
  handshake fallback, and its `engines.querya_desktop` range is re-checked
  against the running build.

## The manifest contract

`extensions/manifest.rs` is the Tauri reader of
[extension-manifest.md](extension-manifest.md) — the field table there is
the reference; this is what the Tauri host actually **consumes and enforces**
(#2376):

| Manifest part | Tauri behaviour |
|---------------|-----------------|
| `id` | required; the registry/driver resolution key |
| `manifestVersion` | format **1** when absent; a newer format is refused — «update Querya Desktop» |
| `engines.querya_desktop` | validated against the app version at scan and at start; out of range → a visible skip |
| `type` | `database_driver` → the driver runtime routes on it; `script` → the sidecar/panel shape; `theme` → installs without an executable. The vocabulary is **open**: an unknown type is a scan warning, never a parse error |
| `capabilities` | `sduiPanels` marks panel-mountable extensions; unknown booleans round-trip untouched |
| `contributions.commands[]` | the palette feed; ids must carry the `ext.` prefix (`contributes` is the accepted alias) |
| `contributions.drivers[]` | `driverId` is how a connection profile resolves to your binary; a `database_driver` naming none is skipped with that reason |
| `sandbox` | the policy below — for a `database_driver` it gates the install (the installer refuses violations; the scan surfaces them as visible warnings, never silently honoured) |
| listing fields (`description`, `icon`, `homepage`, `license`, `tags`, `preview`) | ride along to the cards — never silently dropped |
| unknown top-level fields | scan warnings against the documented allowlist |

The sandbox policy (`policy_errors`): `engine` must be `"process"`
(`wasm`/`quickjs` are reserved for embedded scripts);
`permissions.network.mode` ∈ {`connection_host_only`, `none`} — `none` is the
only mode that takes the network namespace away (everything else, including
a missing block, keeps share-net the DB drivers need);
`filesystem.access` must be `scratch_only`, `scratch_mb` ≤ 100;
`resources.memory_mb` ≤ 512, `max_open_files` ≤ 64.

## Spawn expectations

- **`main` is the spawn gate.** An extension is spawnable iff its manifest
  ships a `main` that resolves to a file **inside the extension root** (no
  `..` escape). The scan's `spawns` flag is the gate consumers check — a
  theme is a placeholder, not a spawn surface (#2376 review).
- **Where the host looks**: the install directory
  `~/.querya/extensions/<id>/` (override `QUERYA_EXTENSIONS_DIR` for tests
  and sandboxes) and the dev catalog `apps/tauri/extensions`. An installed
  extension **shadows** the catalog copy of the same id. Packaged builds
  (where the dev catalog does not exist) resolve sidecars beside the app
  binary: the id verbatim, then the `querya-ext-<suffix>` convention
  (`querya.hello-panel` → `querya-ext-hello-panel`) — #2374.
- **The child's world** (`extensions/sandbox.rs`): it never inherits the
  parent environment — only a sanitized map plus `QUERYA_SANDBOX_PLUGIN_ID`;
  its cwd is a per-session scratch directory it owns, with the extension
  root ro-bound. `bwrap` on Linux, `sandbox-exec` on macOS, direct launch
  elsewhere (soft isolation).
- **Lifecycle** (`extensions/host.rs`): a per-session watchdog is the only
  reaper — it detects a crash, auto-restarts a bounded number of times (3),
  kills the process **group** so grandchildren die, and reports the real
  `ExitStatus` to `stop()` (`exited` / `crashed` / `killed` — never a
  fabricated outcome). Windows has no group kill yet: the single-pid
  `kill_on_drop` is the documented fallback; the job-object parity lands
  with #2380.
- **Credentials** ride `system.injectCredentials` over JSON-RPC, never env
  or argv (parity with the Flutter runner).

## What CI checks

| Gate | What it proves |
|------|----------------|
| `querya-ext-tester` (external authors) | the manifest + the full RPC lifecycle against a real database — [extension-testing.md](extension-testing.md) |
| `tauri-ci.yml` » Drift-check the tracked hello-panel binary | the committed sample binary still behaves like the source (#2382) |
| `tauri-ci.yml` » the driver-session live test | the full `db.*` wire protocol against a real ClickHouse (#2375) |
| `cargo test` (`extension_hello_panel`, `extension_host_rpc`, `driver_session`) | the host/rpc error surface: caps, broken lines, unknown methods, handshake failures (#2309) |

An author shipping a driver runs the first; the rest are this repository's
own dogfood of the same contract.