# Dev container and local test databases

How to open Querya Desktop in the repository's dev container, start the local
database stack, connect Querya to it and run the tests. For the plain
(non-container) workflow see [CONTRIBUTING.md](../CONTRIBUTING.md); for the
list of seeded data see the header of [`docker/docker-compose.yml`](../docker/docker-compose.yml).

## What is in the box

| File | What it does |
|------|--------------|
| [`.devcontainer/devcontainer.json`](../.devcontainer/devcontainer.json) | The dev container definition: build, features, post-create / post-start commands, forwarded ports, VS Code extensions, host requirements (4 CPUs, 8 GB). |
| [`.devcontainer/Dockerfile`](../.devcontainer/Dockerfile) | Ubuntu 24.04 with Flutter pinned to the version CI uses (`ARG FLUTTER_VERSION`, checked against all `.github/workflows/*.yml` by a guard test), the Linux desktop toolchain (clang, cmake, ninja, GTK 3, libsecret, SQLite headers, Xvfb), `bubblewrap` for the extension sandbox tests, `socat`, and the Docker CLI with the Compose plugin. **Tauri track layer:** Node 22 + pnpm 10 (the `tauri-ci.yml` pins, checked by `devcontainer_tauri_version_test.dart`), rustup stable (the CI toolchain; the 1.85 floor lives in `apps/tauri/src-tauri/Cargo.toml`), the webkit2gtk-4.1/GTK apt set, and the headless-smoke runtime (xdotool, ImageMagick, sqlite3, fonts). `DISPLAY` is `:99`. |
| [`scripts/dev/devcontainer_start.sh`](../scripts/dev/devcontainer_start.sh) | Runs on every start: brings the stack up, waits for the databases to be healthy, joins the stack's network and forwards `localhost:<port>` to the services. |
| [`docker/docker-compose.yml`](../docker/docker-compose.yml) | The database stack (project `querya-dev`): PostgreSQL 16, MySQL 8.4, Redis 7, MongoDB 7, ClickHouse 24.8 and a seeded SQLite file. |

The image is also published to GitHub Packages as
`ghcr.io/queryahub/querya-devcontainer` (`:latest` and `:flutter-<version>`) by the
[Dev container image](../.github/workflows/devcontainer-image.yml) workflow, rebuilt when the
Dockerfile changes and weekly for security updates. `devcontainer.json` uses it as a layer
cache (`build.cacheFrom`), so the first build pulls the toolchain layers instead of compiling
them; if the package is unreachable the build simply falls back to building from the Dockerfile.

When the container is created it runs `flutter config --enable-linux-desktop`,
`flutter pub get` and `pnpm install --frozen-lockfile` (apps/tauri); every time
it starts it runs
[`scripts/dev/devcontainer_start.sh`](../scripts/dev/devcontainer_start.sh): it brings the
stack up, waits (up to `QUERYA_STACK_TIMEOUT`, 180 s) for PostgreSQL, MySQL, Redis, MongoDB
and ClickHouse to be healthy, prints which are not, and does not fail the container start
when Docker is unreachable.

## Open the dev container

### VS Code

1. Install Docker and the **Dev Containers** extension.
2. Open the repository folder and run **Dev Containers: Reopen in Container**.
3. Wait for the first build (the Flutter image is large) and for
   `flutter pub get` to finish.

### Command line

```bash
npm i -g @devcontainers/cli            # once
devcontainer up --workspace-folder .
devcontainer exec --workspace-folder . bash
```

### GitHub Codespaces

Codespaces reads the same definition; `hostRequirements` ask for a 4-core / 8 GB machine.

## The database stack

The container uses **docker-outside-of-docker**: the Docker CLI inside it talks
to the **host's** daemon, so the databases are ordinary containers on your host,
next to the dev container, not inside it.

```bash
cd docker
cp .env.example .env            # optional: change host ports if they are taken
docker compose up -d            # start (the dev container does this on start)
docker compose ps               # health: wait for "healthy"
docker compose logs -f mysql    # follow one service
docker compose down             # stop, keep data
docker compose down -v          # stop and wipe volumes: init scripts run again
```

| Service | Host port | Database / user / password | Seeded with |
|---------|-----------|----------------------------|-------------|
| PostgreSQL | 5432 | `querya` / `querya` / `querya` | schema `shop.*`, database `analytics`, an all-types table |
| MySQL | 3306 | `querya` / `querya` / `querya` | `shop` tables, database `analytics`, an all-types table |
| Redis | 6379 | no auth | keys `querya:*` (seeded by `redis-seed`) |
| MongoDB | 27017 | `querya` / `querya`, auth source `admin` | collections `users`, `products`, `orders`, `types_showcase` |
| ClickHouse | 8123 (HTTP), 9000 (native) | `querya` / `querya` / `querya` | `customers`, `products`, `orders`, `order_lines`, `events`, `all_clickhouse_types` |
| SQLite | file `docker/sqlite/data/querya.db` | none | `users`, `products`, `orders` |

The init scripts run only on the first start of a volume; use `down -v` to
re-seed.

## Connect Querya to the stack

### From the host

Run Querya on the host (or `flutter run -d linux` there) and use `localhost` and
the ports above.

### From inside the dev container

The databases run on the host's daemon next to the dev container, so nothing
listens on the container's own loopback. The start script therefore does two
things for you:

- joins the container to the stack's network (`querya-dev_default`), so the
  service names `postgres`, `mysql`, `redis`, `mongo`, `clickhouse` (and
  `mysql-live`) resolve, with the container-side ports 5432, 3306, 6379, 27017,
  8123 / 9000;
- forwards `127.0.0.1:<port>` to those services with `socat`, so `localhost` and
  the usual ports work too (`psql -h localhost -U querya querya`,
  `redis-cli -h localhost ping`, the connection form with `localhost`). A port
  something already listens on is left alone.

The forwards live as long as the container does; after `docker compose down` /
`up` re-run `bash scripts/dev/devcontainer_start.sh`. If you start the
container with host networking, `localhost` already reaches the published ports
and nothing is forwarded.

On Docker Desktop `host.docker.internal` with the host ports works as well.

### Per database

| Database | In Querya |
|----------|-----------|
| PostgreSQL | Host, port 5432, database `querya`, user and password `querya`. Schemas `shop` and `analytics` show up in the tree. |
| MySQL | The user authenticates with `caching_sha2_password` (MySQL 8.4). The client completes the full-auth RSA public-key exchange over plaintext (#2269) — the **Use SSL/TLS** tick is no longer required for the dev stack. |
| Redis | Host, port 6379, no password. |
| MongoDB | Host, port 27017, user and password `querya`, **authentication database `admin`**. A URL works too: `mongodb://querya:querya@HOST:27017/querya?authSource=admin`. |
| SQLite | Pick `docker/sqlite/data/querya.db` with *Browse…* (the file is `chmod 666`). In the container, the path is inside the workspace. |
| ClickHouse | No built-in driver: it is the target for testing **extension drivers** (HTTP 8123 / native 9000). Install a ClickHouse extension from the Driver Manager or a local `.zip` / `.qext`. |

The **Demo Playground** (a bundled SQLite database) needs none of this.

## Headless modes

"Headless" means no display and no window. There are three levels, each one
command and each runnable in a container or on a CI runner
(tracked in [#1487](https://github.com/QueryaHub/Querya-Desktop/issues/1487));
L2 has a Tauri twin (`tauri_headless_app.sh`) for the Tauri track.

| Level | What | Command |
|-------|------|---------|
| L0 | unit, widget, e2e and guard tests | `flutter test --exclude-tags=golden` |
| L1 | an extension against a real database, no GUI | `querya-ext-tester ./ext --connect '{...}' --sandbox` (see *Testing an extension*) |
| L2 | the real app under a virtual display, in portable mode | `scripts/dev/headless_app.sh` |
| L2 (Tauri) | the Tauri app's release binary under a virtual display | `scripts/dev/tauri_headless_app.sh` |
| L2 + MCP | the same, with the MCP server on and a client reading a fixture through `querya-mcp` | `scripts/dev/headless_mcp_check.sh --mcp PATH` |
| L2 + MCP (Tauri) | the Tauri app's release binary with the MCP server auto-started (`QUERYA_HEADLESS_MCP=1`) and a client reading a fixture through the `querya-mcp` shim | `scripts/dev/tauri_headless_mcp_check.sh --mcp PATH` |

What each level needs from the database stack (start only that, by service name):

| Level | Containers |
|-------|------------|
| L0 | none; the live MySQL test needs `docker compose --profile live-tests up -d --wait mysql-live` |
| L1 | the database the extension talks to, e.g. `docker compose up -d --wait postgres` (or `clickhouse`, `redis`, `mongo`) |
| L2, L2 (Tauri), L2 + MCP, L2 + MCP (Tauri) | none: the fixture is a throw-away SQLite file |

L1 needs a tester built from 0.4.19 or newer: older ones exited 0 whatever the
result.

### L2: `scripts/dev/headless_app.sh`

Starts Xvfb on a free display, runs a **copy** of a built bundle with
`QUERYA_PORTABLE=1` (so its `QueryaData` is a throw-away profile and the bundle
stays untouched), waits for the window, keeps watching for a few seconds, and
stops everything.

```bash
flutter build linux --release                  # or --debug
scripts/dev/headless_app.sh                    # picks build/linux/x64/release/bundle
scripts/dev/headless_app.sh --bundle path/to/bundle --screenshot out/shot.png --log out/app.log
```

Exit code 0: the app started, showed a window and stayed up; 1: it died or no
window appeared (the last lines of its output are printed); 2: a missing bundle
or tool. It needs `xvfb`, plus `xdotool` or `xwininfo` to see the window and
ImageMagick (`import`) for `--screenshot`; all of them are in the CI job below,
the dev container image has Xvfb.

The [Headless smoke (L2)](../.github/workflows/headless-smoke.yml) workflow builds
the Linux bundle and runs the script (on changes to it, weekly, and on demand),
keeping the screenshot and the log as an artifact.

Two more options let a script drive the running app:

- `--seed-sql FILE` applies SQL to the profile database (`querya.db`). The app
  starts once to create and migrate it, is stopped, `sqlite3` applies the file,
  and the app starts again. Use the same `app_settings` keys and tables the UI
  writes, so a test needs no code in the app.
- `--run COMMAND` runs a command once the window is up and keeps the app alive
  meanwhile; its exit code becomes the script's. The command gets
  `QUERYA_MCP_ENDPOINT` (this run's own endpoint file, so no other instance can
  answer), `QUERYA_HEADLESS_DB` and `QUERYA_HEADLESS_DATA`.

### L2 (Tauri): `scripts/dev/tauri_headless_app.sh`

The Tauri twin of L2: starts Xvfb on a free display and runs the **release
binary** built by `cargo build --release` — `querya_desktop_tauri` plus the
`querya-mcp`, `querya-ext-echo` and `querya-ext-hello-panel` sidecars, which
the runtime resolves as siblings in `apps/tauri/src-tauri/target/release`.
This proves the webkit2gtk/GTK runtime of the built app, the layer
tauri-ci.yml never exercises. There is no portable mode: the data dir is
throw-away via `XDG_DATA_HOME` / `XDG_RUNTIME_DIR` / `XDG_CACHE_HOME` pointed
into the run's work dir (the profile database lands in
`{data}/querya_desktop/querya.db`).

```bash
# in apps/tauri/src-tauri — --features custom-protocol embeds the frontend
# and switches the webview off the dev server (a bare cargo build keeps the
# dev cfg and opens the devUrl, which nothing serves here).
cargo build --release --features custom-protocol
scripts/dev/tauri_headless_app.sh          # picks target/release
scripts/dev/tauri_headless_app.sh --binary DIR --screenshot out/shot.png --log out/app.log
```

The options mirror `headless_app.sh`: `--binary DIR` (`--bundle DIR` is the
same thing), `--screenshot FILE`, `--wait SECONDS` (default 60),
`--keep SECONDS`, `--log FILE`, `--keep-data`, `--seed-sql FILE` and
`--run COMMAND` (which gets `QUERYA_MCP_ENDPOINT`, `QUERYA_HEADLESS_DB` and
`QUERYA_HEADLESS_DATA`). Exit codes: 0 the app started, showed a window and
stayed up (and `--run` succeeded); 1 it died or no window appeared in time
(the last 40 lines of its output are printed); 2 a missing binary or tool. It
needs the same tools as L2 — `xvfb`, `xdotool` or `xwininfo`, ImageMagick
(`import`), `sqlite3` for `--seed-sql` — plus the webkit2gtk-4.1 runtime libs.
Under a bare Xvfb the script sets `WEBKIT_DISABLE_DMABUF_RENDERER=1`; should
the window come up blank anyway, `WEBKIT_DISABLE_COMPOSITING_MODE=1` and/or
`LIBGL_ALWAYS_SOFTWARE=1` are the documented fallbacks (tauri#15936). That
pin is the app's escape hatch too: since #2692 `main.rs` defaults to the
DMABUF-ON renderer (the path that paints the modal bokeh) and the raster
path is opt-in via `QUERYA_DMABUF=0`; `QUERYA_DMABUF=1` overrides an
inherited `WEBKIT_DISABLE_DMABUF_RENDERER` pin, and the chosen path is
echoed on stderr at startup.

The [Tauri headless smoke (L2)](../.github/workflows/tauri-headless-smoke.yml)
workflow builds the release binary and runs the script (on changes to it or
`apps/tauri/src-tauri/**`, weekly on Wednesdays, and on demand), keeping the
screenshot and the log as an artifact.

It runs the **raw release binary**, not the AppImage/deb: a container has no
fuse2/mount handling, and bundling itself is already proven by tauri-ci's
`package-linux`. A future bundle-level smoke can `dpkg -x` the deb (or extract
the AppImage) and point `--binary` at the extracted directory — the sidecars
must sit beside `querya_desktop_tauri` either way.

### L2 + MCP: `scripts/dev/headless_mcp_check.sh`

```bash
dart compile exe packages/querya_mcp_bridge/bin/querya_mcp.dart -o build/querya-mcp
scripts/dev/headless_mcp_check.sh --mcp build/querya-mcp --bundle build/linux/x64/release/bundle
```

It creates a fixture SQLite database with two connections, turns the MCP server
on and shares only one of them (the same settings keys the Preferences page
writes), starts the app under Xvfb and runs `scripts/dev/mcp_stdio_check.py`: a
small MCP client that talks to the real `querya-mcp` and checks `initialize`,
`tools/list`, that only the shared connection is listed, the table, its columns
and data, that a `DELETE` is refused and changes nothing, and that the unshared
connection is refused. It needs `sqlite3` and `python3` besides what L2 needs.
The same step runs in the Headless smoke workflow.

A window under Xvfb is all the MCP server needs, so there is no separate
"headless Querya" mode: `querya-mcp` still needs a running Desktop, and the
virtual display provides it.

### L2 + MCP (Tauri): `scripts/dev/tauri_headless_mcp_check.sh`

```bash
# in apps/tauri/src-tauri — the shim is the build's own querya-mcp bin
cargo build --release --features custom-protocol
scripts/dev/tauri_headless_mcp_check.sh \
  --mcp apps/tauri/src-tauri/target/release/querya-mcp \
  --binary apps/tauri/src-tauri/target/release
```

The Tauri twin of `headless_mcp_check.sh` (#2372), with the same fixture, the
same checks (`mcp_stdio_check.py`, matching a connection by name or id) and
the same 0/1/2 exit codes. Two Tauri-side pieces make it work:

- **Env-gated auto-start** (`QUERYA_HEADLESS_MCP=1`, read in the tauri
  setup): the app starts its in-process MCP host — the endpoint file is
  written before any client connects — and connects the shared fixture
  connections itself. There is no Preferences toggle in a headless run, and
  the gate is unset on a normal startup, so nothing else changes.
- **A seed in the Tauri profile-store schema**: the connections table uses
  TEXT ids and `driver`/`path` columns, and the fixture SQL creates the
  `app_settings` table the auto-start hook reads (`mcp_read_connection_ids`
  is the sharing list — Flutter `McpAccessStore` parity). The app's own
  migrations do not create `app_settings`; without it nothing is shared.

The MCP step runs in the [Tauri headless smoke
workflow](../.github/workflows/tauri-headless-smoke.yml) after the plain L2
step, keeping `mcp-app.log` next to the screenshot.

## Run the app in the container

The container has no display of its own. Two ways:

- **Headless smoke:** start a virtual display and run the app, or just run the
  tests.

  ```bash
  Xvfb :99 -screen 0 1280x800x24 &   # DISPLAY=:99 is already set
  flutter run -d linux
  ```

- **See the window on a Linux host** (not part of the repository's
  configuration, add it to your own `devcontainer.json` if you want it):

  ```jsonc
  "mounts": ["source=/tmp/.X11-unix,target=/tmp/.X11-unix,type=bind"],
  "containerEnv": { "DISPLAY": "${localEnv:DISPLAY}" }
  ```

  plus `xhost +local:` on the host. Wayland-only hosts need XWayland.

For day-to-day UI work running Querya on the host is simpler; the container is
best for builds, tests and the database stack.

## The Tauri track (apps/tauri)

The image carries the Tauri toolchain too: Node 22 + pnpm 10 (the
`tauri-ci.yml` pins — a guard test fails when they drift), rustup stable (the
CI toolchain) and the webkit2gtk-4.1/GTK libraries the app links against. The
database stack serves both clients unchanged.

```bash
cd apps/tauri
Xvfb :99 -screen 0 1280x800x24 &   # DISPLAY=:99 is already set
pnpm tauri dev                     # vite serves the devUrl on 1420 (forwarded)
```

- Port **1420** is the vite dev server (`tauri.conf.json`'s devUrl); port
  **1421** is the HMR websocket, only used with `TAURI_DEV_HOST`.
- `WEBKIT_DISABLE_DMABUF_RENDERER=1` is set in `remoteEnv` — the webkit
  blank-window fix under Xvfb (tauri#15936). A blank window anyway? Add
  `WEBKIT_DISABLE_COMPOSITING_MODE=1`, then `LIBGL_ALWAYS_SOFTWARE=1`, to the
  same `remoteEnv`.
- The secret store is the OS keyring (Secret Service): a container without
  dbus cannot reach it — `QUERYA_SKIP_KEYRING=1` skips the keyring live test,
  the way CI runs it.
- Build scripts: `apps/tauri/pnpm-workspace.yaml` carries BOTH keys until the
  pnpm 11 migration — `onlyBuiltDependencies` (pnpm 10, the CI pin this image
  uses) and `allowBuilds` (pnpm 11). A dependency that needs a build script
  goes into both; then `pnpm install` is silent and the approved set is
  committed, not container-local.
- Cargo writes to `apps/tauri/src-tauri/target` inside the workspace. For fast
  rebuilds across container recreations, mount it as a named volume
  (`"mounts": ["source=querya-tauri-target,target=/workspaces/Querya-Desktop/apps/tauri/src-tauri/target,type=volume"]`);
  the same trick works for `CARGO_HOME` (`/opt/cargo`) and the pnpm store.
- Seeing the tauri window on a Linux host works the same way as for Flutter
  (X11 socket mount + `xhost +local:`, above).

## Run the tests

CI is the source of truth; the same commands work in the container.

```bash
flutter pub get
flutter test --exclude-tags=golden                       # everything CI runs
scripts/ci/test_sections.sh list                         # core-data, core-extensions, ...
flutter test --exclude-tags=golden \
  $(scripts/ci/test_sections.sh paths features-workspace) # one section
flutter test test/e2e                                    # scenario tests
scripts/ci/test_sections.sh check                        # every test is in a section
```

- **No database server is needed** for the suite: widget and e2e tests start the
  app on an isolated data directory, an empty `LocalDb` and in-memory secrets
  ([`test/e2e/README.md`](../test/e2e/README.md)).
- **Goldens** are tagged `golden` and excluded in CI; run them only when you
  change the UI they cover.
- **Extension sandbox tests** need `bubblewrap` (installed in the image) and
  unprivileged user namespaces; without them they skip. Inside a container they
  may still skip because nested namespaces are restricted (run it with
  `--security-opt seccomp=unconfined` or add `"runArgs": ["--privileged"]` to
  your own `devcontainer.json` if you need them locally): CI runs them on a VM.
- **Analysis:** `flutter analyze`; CI runs it on every PR.

### The live MySQL test

`test/core/database/stream_take_drain_test.dart` talks to a real MySQL on
`127.0.0.1` and **skips** when there is none or when it cannot log in (CI
sets `MYSQL_REQUIRE_LIVE=1` for the gated runs — a silently skipped live
test would make the gate vacuous). It reads `MYSQL_PORT` (default 3306),
`MYSQL_USER`, `MYSQL_PASSWORD` and `MYSQL_DATABASE` (defaults `querya`) and
connects **without TLS**: the stack's MySQL 8.4 (`caching_sha2_password`)
makes the client complete the full-auth RSA
public-key exchange over plaintext (#2269). The `live-tests` compose profile starts the pair CI proves —
MySQL 8.0 on own ports: 3307 `mysql-live` with the caching_sha2 default
(the RSA full-auth path), 3308 `mysql-live-plain` with `mysql_native_password`
(the plaintext counterpart, what the pre-#2269 container proved):

```bash
cd docker
docker compose --profile live-tests up -d --wait mysql-live mysql-live-plain
cd ..
MYSQL_PORT=3307 flutter test test/core/database/stream_take_drain_test.dart  # RSA full auth
MYSQL_PORT=3308 flutter test test/core/database/stream_take_drain_test.dart  # plaintext
```

Inside the dev container the start script forwards `localhost:3307` and
`localhost:3308` when the services are running (re-run the script after
starting the profile).

### Testing an extension

Build and run the tester the way CI does it:

```bash
scripts/ci/build_ext_tester.sh build/ext-tester/querya-ext-tester
build/ext-tester/querya-ext-tester ./my-extension --target-version 0.5.0
```

See [extension-testing.md](extension-testing.md) for the options, reports and
the GitHub Action. The exit code is 0 on success, 1 when a check failed and 2 on
a usage error.

## For extension authors

You do not need this repository to write a database-driver extension. Start from
[QueryaHub/extension-template](https://github.com/QueryaHub/extension-template)
(a Rust driver with a dev container, a test database and CI). The pieces it uses:

- the **Dev Container Feature** `ghcr.io/queryahub/features/querya-ext-tester`
  installs `querya-ext-tester` from a release, checked against `SHA256SUMS.txt`
  (see [extension-testing.md](extension-testing.md#dev-container-feature));
- **test database images** `ghcr.io/queryahub/querya-testdb-{postgres,mysql,mongo,clickhouse,redis}:<version>`
  are the `docker/<db>` seeds baked into the official images, no bind mounts.
  Built from `docker/<db>/Dockerfile.testdb`; a new `Dockerfile.testdb` adds a
  database to the build by itself.

The whole path from the template to the Marketplace is in
[extension-registry.md](extension-registry.md); running an extension on the
Tauri host is [extension-tauri-authoring.md](extension-tauri-authoring.md).

## Known gaps

- **The registry has one record** (`queryahub.clickhouse-driver`) — the
  Marketplace tab fills in as authors add records (see
  [extension-registry.md](extension-registry.md)).

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| `Docker is not reachable from the container` on start | Check that the host daemon runs and the `docker-outside-of-docker` feature is installed, then `bash scripts/dev/devcontainer_start.sh`. |
| `not healthy after 180s: ...` on start | A service is still starting or failed: `docker compose -f docker/docker-compose.yml ps` and `logs <service>`; raise `QUERYA_STACK_TIMEOUT` for a slow machine. |
| `port is already allocated` | A local PostgreSQL / MySQL / Redis uses the port. Set another one in `docker/.env` (`POSTGRES_PORT`, `MYSQL_PORT`, ...). |
| Connection refused to `localhost` from inside the container | The forwards are started by the start script: run `bash scripts/dev/devcontainer_start.sh` again (after a `docker compose down` / `up`), or use the service names (`postgres`, `mysql`, ...). |
| MySQL: connection refused or *requires a secure connection* | A TLS-enabled profile (the **Use SSL/TLS** tick or `ssl-mode`) found a server without SSL. The plaintext `caching_sha2_password` full auth needs no TLS since #2269's RSA exchange — untick TLS, enable TLS on the server, or switch the user to `mysql_native_password`. |
| MySQL: *Server does not support SSL connection* | The #2269 escalation found a server without TLS: `caching_sha2_password` (MySQL 8.4) full auth needs a secure channel — enable TLS on the server or switch the user to `mysql_native_password`. |
| MongoDB: authentication failed | The authentication database is `admin`, not `querya`. |
| Seeds missing or outdated | `docker compose down -v && docker compose up -d`. |
| MySQL / MongoDB / ClickHouse show `starting` for a while | They have a start period of 30–40 s; wait for `healthy`. |
| `flutter test` hangs or is slow in the container | Give Docker at least 4 CPUs and 8 GB, and run one section at a time. |
| `pnpm tauri dev` shows a blank window in the container | `WEBKIT_DISABLE_DMABUF_RENDERER=1` is already in `remoteEnv`; add `WEBKIT_DISABLE_COMPOSITING_MODE=1`, then `LIBGL_ALWAYS_SOFTWARE=1`. |
| `pnpm install` in apps/tauri warns about ignored build scripts | The workspace yaml must carry the dependency in BOTH keys — `onlyBuiltDependencies` (pnpm 10) and `allowBuilds` (pnpm 11); add it to both. |
| The keyring live test fails without dbus | No Secret Service in the container: `QUERYA_SKIP_KEYRING=1` skips it (the CI pattern). |
