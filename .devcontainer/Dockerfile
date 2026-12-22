# Querya Desktop dev container: Flutter (pinned to the CI version) + the Linux
# desktop toolchain + the Docker CLI for the database stack.
FROM ubuntu:24.04

# Keep in step with `flutter-version` in .github/workflows/ci.yml
# (test/guards/devcontainer_flutter_version_test.dart fails when they differ).
ARG FLUTTER_VERSION=3.47.7

ENV DEBIAN_FRONTEND=noninteractive \
    FLUTTER_HOME=/opt/flutter \
    PUB_CACHE=/root/.pub-cache
ENV PATH=/opt/flutter/bin:/opt/flutter/bin/cache/dart-sdk/bin:/root/.pub-cache/bin:$PATH

# Linux desktop toolchain + libs the app links against; bubblewrap for the
# extension sandbox tests; socat to forward localhost ports to the databases.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential clang cmake ninja-build pkg-config libgtk-3-dev \
      libsecret-1-dev libsqlite3-dev liblzma-dev libglu1-mesa xvfb \
      git curl unzip xz-utils zip ca-certificates bubblewrap socat \
 && rm -rf /var/lib/apt/lists/*

# Flutter at the pinned tag (the cirruslabs image registry has no 3.47.x tag).
RUN git config --system --add safe.directory /opt/flutter \
 && git clone --depth 1 --branch "${FLUTTER_VERSION}" \
      https://github.com/flutter/flutter.git /opt/flutter \
 && flutter config --no-analytics --enable-linux-desktop \
 && flutter precache --linux

# Docker CLI so the dev stack (docker/docker-compose.yml) can be started from inside the container.
COPY --from=docker:27-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker:27-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose

# --- Tauri track (apps/tauri) -------------------------------------------------
# Node + pnpm at the tauri-ci.yml pins and rustup tracking its stable
# toolchain. test/guards/devcontainer_tauri_version_test.dart fails when the
# node/pnpm pins drift from .github/workflows/tauri-ci.yml. The rust floor
# (1.85) lives in apps/tauri/src-tauri/Cargo.toml — nothing bakes it here, so
# the image tracks CI's floating stable like dtolnay/rust-toolchain@stable.
ARG NODE_MAJOR=22
ARG PNPM_MAJOR=10

# The setup script is fetched to a file, not piped into bash: a pipe hides
# curl's failure (bash on empty input exits 0) and the build would silently
# fall back to Ubuntu's older nodejs. The version assert at the end makes a
# wrong-major install fail the image, not a developer's terminal later.
RUN apt-get update \
 && apt-get install -y --no-install-recommends gpg \
 && curl --proto '=https' --tlsv1.2 -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" -o /tmp/nodesource.sh \
 && bash /tmp/nodesource.sh \
 && rm -f /tmp/nodesource.sh \
 && apt-get install -y --no-install-recommends nodejs \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g "pnpm@${PNPM_MAJOR}" \
 && node --version | grep -q "^v${NODE_MAJOR}\."

# RUSTUP_HOME/CARGO_HOME under /opt: the registry cache survives in the image
# layer; a workspace target volume is the documented speed tweak (docs).
# clippy+rustfmt are NOT in the minimal profile — tauri-ci gates on
# `cargo clippy -D warnings`, so the container must carry them (the guard
# test asserts the component flag survives).
ENV RUSTUP_HOME=/opt/rustup \
    CARGO_HOME=/opt/cargo
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
    | sh -s -- -y --no-modify-path --profile minimal \
        --component clippy,rustfmt --default-toolchain stable
ENV PATH=/opt/cargo/bin:$PATH

# The tauri-ci.yml apt set minus what the Flutter block already installs
# (build-essential, curl, pkg-config). Plus the L2 headless-smoke runtime the
# tauri scripts need: xdotool (window detection), ImageMagick (screenshots),
# sqlite3 (--seed-sql) and fonts (screenshots render tofu without them).
# xvfb, bubblewrap, socat and the Docker CLI come from the blocks above.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      wget file libxdo-dev libssl-dev libwebkit2gtk-4.1-dev \
      libayatana-appindicator3-dev librsvg2-dev patchelf \
      xdotool imagemagick sqlite3 fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/*

ENV DISPLAY=:99
