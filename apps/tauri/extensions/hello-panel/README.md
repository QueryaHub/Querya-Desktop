# Hello Panel sample extension

Minimal Querya extension that speaks NDJSON JSON-RPC over stdio and returns an
SDUI panel descriptor (`panel.get`) for the Vue host renderer (#1905).

Authoring reference for the Tauri host (wire surface, manifest contract, spawn
expectations): [docs/extension-tauri-authoring.md](../../../../docs/extension-tauri-authoring.md).

## Layout

| Path | Role |
| --- | --- |
| `manifest.json` | Package id `querya.hello-panel`, command `ext.helloPanel.open` |
| `querya-ext-hello-panel` | Process entry (`main`) — the **tracked** release build of the Cargo bin, see [Tracked-binary contract](#tracked-binary-contract) |

The executable lives in the Tauri crate as `querya-ext-hello-panel` (same package
as the desktop host). This folder is the marketplace-shaped sample package.

## Build

From the repo root:

```bash
cd apps/tauri/src-tauri
cargo build --bin querya-ext-hello-panel
```

Binary: `apps/tauri/src-tauri/target/debug/querya-ext-hello-panel`
(or `target/release/…` after `--release`).

## Tracked-binary contract

The committed `querya-ext-hello-panel` ELF **is** the sample package's entry
point: the registry's dev-catalog scan (`extensions/registry.rs`) discovers the
package through `manifest.json`, and the marketplace-shaped folder ships the
compiled binary next to it. The binary is a `cargo build --release` artifact of
`src-tauri/src/bin/querya_ext_hello_panel.rs` and is only refreshed by hand —
so a `.rs` edit without a rebuild would silently ship a stale sample (#2382).

The gate: the `rust` job of `.github/workflows/tauri-ci.yml` ("Drift-check the
tracked hello-panel binary") runs the tracked binary **and** a build from the
current source through the full RPC surface (including the `--broken-line-before`
and `--panel-error` flag variants) and diffs the NDJSON output. The diff is
behavioural, not byte-level — rustc/profile differences pass; a changed
descriptor, method or id fails until the binary is rebuilt and committed in the
same PR:

```bash
cd apps/tauri/src-tauri
cargo build --release --bin querya-ext-hello-panel
cp target/release/querya-ext-hello-panel ../extensions/hello-panel/
```

## Run against the host (manual)

1. Start the Tauri app (`cd apps/tauri && pnpm tauri dev`).
2. Command Palette (`Ctrl/Cmd+P`) → **Open Hello Panel Extension**.
3. Host resolves the binary (see below), runs `system.handshake`, then
   `panel.get`, and renders the descriptor with `SduiPanelRenderer`.
4. **Dismiss** stops the session (`system.shutdown`).

Override the binary path if needed:

```bash
export QUERYA_HELLO_PANEL_BIN=/absolute/path/to/querya-ext-hello-panel
```

Without the env var, the host looks next to the running app / Cargo target
output (`extensions::paths::hello_panel_executable()`).

## RPC surface

| Method | Result |
| --- | --- |
| `system.handshake` | `{ protocolVersion, extensionId }` |
| `system.ping` | `"pong"` |
| `panel.get` | SDUI `panel` descriptor (title, text, actions) |
| `system.shutdown` | `{ ok: true }` then process exit |

## Automated check

```bash
cd apps/tauri/src-tauri
cargo test --test extension_hello_panel
```
