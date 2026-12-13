import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

/// #2370: the dev container's Tauri pins have to match tauri-ci.yml —
/// otherwise "works in the container" and "passes in CI" drift apart the
/// same way the Flutter pins do (see devcontainer_flutter_version_test.dart).
/// The rust floor is the mirror case: CI floats `dtolnay/rust-toolchain@
/// stable`, so the image installs `--default-toolchain stable` and the
/// floor lives in apps/tauri/src-tauri/Cargo.toml — nothing bakes it here.
void main() {
  final dockerfile = File('.devcontainer/Dockerfile').readAsStringSync();
  final ci = File('.github/workflows/tauri-ci.yml').readAsStringSync();
  final cargo = File('apps/tauri/src-tauri/Cargo.toml').readAsStringSync();

  test('the dev container pins the Node major of tauri-ci.yml', () {
    final arg = RegExp(r'^ARG NODE_MAJOR=(\d+)$', multiLine: true)
        .firstMatch(dockerfile);
    expect(arg, isNotNull, reason: 'ARG NODE_MAJOR= not found');

    final ciNode = RegExp(r'node-version:\s*"(\d+)').firstMatch(ci);
    expect(ciNode, isNotNull, reason: 'no node-version in tauri-ci.yml');

    expect(
      ciNode!.group(1),
      arg!.group(1),
      reason: 'tauri-ci.yml uses node ${ciNode.group(1)}, the Dockerfile '
          'pins ${arg.group(1)}: change them together',
    );
  });

  test('the dev container pins the pnpm major of tauri-ci.yml', () {
    final arg = RegExp(r'^ARG PNPM_MAJOR=(\d+)$', multiLine: true)
        .firstMatch(dockerfile);
    expect(arg, isNotNull, reason: 'ARG PNPM_MAJOR= not found');

    final ciPnpm = RegExp(
      r'pnpm/action-setup@v\d+\s*\n\s+with:\s*\n\s+version:\s*(\d+)',
      multiLine: true,
    ).allMatches(ci).map((m) => m.group(1)!).toSet();
    expect(ciPnpm, isNotEmpty, reason: 'no pnpm version in tauri-ci.yml');

    expect(
      ciPnpm,
      {arg!.group(1)},
      reason: 'tauri-ci.yml uses pnpm $ciPnpm, the Dockerfile pins '
          '${arg.group(1)}: change them together',
    );
  });

  test('the rust floor lives in Cargo.toml and the image tracks stable', () {
    final rustVersion =
        RegExp(r'^rust-version\s*=\s*"([\d.]+)"', multiLine: true)
            .firstMatch(cargo);
    expect(
      rustVersion,
      isNotNull,
      reason: 'apps/tauri/src-tauri/Cargo.toml has no rust-version — the '
          'floor the dev container relies on must exist',
    );

    // The image must track CI's floating stable exactly: no baked pin.
    expect(dockerfile, contains('--default-toolchain stable'));
    expect(
      dockerfile,
      isNot(contains('RUST_VERSION=')),
      reason: "a baked rust pin drifts from CI's floating stable toolchain",
    );

    // tauri-ci gates on `cargo clippy -D warnings`, and the rustup minimal
    // profile excludes clippy/rustfmt — the container must request them or
    // the CI gate cannot run inside it (security review round 1 on #2370).
    expect(ci, contains('cargo clippy'),
        reason: 'tauri-ci lost its clippy gate?');
    expect(
      dockerfile,
      matches(RegExp(r'--component\s+[\w,]*clippy[\w,]*')),
      reason: 'the image must carry clippy for CI\'s -D warnings gate',
    );
  });
}
