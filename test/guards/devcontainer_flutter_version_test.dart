import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

/// #1487: the dev container has to build with the Flutter version CI uses,
/// otherwise "works in the container" and "passes in CI" drift apart.
/// #2883: extended from ci.yml to every workflow file — the pin lives in 4
/// workflows, and a red release.yml/macos-build.yml used to surface only at
/// tag time, not on the PR that bumped the pin.
void main() {
  test('all workflows pin the Flutter version of the dev container', () {
    final dockerfile = File('.devcontainer/Dockerfile').readAsStringSync();
    final arg = RegExp(r'^ARG FLUTTER_VERSION=(\S+)$', multiLine: true)
        .firstMatch(dockerfile);
    expect(arg, isNotNull, reason: 'ARG FLUTTER_VERSION= not found');

    final files = Directory('.github/workflows')
        .listSync()
        .whereType<File>()
        .toList()
      ..sort((a, b) => a.path.compareTo(b.path));
    final versionRe = RegExp(r"flutter-version:\s*'([^']+)'");

    // File -> versions found in it. Files without flutter-version are a
    // no-op: the assert is "all found ones are equal", not "every file has".
    final byFile = <String, Set<String>>{};
    for (final file in files) {
      final versions = versionRe
          .allMatches(file.readAsStringSync())
          .map((m) => m.group(1)!)
          .toSet();
      if (versions.isNotEmpty) byFile[file.path] = versions;
    }

    expect(byFile, isNotEmpty, reason: 'no flutter-version in any workflow');
    final all = byFile.values.fold(<String>{}, (s, v) => s..addAll(v));
    expect(
      all,
      {arg!.group(1)},
      reason: 'workflows use $all, .devcontainer/Dockerfile pins '
          '${arg.group(1)}: change them together '
          '(${byFile.entries.map((e) => '${e.key}: ${e.value}').join('; ')})',
    );
  });

  test('docs mention the pinned Flutter version (soft)', () {
    // #2883 optional item: assert the version appears in the prose docs,
    // without pinning exact wording — just "the version is mentioned".
    final dockerfile = File('.devcontainer/Dockerfile').readAsStringSync();
    final version = RegExp(r'^ARG FLUTTER_VERSION=(\S+)$', multiLine: true)
        .firstMatch(dockerfile)!
        .group(1)!;
    for (final path in [
      'docs/getting-started.md',
      'docs/motion-and-high-refresh.md',
    ]) {
      expect(
        File(path).readAsStringSync(),
        contains(version),
        reason: '$path does not mention Flutter $version anymore; '
            'update the doc when the pin moves',
      );
    }
  });
}
