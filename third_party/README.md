# Vendored packages

## `mysql_client`

Patched `mysql_client` 0.0.27:

- optional `SecurityContext` for client TLS certificates (see
  `dependency_overrides` in `pubspec.yaml`).
- RSA public-key exchange for `caching_sha2_password` full authentication
  over plaintext connections (see
  `third_party/mysql_client/lib/src/mysql_client/rsa_exchange.dart`).

Known limitations:

- the extra-auth-data plugin gate in
  `third_party/mysql_client/lib/src/mysql_client/connection.dart` (~line 256)
  accepts only `caching_sha2_password`, so legacy `sha256_password` accounts
  do not authenticate over TLS or plaintext. This is a known limitation,
  pre-existing rather than a regression of #2405; `caching_sha2_password` has
  been the default auth plugin since MySQL 8.0. Supporting `sha256_password`
  would be a one-line fix to that gate if it is ever needed.
## `bitsdojo_window_windows`

Vendored `bitsdojo_window_windows` 0.1.6 (upstream dormant since 2023) for a
win32 6 compile port (#2821):

- `package_info_plus >=10.1.0` requires win32 `^6.0.1`, but this plugin's
  pubspec caps win32 at `^5.1.1`, and win32 6.0 made `HWND`/`WPARAM`/`LPARAM`
  typed extension types over `Pointer`/`int` (the native handle still arrives
  as a raw `int` from FFI). Without a port the whole app fails to compile for
  tests/build.
- The port wraps the raw handle/message ints at the win32 call sites via
  `hwndOf`/`wParamOf`/`lParamOf` (`lib/src/window_util.dart`) and adapts the
  three win32 6 API-shape changes it touches: `GetSystemMetricsForDpi` now
  returns `Win32Result<int>` (`.value`), `IsZoomed`/`IsWindowVisible`/
  `GetMonitorInfo` now return `bool` (dropped the `== 1` / `== TRUE`
  comparisons), and `GetSystemMetrics`/`GetSystemMetricsForDpi` take a
  `SYSTEM_METRICS_INDEX`. The vendored pubspec raises win32 to `^6.0.1`.

Shortcut: the port is a compile fix, not a re-test of window behaviour on
Windows; upgrade to a bitsdojo_window release that supports win32 6 when one
ships and drop this override.
- the C++ side's `HeapFree(GetProcessHeap(), ...)` for the dart:ffi-allocated
  action params (`windows/bitsdojo_window.cpp`, `handle_bdw_action`) was
  switched to `free()` — those blocks come from the CRT heap (`calloc` /
  `toNativeUtf16`), so `free()` is the matching deallocator (security review
  of the vendor commit, #2821).
