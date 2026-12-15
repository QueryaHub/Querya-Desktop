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

## Tauri port (as of 2026-12-11)

Everything above describes the **Flutter** client. The Tauri port
(`apps/tauri`) carries the same protocol on its own stack:

- **Process host** — `extensions/host.rs`: spawn/handshake/ping/stop over
  NDJSON JSON-RPC (hand-rolled, `rpc.rs`, mirroring the Dart client's limits),
  a per-session **watchdog** (crash detection, bounded auto-restart, group
  kill via `bwrap`/setsid so grandchildren die too), and the `ExitStatus`
  read-back that makes stop outcomes honest (#2134/#2299).
- **Sandbox** — `extensions/sandbox.rs`: `bwrap` on Linux, `sandbox-exec`
  (seatbelt) on macOS, direct launch elsewhere; the child never inherits the
  parent environment, only a per-session scratch directory it owns.
- **Manifest** — `extensions/manifest.rs`: `manifest.json` IS read and
  validated (#2300/#2304): format version, `engines.querya_desktop` against
  `CARGO_PKG_VERSION`, the `ext.`-prefix command rule and the capability
  vocabulary (`databaseDriver`/`sduiForms`/`sduiPanels`) — with a CI schema
  gate over the hello-panel sample.
- **SDUI vocabulary** — the panel wire language is
  `panel` / `text` / `stack` / `button` / `divider` (`apps/tauri/src/sdui/`);
  the parser degrades liberal (#2303): a broken node is skipped with a JSON
  path diagnostic, never takes the descriptor down.
- **Wire methods** — the same 16-method canon as the Flutter host
  (`tz-block-c-rpc-bridge.md` §2.1); the Tauri host currently drives
  `system.handshake` / `system.ping` / `system.shutdown`, `echo.*` (sample)
  and `panel.get` (hello-panel).

Still Flutter-only: discovery beyond the one catalog sidecar, the installer,
and the Marketplace/Updates tab (epic #2110 children #2317–#2319). The
install path on every platform, Windows included, is
`~/.querya/extensions/<id>/` (portable-root aware — the same rule the Flutter
client uses).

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
