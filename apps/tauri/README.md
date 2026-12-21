# Querya Desktop (Tauri)

Parallel greenfield client: **Tauri 2 + Vue 3 + Pinia**. Lives next to the Flutter app in this monorepo. UI kit is Querya (Fluid Motion + Liquid Glass) — **not** shadcn.

| | |
|---|---|
| Integration branch | `epic/tauri-migration` |
| Child branches | `issue/<n>-slug` → PR into the epic branch |
| Bundle id | `com.queryahub.querya-tauri` (Flutter stays `com.queryahub.querya_desktop`) |
| CI | [`.github/workflows/tauri-ci.yml`](../../.github/workflows/tauri-ci.yml) (path-filtered on `apps/tauri/**`) |
| Release docs | [docs/tauri-dual-ship.md](../../docs/tauri-dual-ship.md) — tags, updater manifest, signing, packages |

## Toolchain (pinned / expected)

| Tool | Expect |
|------|--------|
| Node.js | **20+** (CI uses 22) |
| pnpm | **10+** |
| Rust | **stable** via [rustup](https://rustup.rs/) |
| Tauri CLI | via `pnpm` (`@tauri-apps/cli` in this package) |
| Vue / Vite | see `package.json` |

Do not use a global `cargo install tauri-cli` for day-to-day work — prefer `pnpm tauri …` so the CLI matches the lockfile.

## Platform dependencies

Official matrix: [Tauri prerequisites](https://tauri.app/start/prerequisites/).

### Linux (Debian/Ubuntu-like)

```bash
sudo apt update
sudo apt install -y \
  build-essential curl wget file libxdo-dev libssl-dev \
  libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf
```

Arch: `webkit2gtk-4.1`, `base-devel`, `curl`, `wget`, `file`, `openssl`, `appmenu-gtk-module`, `librsvg`, `xdotool`.

### macOS

- Xcode CLT: `xcode-select --install`
- Optional: `brew install` nothing extra for a basic `tauri dev` on recent macOS

### Windows

- Microsoft C++ Build Tools + WebView2 (Tauri installer docs cover this)
- Use a developer PowerShell / VS Dev environment so `link.exe` is on `PATH`

## First run

```bash
cd apps/tauri
pnpm install
pnpm tauri dev
```

UI-core first: empty hero → **Demo** (offline catalog) or Open SQLite → connection **Overview** → click a table for **Data** grid. SQL is parked on the connection home SQL tab. Live DB commands remain for later slices.

### Scripts

| Script | What |
|--------|------|
| `pnpm dev` | Vite only (webview HMR) |
| `pnpm preview` | Serve the production build locally |
| `pnpm tauri dev` | Full desktop shell |
| `pnpm build` | `vue-tsc` + Vite production build |
| `pnpm typecheck` | TypeScript / Vue check |
| `pnpm test` | Vitest (store / stream / util suites — 20 files) |
| `pnpm test:watch` | Vitest watch mode |
| `pnpm tauri` | Raw `tauri` CLI (pass-through) |
| `pnpm subset-icons` | Regenerate the icon-font subset (#2048) |
| `pnpm tauri build` | Native bundles (platform default) |
| `pnpm tauri:build:linux` | Linux **AppImage** + **`.deb`** only |
| `pnpm tauri:build:macos` | macOS **`.app`** + **`.dmg`** only |
| `pnpm tauri:build:windows` | Windows **NSIS** + **MSI** only |

SQLite fixture: [`fixtures/smoke.db`](./fixtures/smoke.db) — exercised by `cargo test` (`connect_introspect_query_fixture`).

### Peer dependencies (glide-data-grid)

`react`, `react-dom`, `react-responsive-carousel`, `marked@^4` and `lodash`
are **peer dependencies of `@glideapps/glide-data-grid`**, not leftovers:
glide mounts through React (`ResultGrid.vue` → `createRoot`), and imports
`marked` (markdown-div cells) and `lodash/clamp|has` internally. Bump them
only after checking glide's peer ranges in its `package.json` (#2054).

### Icon font weight

The Material Symbols woff2 ships as a **committed subset**
(`public/fonts/material-symbols-rounded-subset.woff2`, ~370 KB) instead of
the upstream 5.4 MB — regenerate with `pnpm subset-icons` when the icon set
changes; the static instance (gvar/HVAR dropped) is load-bearing for the
liga closure (#2048, #2059).

### Rust

```bash
cd apps/tauri/src-tauri
cargo check --locked
cargo test --locked
```

## Linux packages (AppImage / deb)

On Linux, `tauri.linux.conf.json` narrows bundle targets to **AppImage** and **Debian**
(`.deb`). Bundle metadata (publisher, category, descriptions) and the appindicator
depends live there; the WebKitGTK / GTK runtime depends are added by the Tauri
bundler itself. The `.desktop` template is `src-tauri/linux/querya.desktop`.

```bash
cd apps/tauri
pnpm install
pnpm tauri:build:linux
```

Artifacts:

```text
src-tauri/target/release/bundle/appimage/Querya_*.AppImage
src-tauri/target/release/bundle/deb/Querya_*.deb
```

Notes:

- **AppImage** needs FUSE (`fuse2` / `fuse3` on the build host). Tauri downloads
  `linuxdeploy` into the target dir on first build.
- **`.deb`** is assembled by the bundler itself (ar + tar) — no extra tooling on
  the build host; `dpkg` is only needed to install or inspect it. CI asserts the
  `Depends` metadata and runs an install smoke test.
- Prefer Ubuntu 22.04+ / Debian 12 as the build image so glibc stays compatible
  with typical desktops (see [Tauri AppImage docs](https://v2.tauri.app/distribute/appimage/)).
- Flutter installable packages stay on `com.queryahub.querya_desktop`; this Tauri
  client uses `com.queryahub.querya-tauri` so dual-ship does not collide.

## macOS packages (app / dmg)

On macOS, `tauri.macos.conf.json` narrows bundle targets to **app** + **dmg**
(`.app` under `bundle/macos/`, `.dmg` under `bundle/dmg/`). Minimum system
version is **10.15** — the same `MACOSX_DEPLOYMENT_TARGET` the Flutter mac
project uses — with the hardened runtime on and `entitlements.plist` granting
WKWebView its JIT + unsigned-executable-memory keys.

```bash
cd apps/tauri
pnpm install
pnpm tauri:build:macos
```

Without signing secrets the bundle stays **unsigned** — fine locally
(Gatekeeper: right-click → Open). The release workflow's `package-macos` job
wires these (#2627); while `APPLE_CERTIFICATE` is empty the bundle builds
unsigned with a CI warning, and once the secrets exist the build is signed +
notarized + stapled (the job verifies codesign/stapler/spctl). The workflow
supplies:

| Env var | Purpose |
|---|---|
| `APPLE_CERTIFICATE` | base64 Developer ID `.p12` — the bundler imports it into a temp keychain |
| `APPLE_CERTIFICATE_PASSWORD` | the p12 password |
| `APPLE_ID` + `APPLE_PASSWORD` + `APPLE_TEAM_ID` | notarization via app-specific password |
| `APPLE_API_KEY` / `APPLE_API_ISSUER` / `APPLE_API_KEY_PATH` | …or the App Store Connect API-key flow |

Filling the secrets is an owner action (#2810) — from the repo root:

```bash
base64 -i DeveloperID.p12 | gh secret set APPLE_CERTIFICATE
gh secret set APPLE_CERTIFICATE_PASSWORD   # p12 password
gh secret set APPLE_ID                     # Apple ID email
gh secret set APPLE_PASSWORD                # app-specific password
gh secret set APPLE_TEAM_ID                 # Developer ID team id
```

Next-tag verification (#2810): the `package-macos` job runs only on a
`querya-tauri-v*` tag or `workflow_dispatch`, so the signed path is first
exercised there — its **Verify codesign + notarization + staple** step checks
`codesign --verify --deep --strict`, `stapler validate` (.app + .dmg) and
`spctl --assess`, and the step summary reports *signed + notarized* vs
*unsigned*. To re-check a released dmg locally (mount, then on the .app):

```bash
codesign --verify --deep --strict --verbose=2 Querya.app
xcrun stapler validate Querya.app /path/to/Querya_*.dmg
spctl --assess --type execute --verbose=2 Querya.app
```

Config keys `bundle.macOS.signingIdentity` / `providerShortName` stay as
local overrides; `SKIP_STAPLING=1` skips waiting for the notarization ticket
(the first notarization can take hours).

### Release secrets readiness (#2829)

The stable-tag path needs nine secrets in Settings → Secrets and variables →
Actions. Today the repo only carries `TAURI_SIGNING_PRIVATE_KEY`,
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD` and `AUR_SSH_PRIVATE_KEY`, so `build-macos`
in `release.yml` prints «Skipping macOS signing/notarization» and **ships
unsigned**; filling these in is the owner action that turns the stable tag
signed + notarized + published.

| Secret | Used by | Purpose |
|---|---|---|
| `MACOS_CERTIFICATE_P12` | `release.yml` build-macos | base64 Developer ID `.p12` (codesign) |
| `MACOS_CERTIFICATE_PASSWORD` | `release.yml` build-macos | the p12 export password |
| `MACOS_KEYCHAIN_PASSWORD` | `release.yml` build-macos | password for the temp CI keychain (random is fine) |
| `MACOS_SIGN_IDENTITY` | `release.yml` build-macos | e.g. `Developer ID Application: Querya (TEAMID)` — its absence gates the signed branch |
| `MACOS_NOTARY_ISSUER_ID` | `release.yml` build-macos | App Store Connect API issuer (notarytool) |
| `MACOS_NOTARY_KEY` | `release.yml` build-macos | base64 `.p8` API key |
| `MACOS_NOTARY_KEY_ID` | `release.yml` build-macos | the `.p8` Key ID |
| `PACKAGE_REPO_GPG_PRIVATE_KEY` | `release.yml` package-repo | `gpg --armor --export-secret-keys` of the repo signing key |
| `PACKAGE_REPO_TOKEN` | `release.yml` package-repo | token with write access to `QueryaHub/repo` |

```bash
base64 -i DeveloperID.p12 | gh secret set MACOS_CERTIFICATE_P12
gh secret set MACOS_CERTIFICATE_PASSWORD      # p12 export password
gh secret set MACOS_KEYCHAIN_PASSWORD         # any strong random string
gh secret set MACOS_SIGN_IDENTITY             # "Developer ID Application: …"
gh secret set MACOS_NOTARY_ISSUER_ID          # App Store Connect issuer UUID
base64 -i AuthKey_XXXX.p8 | gh secret set MACOS_NOTARY_KEY
gh secret set MACOS_NOTARY_KEY_ID             # the .p8 Key ID
gh secret set PACKAGE_REPO_GPG_PRIVATE_KEY < package-repo-secret.asc
gh secret set PACKAGE_REPO_TOKEN               # PAT with repo write access
```

The certificate/notarytool setup steps live in [docs/macos-signing.md](../../docs/macos-signing.md);
the APT/DNF repository side in [docs/packaging.md](../../docs/packaging.md).

**Unsigned fallback (forks):** when `MACOS_SIGN_IDENTITY` or `MACOS_NOTARY_KEY`
is empty, the signing/notarization steps exit 0 with a skip message — the
`.app`/`.dmg` ship ad-hoc signed (Gatekeeper: right-click → Open, or
`xattr -dr com.apple.quarantine`). Forks need none of the nine secrets.

**Stable-tag verification** (next `querya-tauri-v*` / stable tag, first run
with the secrets in place): the job's own step already runs
`codesign --verify --deep --strict` + `xcrun notarytool submit --wait` +
`xcrun stapler staple`; to re-check the released artifacts locally:

```bash
codesign --verify --deep --strict --verbose=2 Querya.app
xcrun notarytool history --key notary.p8 --key-id KEY_ID --issuer ISSUER_ID  # status: accepted
xcrun stapler validate Querya.app /path/to/Querya_*.dmg
spctl --assess --type execute --verbose=2 Querya.app
```

and the package-repo job publishes the APT/DNF repo only when both
`PACKAGE_REPO_*` secrets are set (skipped with a message otherwise).

## Windows packages (NSIS / MSI)

On Windows, `tauri.windows.conf.json` narrows bundle targets to **NSIS** and
**MSI** (base config keeps `"all"` elsewhere):

- **WebView2:** `downloadBootstrapper` (silent) — the installer fetches
  WebView2 when it is missing.
- **NSIS:** per-user install (no admin rights; bundler default `CurrentUser`),
  bundle icon as the installer icon, Start Menu folder `Querya`.
- **MSI:** `upgradeCode` pinned (`9330c2c5-32af-5033-a3c7-7c4e5f72002d`, from
  `pnpm tauri inspect wix-upgrade-code`). Keep it identical across releases —
  otherwise Windows treats updates as a different app and installs side by side.
- **Signing:** deferred until a code-signing certificate exists
  (`windows.signCommand` / `certificateThumbprint`).

```bash
cd apps/tauri
pnpm install
pnpm tauri:build:windows
```

Artifacts:

```text
src-tauri/target/release/bundle/nsis/Querya_*_x64-setup.exe
src-tauri/target/release/bundle/msi/Querya_*_x64_en-US.msi
```

CI: the `package-windows` job (windows-latest) builds both and uploads
`querya-tauri-windows-packages` — same gating as `package-linux` (epic pushes +
manual runs).

## Updater (stub)

`tauri-plugin-updater` is wired with **stub endpoints** until the first Tauri
release. The `update_check` command (`src-tauri/src/updates.rs`) picks the
manifest by the Preferences *update channel*:

- `stable` → `…/releases/latest/download/querya-tauri-latest.json`
- `dev` → `…/releases/latest/download/querya-tauri-latest-dev.json`

Both 404 today; the UI reports *Update feed unavailable* instead of crashing.
Checks run from the About dialog (*Check for updates*) and once on startup when
the `checkUpdatesOnStartup` preference is on — the result feeds the About status
line and a *Update vX* chip in the status bar (click opens About). Capability is
narrowed to `updater:allow-check`; download + install land with the real feed.

- Public key (minisign/Ed25519): `tauri.conf.json` → `plugins.updater.pubkey`.
  The endpoint URL is single-sourced in `src-tauri/src/updates.rs`
  (`RELEASES_BASE` + per-channel manifest names) — the config's dead
  `endpoints` copy was removed (#2057); the plugin-JS `check()` is never
  called.
- Private key: `src-tauri/querya-updater.key` — gitignored, lives on the dev
  machine; the release workflow feeds it via `TAURI_SIGNING_PRIVATE_KEY`.
  **Backup it** to a second storage off the dev machine (#2627; tracker #2810): losing the
  private key means new updates can't be signed.

## CSS bundle budget (#2631)

Measured on a fresh `pnpm build` (dist, gzip -9):

| Chunk | Raw | Gzip | What rides it |
|-------|-----|------|---------------|
| `index-*.css` (entry) | 54.01 kB | 9.79 kB | house styles only — base.css chain, tokens, scoped component CSS. **Zero `@bitoflab` rules**: the only kit-adjacent selectors are the 18 `.q-glass-kit` remap rules in `glassShowcase.css` (house layer that re-paints the package's `--lg-*` tokens) |
| `liquid-glass-vue-*.css` (lazy) | 256.45 kB | 45.02 kB | the full 257 kB kit sheet — rides the HomeTabStrip async chunk (#2612 wave 2b), fetched only when the home surface opens |

**Verdict:** the critical extract is already a fact of wave 2b — the sheet never
enters the entry CSS, and everything in the entry is used house CSS. No trim
needed; re-measure (this table) whenever the kit version or the house layer
moves, and keep new global CSS out of `src/main.ts`'s import chain if it only
serves a lazy surface.

Weight-flat contracts this issue guards:

- **Apple pass (#2626):** `--q-radius-*`, `--q-space-5`, `--q-weight-*`,
  `--q-hairline-alpha`, `--q-motion-spring` are defined in house `tokens.css` /
  `motion.css` — pure CSS on our tokens, zero package CSS pulled in.
- **Fallback (WebKitGTK / WebView2):** `glass.css` carries the platform
  blur-reduction (`--q-glass-blur: 14px` off macOS) and the `@supports not`
  solid-card path — token/media-query variants, no extra CSS payload.

## Window chrome

- **Windows / Linux:** undecorated; HTML title bar draws Fluent-style SVG caption buttons (min / max-restore / close).
- **macOS:** `decorations: true` + `titleBarStyle: Overlay` / `hiddenTitle` / `trafficLightPosition` so **system traffic lights** sit in the custom bar. Frontend reserves `--q-mac-traffic-inset` (no fake CSS lights; same idea as Flutter `useNativeWindowChrome`).

Main window: `"create": false` in `tauri.conf.json`, opened from Rust (`open_main_window`) so macOS can enable decorations without affecting Win/Linux.

## Layout

```
apps/tauri/
  src/                 # Vue 3 + Pinia
  src/stores/          # Pinia stores
  src-tauri/           # Rust / Tauri 2
  src-tauri/src/       # crate root (lib + bin)
  pnpm-workspace.yaml  # allows esbuild/vue-demi postinstall (pnpm 11 allowBuilds key)
```

## Troubleshooting

- **`ERR_PNPM_IGNORED_BUILDS` / missing esbuild** — `pnpm-workspace.yaml` gates postinstall scripts through the pnpm 11 `allowBuilds` key (`onlyBuiltDependencies`, the pnpm 9/10 key, is ignored by pnpm 11 — verified by install). Re-run `pnpm install`; on older pnpm use `pnpm approve-builds --all` then reinstall.
- **`cargo` cannot find webkit** — install the Linux packages above; wrong webkit major (4.0 vs 4.1) is a common miss.
- **Port 1420 in use** — Vite is fixed to `1420` for Tauri (`vite.config.ts`). Free the port or stop the other process.
- **Flutter analysis noisy after opening this folder** — open `querya-desktop.code-workspace` (or use root `.vscode/settings.json`) so rust-analyzer links only `apps/tauri/src-tauri`.

## GitFlow

1. `git fetch && git checkout epic/tauri-migration && git pull --ff-only`
2. `git checkout -b issue/<n>-short-slug`
3. PR **into `epic/tauri-migration`**, body contains `Closes #<n>`
4. Do **not** target `dev` until the SQLite vertical slice on the epic branch is green
