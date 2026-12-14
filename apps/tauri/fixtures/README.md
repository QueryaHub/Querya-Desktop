# Fixtures

| File | Purpose |
|------|---------|
| `smoke.db` | SQLite vertical-slice smoke (`users`, `user_emails`) used by Rust `smoke_slice` and manual `pnpm tauri dev` checks |
| `themes/` | Theme fixtures copied 1:1 from the flutter side (`test/fixtures/themes/` — the source of truth); the parser port (#2383) asserts the same fixtures map to the same tokens. Guard: the `fixtures-drift` job in `.github/workflows/tauri-ci.yml` diffs both directories and fails if a copy on either side drifts |
