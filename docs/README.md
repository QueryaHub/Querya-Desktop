# Documentation

Index of Querya Desktop documentation, grouped by audience.

## For users

- [Getting started](getting-started.md) — prerequisites, install, first run.
- [User guide](user-guide.md) — connections, preferences, driver manager.
- [Security / local data](security.md) — where metadata and secrets are stored.
- [MCP server](mcp-server.md) — let Claude Desktop, Cursor, VS Code and other AI clients read shared connections (read-only).
- [Testing extensions in CI](extension-testing.md) — `querya-ext-tester`, release binaries and the GitHub Action.
- [Extension manifest](extension-manifest.md) — every field of `manifest.json`, the sandbox policy, what checks it, and how the manifest format is versioned (`manifestVersion`).
- [Extension registry](extension-registry.md) — from an author's machine to the Marketplace: the template, test databases, the registry's CI and index, and how it follows Querya releases.
- [Authoring extensions for the Tauri host](extension-tauri-authoring.md) — the wire-method surface, the manifest contract and the spawn expectations on the Tauri port.

## For contributors

- [Contributing](../CONTRIBUTING.md) — workflow, CI, pre-PR checklist.
- [Dev container and local databases](dev-containers.md) — open the dev container, start the database stack, connect Querya, run the tests.
- [Architecture](architecture.md) — `lib/` layout and module responsibilities.
- [Daily-review issue template](daily-review-issue-template.md) — #2879: шаблон ишью security-обзора (ключ = заголовок, file:line, evidence в репо).
- [Theme system](theme.md) — runtime theming and VS Code theme tokens.
- [UI Kit](ui-kit.md) — shared widgets, design tokens and guard tests.
- [Theme import](theme-import.md) — supported `colors` keys and merge behavior.
- [Custom theme JSON](theme-custom-json.md) — `querya.theme.v1` schema and fallback rules.
- [Performance baseline](perf-baseline.md) — per-milestone DevTools checklist.
- [GTK4 / webkitgtk-6.0 decision](tauri-gtk4-decision.md) — #2640: dependency-wave decision (wait for tauri#14684), XWayland-fallback as the native-Wayland 120 Hz path.

## For release managers

- [Tags and releases](tags-and-releases.md) — tag/release policy.
- [Release checklist](release-checklist.md) — step-by-step release flow.
- [Self-hosted CI runners](ci-runners.md) — where tests and analysis run, the fork rule, the `CI_RUNS_ON` switch.
- [macOS signing](macos-signing.md) — signing and notarization track.

## Planning

- [Roadmap](roadmap.md) — current direction and follow-ups.
- [Planned 0.4.3](planned-0.4.3.md) — shipped theme follow-ups (TP-F1–TP-F4).
- [Planned 0.4.4](planned-0.4.4.md) — UI motion polish and high refresh rate.
- [Motion and high refresh rate](motion-and-high-refresh.md) — 0.4.4 research, audit, and per-platform Hz design.
- [Custom theme parser requirements](scheme-parcer.md) — JSON theme format and scaling spec.
- [Theme parser implementation plan](theme-parser-implementation-tasks.md) — task breakdown and architecture.
- [Theme parser GitHub issues](theme-parser-github-issues.md) — issue templates for epic #96–#125.
- [Marketplace extensions spec](market-tech.md) — extensions manager and marketplace integration.
- [UI Parity & Command Palette GitHub issues](ui-parity-and-command-palette-issues.md) — issue templates for UI consistency, status bar, and command palette.

## Archive

Historical design notes and one-off spikes, kept for context but no longer
maintained — see [`archive/`](archive/):

- [Repository audit (#91)](archive/AUDIT.md)
- [Editor package spike (#48)](archive/editor-spike-report.md)
- [`code_forge` + LSP evaluation (#52)](archive/code-forge-evaluation.md)
- [Theme research (RU)](archive/research_theme.md)
- [MySQL implementation plan](archive/mysql-implementation-plan.md)
