# Packaging: portable vs installable

Querya Desktop ships (and will ship) two download channels. See epic
[#379](https://github.com/QueryaHub/Querya-Desktop/issues/379).

| Channel | Typical artifact | Profile data |
|---------|------------------|--------------|
| **Portable** | `Querya-Desktop-{ver}-{os}.zip` (Flutter bundle) | Portable sidecar (`QueryaData/`) automatically via `.portable` marker |
| **Installable** | AppImage, Windows setup, `.deb`, `.rpm`, Flatpak | Normal OS locations |

## Portable profile (`QueryaData`)

Official release zip archives include a `.portable` marker file out-of-the-box.
On launch, Querya detects the marker (or explicit `QueryaData` / `QUERYA_PORTABLE=1`)
and automatically creates `QueryaData/` next to the binary if it does not exist yet.

To run in portable mode:
1. Use the pre-packaged portable zip (contains `.portable` marker file out-of-the-box),
2. **or** create a `.portable` or `portable.txt` file next to the binary,
3. **or** create a folder named **`QueryaData`** next to the binary,
4. **or** set environment variable **`QUERYA_PORTABLE=1`** (also `true` / `yes` / `on`).

Then local data is stored under that folder:

| Kind | Path under `QueryaData/` |
|------|--------------------------|
| SQLite DB | `querya_desktop/querya.db` |
| Themes | `themes/` |
| Extensions | `extensions/` |
| Sandbox / audit logs | `logs/` |

On Linux AppImage, the install directory is the parent of `$APPIMAGE`.

### Secrets

Connection passwords remain in the **OS keyring** (`flutter_secure_storage` /
libsecret / Credential Manager / Keychain). Portable mode does **not** move
secrets into `QueryaData` in v1.

## Tauri client parity (#2106)

The `apps/tauri` client honours the same contract. ONE resolver —
[`apps/tauri/src-tauri/src/portable.rs`](../apps/tauri/src-tauri/src/portable.rs)
(the `AppDataRoot` parity) — feeds every data path instead of each caller
re-deriving it:

- **When portable:** `QUERYA_PORTABLE=1` (also `true` / `yes` / `on`), a
  `.portable` or `portable.txt` marker next to the binary (AppImage: next to
  the `.AppImage` file, resolved through `$APPIMAGE`), or an existing
  `QueryaData/` folder — the same detection shape and truthy words as the
  Flutter client.
- **Where data lives (portable):** `QueryaData/` next to the binary —
  `querya_desktop/querya.db` (profiles), `themes/`, `extensions/`. Passwords
  stay in the OS keyring either way.
- **Where data lives (normal):** profiles in OS application-support
  (`dirs::data_dir` + `querya_desktop/querya.db`); themes and extensions in
  `~/.querya/themes` / `~/.querya/extensions` (the Tauri client's home-data
  convention — Flutter's app-support layout differs).
- **Badge:** the About dialog shows a `PORTABLE` badge + "Portable Mode
  Active" line when portable (Flutter badge parity; the state comes from the
  `portable_info` command).

## Bundle / application IDs

| Platform | ID |
|----------|----|
| Linux (`APPLICATION_ID`) | `com.queryahub.querya_desktop` |
| macOS (bundle id) | `com.queryahub.queryaDesktop` |
| Windows (Company / Product) | `QueryaHub` / `Querya Desktop` |

Legacy `com.example.*` support directories are migrated once into the new paths
(see `AppDataRoot.migrateLegacySupportIfNeeded`).

## Related code

- `lib/core/storage/app_data_root.dart` — portable detection, support-dir redirect, id migration
- `apps/tauri/src-tauri/src/portable.rs` — the Tauri parity resolver (#2106): env / marker / sidecar detection + `data_directory()`
- Updater packaging context: `lib/core/updater/installers/update_install_context.dart`
- Release workflow: `.github/workflows/release.yml`

## Linux distro packages

All installable Linux formats reuse the same Flutter `build/linux/x64/release/bundle`
payload as the portable zip and AppImage.

| Format | Build script | Install |
|--------|--------------|---------|
| `.deb` | [`scripts/linux/build_deb.sh`](../scripts/linux/build_deb.sh) | `sudo apt install ./Querya-Desktop-{ver}-linux.deb` |
| `.rpm` | [`scripts/linux/build_rpm.sh`](../scripts/linux/build_rpm.sh) | `sudo dnf install ./Querya-Desktop-{ver}-linux.rpm` |
| Flatpak | [`scripts/linux/build_flatpak.sh`](../scripts/linux/build_flatpak.sh) | `flatpak install --user ./Querya-Desktop-{ver}-linux.flatpak` |
| AUR | [`packaging/linux/aur/`](../packaging/linux/aur/) | `yay -S querya-desktop` (CI publishes on Release when `AUR_SSH_PRIVATE_KEY` is set) |

**Runtime dependencies (deb/rpm):** GTK 3, libsecret, GLib; app indicator recommended for tray.

### Betas on package channels (decision, #1495)

**Betas are GitHub-only.** A pre-release (`X.Y.Z-beta.N`) is published as a GitHub pre-release with its zip, AppImage, `.deb`, `.rpm`, `.flatpak` and Windows / macOS builds, and it **does not** reach AUR, the APT / DNF repository or Flathub: the Release workflow skips those jobs for it (#1492), so package users keep Stable. Someone who wants a beta on a package install downloads the zip or AppImage from the release page. The final `X.Y.Z` then reaches everyone, and a beta `.deb` / `.rpm` is versioned `X.Y.Z~beta.N` so that it upgrades to the final package (#1494).

A separate beta line per package system (an APT `beta` component and a DNF `querya-beta` repository from `publish_package_repo.sh`, an AUR `querya-desktop-beta` package that conflicts with `querya-desktop`, a Flatpak `beta` branch) is **not** built. Revisit it when there is demand; `publish_package_repo.sh` would need a parameter for the component that never touches the stable index from a beta tag, and the Flatpak branch waits for the Flathub submission.

### Updater policy

| Install type | In-app updater |
|--------------|----------------|
| Portable zip / AppImage | Downloads matching release asset (zip or AppImage) |
| `.deb` / `.rpm` | Use **apt** / **dnf** (or distro equivalent); in-app install is not offered |
| Flatpak | Use **`flatpak update`** (`FLATPAK_ID` / managed runtime — see `update_install_context.dart`) |
| Snap | Use **`snap refresh`** when/if a Snap build ships |

### Flatpak sandbox notes

The bundled Flatpak grants network, home, and D-Bus access to the freedesktop
secrets service (libsecret). Some database setups (Unix sockets outside `$HOME`,
custom TLS stores) may need extra permissions, e.g.:

```bash
flatpak override --user com.queryahub.querya_desktop --filesystem=/var/run/postgresql:ro
```

Flathub submission uses [`packaging/linux/flatpak/com.queryahub.querya_desktop.flathub.yml`](../packaging/linux/flatpak/com.queryahub.querya_desktop.flathub.yml) (downloads release zip with checksum), while local build script uses [`packaging/linux/flatpak/com.queryahub.querya_desktop.yml`](../packaging/linux/flatpak/com.queryahub.querya_desktop.yml).

## APT and DNF repository (`repo.querya.app`)

The Release workflow job `publish-linux-repo` runs
[`scripts/linux/publish_package_repo.sh`](../scripts/linux/publish_package_repo.sh)
after the GitHub Release is created. It adds the new `.deb` / `.rpm` to the
`gh-pages` branch of `QueryaHub/repo`, regenerates the APT indexes
(`apt-ftparchive`, signed `InRelease` / `Release.gpg`) and the DNF metadata
(`createrepo_c`, signed packages and `repomd.xml.asc`). Older versions stay in
the pool, so users can pin them.

The job is skipped while its secrets are not set, like the AUR job.

One-time setup:

1. Create a signing key without a passphrase: `gpg --quick-generate-key "Querya Packages <packages@querya.app>" rsa4096 sign never`.
2. Add repository secrets in `QueryaHub/Querya-Desktop`:
   `PACKAGE_REPO_GPG_PRIVATE_KEY` (`gpg --armor --export-secret-keys <fpr>`) and
   `PACKAGE_REPO_TOKEN` (a token with write access to `QueryaHub/repo`).
3. In `QueryaHub/repo`, serve the `gh-pages` branch with GitHub Pages and set the
   custom domain `repo.querya.app` (DNS `CNAME` to `queryahub.github.io`).
4. Run a release (or re-run `publish-linux-repo`) and check
   `https://repo.querya.app/gpg.key` and `https://repo.querya.app/apt/dists/stable/InRelease`.

Status (December 2026): the script and job are merged; the `QueryaHub/repo`
repository, the `repo.querya.app` domain and the two secrets are still pending,
so `publish-linux-repo` reports "secrets not set; skipping" on every release
(so far). Until the domain resolves, install from the GitHub Release assets;
the commands above work as soon as step 1–3 are done.

Rotating the key means re-running the job and asking users to refresh `gpg.key`.
