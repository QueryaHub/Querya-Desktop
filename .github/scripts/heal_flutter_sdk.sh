#!/usr/bin/env bash
# Self-heal the persistent Flutter SDK on self-hosted runners.
#
# subosito/flutter-action reuses $RUNNER_TOOL_CACHE/flutter/stable-* without
# re-checking it (its setup.sh finishes in ~1s when bin/flutter exists), and
# the tree survives across jobs — an interrupted unpack once left partial SDKs
# that made `flutter pub get` fail on 7 of 8 runners (run 51564050436:
# missing bin/internal/shared.sh, packages/flutter_tools or .git). Removing
# the tree here lets the action download a fresh one.
#
# No-op on GitHub-hosted runners, where RUNNER_TOOL_CACHE starts empty.
set -euo pipefail

: "${RUNNER_TOOL_CACHE:?RUNNER_TOOL_CACHE is not set}"

for root in "$RUNNER_TOOL_CACHE"/flutter/stable-*; do
  [ -d "$root" ] || continue
  if [ ! -x "$root/flutter/bin/flutter" ] ||
     [ ! -f "$root/flutter/bin/internal/shared.sh" ] ||
     [ ! -d "$root/flutter/packages/flutter_tools" ] ||
     [ ! -e "$root/flutter/.git/HEAD" ]; then
    echo "::warning::corrupted Flutter SDK at $root — removing so the action re-downloads"
    rm -rf "$root"
  fi
done