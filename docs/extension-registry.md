# Extension registry

How a database-driver extension gets from an author's machine into Querya
Desktop's Marketplace, and what keeps it safe. There is no Marketplace server:
the catalog is a Git repository and one static file.

```
author ──► extension-template ──► release zip on GitHub ──► record PR to QueryaHub/extensions
                                                                      │  CI: download, SHA-256, archive,
                                                                      │  manifest, querya-ext-tester --sandbox
                                                                      ▼
Querya Desktop ◄── index.json (GitHub Pages) ◄── publish (on merge, nightly, on a Querya release)
```

| Piece | Where | What it does |
|-------|-------|--------------|
| `extension-template` | [QueryaHub/extension-template](https://github.com/QueryaHub/extension-template) | A working Rust driver with a dev container, a test database and CI. Click *Use this template*. |
| `querya-ext-tester` | Querya Desktop releases, the Dev Container Feature, the `test-extension` action | Runs the extension like the app does and checks its JSON-RPC lifecycle ([extension-testing.md](extension-testing.md)). |
| `querya-testdb-*` | `ghcr.io/queryahub/querya-testdb-{postgres,mysql,mongo,clickhouse,redis}:<version>` | The test databases, seeds inside. Built from `docker/<db>/Dockerfile.testdb`. |
| Registry | [QueryaHub/extensions](https://github.com/QueryaHub/extensions) | Records, CI, and `index.json` / `compat.json` on GitHub Pages. |
| `StaticRegistryRepository` | `lib/core/market/static_registry_repository.dart` | The app's reader of `index.json`. |

## Publishing an extension

1. Start from the template, or any project that produces a **zip** with
   `manifest.json` at its root (and, for a driver, the executable `main` points at).
2. Test it: `scripts/test.sh` in the template's dev container, or
   `querya-ext-tester ./dist --connect '{...}' --sandbox` against a
   `querya-testdb-*` container.
3. Publish a GitHub release with the zip as an asset.
4. Add `extensions/<id>.json` to the registry in a pull request (the format and
   what CI checks are in the registry's README). An extension that ships a native
   binary lists one archive per platform under `platforms`. Everything the Marketplace
   shows is read from `manifest.json` **inside the archive**; the record only
   holds `id`, `version`, `downloadUrl`, `sha256` and an optional `testEnv`.
5. A new version is a change to `version`, `downloadUrl` and `sha256` in the same
   file. `"yanked": true` hides an extension without deleting its record.

The extension's binary runs in the registry's CI, inside the OS sandbox, in a job
with no secrets and a read-only token. Only the Linux x86-64 build is exercised; the other platforms' archives are
checked (hash, archive, manifest) but not run.

## Versions: what is checked against what

The whole manifest is described in [extension-manifest.md](extension-manifest.md); this is the part about versions.

Three different versions meet in `manifest.json`:

| Field | What it versions | Checked |
|-------|------------------|---------|
| `version` | the extension itself | the registry record and the archive must agree |
| `engines.querya_desktop` | the Querya Desktop versions the author says it runs on | the app hides the extension outside the range (`>=x.y.z` or `^x.y.z`) |
| `manifestVersion` | the **format of `manifest.json`** (apart from the other two) | see below |

`manifestVersion` is a whole number, **1 when absent** (every manifest written so
far). It exists so the format can change later without guessing from the host
version: a release that starts reading a new format raises
`ExtensionManifest.currentManifestVersion` and lists the first host version that
reads it in `ExtensionProtocolProfile`. Until a format 2 exists there is nothing
to opt into; new manifests may set `"manifestVersion": 1` explicitly (the
template does).

- **The tester** checks `manifestVersion` against the host it emulates
  (`--target-version`): a format newer than that host reads is an error, a value
  that is not a whole number >= 1 is an error.
- **The app** does not offer, install or load an extension in a format newer than
  it reads, and says to update Querya Desktop.
- **The registry** refuses a record whose archive uses a format Querya does not
  define yet, and copies the format into the index entry.

## What the app trusts

`StaticRegistryRepository` reads `https://queryahub.github.io/extensions/index.json`:

```json
{
  "schema": 1,
  "generatedAt": "2026-10-16T18:59:53Z",
  "extensions": [
    {
      "id": "acme.redis-driver", "name": "Redis", "version": "1.0.0", "type": "database_driver",
      "engines": { "querya_desktop": ">=0.4.19" }, "main": "bin/driver",
      "downloadUrl": "https://github.com/acme/redis-driver/releases/download/v1.0.0/redis-driver.zip",
      "sha256": "…", "size": 232353
    }
  ]
}
```

- An entry can carry one archive for every platform (`downloadUrl`, `sha256`) or a
  `platforms` map with one build per target (`linux-x64`, `macos-arm64`,
  `macos-x64`, `windows-x64`), each with its own `downloadUrl`, `sha256` and
  `main`. The app resolves the map to the build for the platform it runs on and
  does not offer the extension where there is none.
- An index with another `schema` is refused, not half read. (`schema` is the
  index's own format; `manifestVersion` of an entry is its manifest's.)
- Hidden from the list: `yanked` entries, entries without a checksum, a
  `downloadUrl` that is not `https://github.com/<owner>/<repo>/releases/download/<tag>/<asset>`,
  extensions whose `engines.querya_desktop` range excludes the running
  version, and extensions whose `manifestVersion` is newer than the app reads. One malformed entry does not hide the others.
- The index is cached for ten minutes; if a refresh fails the last good copy is
  served.
- Installing is the same pipeline as any marketplace install: the archive's
  SHA-256 must equal the index's, the archive is unpacked with path-traversal and
  zip-bomb limits, and the sandbox policy must accept the manifest.

**Supply-chain decision (зафиксировано, review M6):** https + SHA-256 + a
GitHub-release host allowlist — WITHOUT code signatures. The archive is
verified byte-for-byte against the checksum the registry published, and the URL
shape (`https://github.com/<owner>/<repo>/releases/download/<tag>/<asset>`)
pins the origin; a signature would add a key-distribution problem without
adding trust the checksum does not already carry. Revisit when the registry
grows a second publisher or a signing key story.

Two build-time switches, for people working on the app or on a registry:

| `--dart-define` | Effect |
|-----------------|--------|
| `QUERYA_MARKETPLACE_INDEX=<url>` | read another `index.json` (a fork, a test registry); `http://localhost` is accepted in debug builds |
| `QUERYA_MARKETPLACE_MOCK=true` | the built-in demo catalog, for working on the Marketplace page; for debug and profile builds only |

`compat.json` lists, per extension and per Querya version, `pass`, `fail` or
`untested` — the registry's release hooks re-test every extension against every
host and refresh it. The app reads it (#2306): the marketplace card shows
«Tested on X» / «— failed» / «Untested» for the running host version, with a
TTL cache; when the file cannot be fetched the badge simply hides.

## Tauri port (as of 2026-12-15)

Everything above describes the **Flutter** client. The Tauri port
(`apps/tauri`) carries the same protocol on its own stack — and since the
December 2026 waves, the same marketplace pipeline:

- **Process host** — `extensions/host.rs`: spawn/handshake/ping/stop over
  NDJSON JSON-RPC (hand-rolled, `rpc.rs`, mirroring the Dart client's limits),
  a per-session **watchdog** (crash detection, bounded auto-restart, group
  kill so grandchildren die too — unix: the `bwrap`/setsid process group;
  Windows: a Job Object with KILL_ON_JOB_CLOSE, `extensions/job.rs`, #2380),
  and the `ExitStatus` read-back that makes stop outcomes honest
  (#2134/#2299).
- **Sandbox** — `extensions/sandbox.rs`: `bwrap` on Linux, `sandbox-exec`
  (seatbelt) on macOS, direct launch elsewhere (Windows, or Linux without
  user namespaces); the child never inherits the parent environment, only a
  per-session scratch directory it owns. Only the `process` engine runs
  under it — `wasm`/`quickjs` stay reserved (#2376). Parity audit (#2380;
  the table lives in the `sandbox.rs` module doc): the Windows direct path
  lacks filesystem, namespace and network isolation — it GAINS group
  supervision (the Job Object), not containment.
- **Manifest** — `extensions/manifest.rs`: `manifest.json` IS read and
  validated (#2300/#2304/#2376): format version, `engines.querya_desktop`
  against `CARGO_PKG_VERSION`, the `ext.`-prefix command rule, the capability
  vocabulary, the sandbox policy and the `type` the driver runtime routes on
  — unknown fields become visible scan warnings, never silent drops. A CI
  schema gate covers the hello-panel sample.
- **Discovery** — `extensions/registry.rs` (#2317, PR #2358): the folder
  scan over the install directory and the dev catalog
  (`apps/tauri/extensions`); `manifest.json` IS the identity, every drop
  carries a visible reason (#2305), an installed extension shadows the
  catalog copy, and the `engines` range filters what the running version may
  spawn.
- **Installer + marketplace client** — `extensions/installer.rs` /
  `extensions/marketplace.rs` (#2318, PR #2359): download with one retry,
  SHA-256 fail-closed, zip-bomb caps, staging → swap → rollback with the
  working version kept as `.<id>.backup`; `index.json` parsing mirrors the
  Dart repository's filters, with parse stats and a last-good cache (#2378,
  PR #2400).
- **Marketplace/Updates UI** — `ui/ExtensionsSection.vue` (#2319, PR #2360):
  Installed / Marketplace / Updates tabs inside Preferences; install from the
  marketplace or a local archive (sideload, #2377 PR #2399), update,
  uninstall, reveal-the-extensions-folder; install progress streams as an
  event.
- **Spawn gate** — `ext_extension_executable` (#2374, PR #2393): the runtime
  catalog IS the registry scan; an extension is spawnable iff its manifest
  ships a `main` (the scan's `spawns` flag — a theme is not a spawn surface);
  packaged builds resolve sidecars by id convention beside the app binary;
  `QUERYA_HELLO_PANEL_BIN` stays the sample override.
- **Driver runtime** — `extensions/driver_session.rs` (#2375, PR #2394;
  object tree #2396 PR #2402, connection dialog #2395 PR #2401): resolves
  the installed extension contributing a `driverId` and drives the full
  `db.*` protocol over the host (injectCredentials → connect →
  query/schema/stats/commands), with the Flutter client's 30 s call timeout.
- **Palette commands** — `ext_palette_commands` + `commands.execute`
  (#2379, PR #2398): `contributions.commands` feed the command palette under
  the `ext.`-prefix rule; extension-vs-extension collisions resolve
  last-wins in the TS layer.
- **SDUI vocabulary** — the panel wire language is
  `panel` / `text` / `stack` / `button` / `divider` (`apps/tauri/src/sdui/`);
  the parser degrades liberal (#2303): a broken node is skipped with a JSON
  path diagnostic, never takes the descriptor down.
- **Wire methods** — the same 16-method canon as the Flutter host
  (`tz-block-c-rpc-bridge.md` §2.1); the Tauri host drives all sixteen
  (`system.*`, `db.*`, `commands.execute`) plus `panel.get` for SDUI
  extensions. `querya-ext-echo` and the hello-panel are the in-repo samples.
- **CI dogfood** — `.github/workflows/tauri-ci.yml`: the driver-session live
  test speaks the full wire protocol against a real ClickHouse (#2375), the
  tracked hello-panel binary and the published `test-extension` action copy
  are drift-checked on every PR (#2307/#2382, PRs #2361/#2494), and
  `cargo test` covers the host/rpc error surface (#2309, PR #2355).

What an extension needs to run on Tauri today — the wire-method surface, the
manifest contract and the spawn expectations — is in
[extension-tauri-authoring.md](extension-tauri-authoring.md).

Still Flutter-only: the compat.json «Tested on X» badge (#2306, PR #2353) and
the embedded `wasm`/`quickjs` sandbox engines (the Tauri policy reserves them
for future embedded scripts). Windows group-kill parity (the job object) is
#2380, in flight. The install path on every platform, Windows included, is
`~/.querya/extensions/<id>/` — or `{QueryaData}/extensions` under portable
mode, which the Tauri host now honours with the same contract as Flutter
(#2106, PR #2497: `QUERYA_PORTABLE` truthy, a `.portable` / `portable.txt`
marker next to the binary, or an existing `QueryaData/` folder — the resolver
is `src-tauri/src/portable.rs`; see the «Tauri client parity» section in
[packaging.md](packaging.md)). The `QUERYA_EXTENSIONS_DIR` env override keeps
priority for tests and sandboxes.

## Following Querya's releases

The [Release hooks](../.github/workflows/release-hooks.yml) workflow runs after a
**Release** succeeds and sends `repository_dispatch` `querya-release` with the
version to:

- **the registry**, which tests every record against that version too and adds a
  column to `compat.json` (raise `hosts.json` in a pull request to keep the
  column);
- **the template**, which pushes a branch `querya-<version>` that moves its test
  image tag and CI matrix, starts its Test workflow on it, and opens a pull
  request (or an issue pointing at the branch when the organization does not
  allow Actions to open pull requests).

The `querya-testdb-*` images and `querya-headless` have their own workflows on
the same Release. The Dev Container Feature does not follow releases: it
downloads the newest tester when it is installed.

### One-time setup

A dispatch into another repository needs a token that can write there. Create a
fine-grained personal access token (or a GitHub App token) with **Contents:
Read and write** on `QueryaHub/extensions` and `QueryaHub/extension-template`,
plus **Contents: Read** on `QueryaHub/action-test-extension` (the tauri-ci
drift check fetches the published action copy, #2382), and store it as the
secret **`QUERYA_DISPATCH_TOKEN`** in this repository. Without it the Release
hooks only log a warning, and nothing breaks.

To let the template open its pull request itself, enable *Settings → Actions →
General → Allow GitHub Actions to create and approve pull requests* for the
organization. Without that the template opens an issue instead.

## The nightly check

The registry rebuilds the index every night from the records. A record whose
asset disappeared, changed its hash, or whose extension fails its tests on every
Querya version is **left out of the index** and gets an issue
`Registry check failed: <id>` (label `registry-check`) with the reason; the
issue closes itself when the record passes again. The rest of the index is still
published.
