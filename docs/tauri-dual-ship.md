# Dual-ship: Flutter + Tauri в одном репозитории

Как сосуществуют релизы двух клиентов: теги, GitHub Releases, пакетные репозитории, апдейтер и подпись.
Смежные рантайм-доки: [tags-and-releases.md](tags-and-releases.md) (Flutter-теги и каналы) · [release-checklist.md](release-checklist.md) · [apps/tauri/README.md](../apps/tauri/README.md) (сборка) · эпик [#1843](https://github.com/QueryaHub/Querya-Desktop/issues/1843).

## Два клиента — один репозиторий

| | Flutter (основной) | Tauri 2 + Vue 3 (параллельный) |
|---|---|---|
| Код | корень репо (`lib/`) | `apps/tauri/` |
| Ветки | `dev` → `main` | `epic/tauri-migration` → `dev` после go/no-go SQLite-слайса |
| Identifier / bundle id | `com.queryahub.querya_desktop` | `com.queryahub.querya-tauri` |
| Версия | `pubspec.yaml`; автобамп patch/build при merge в `main` (`version-bump.yml`) | `apps/tauri/src-tauri/Cargo.toml` + `apps/tauri/package.json` + `tauri.conf.json`; скрипт `scripts/release/prepare_tauri.sh` (+ msi `wix.version` для пре-релизов; version-bump трогает только pubspec и AUR PKGBUILD) |
| CI | `ci.yml`, `release.yml`, `aur-publish.yml` | `tauri-ci.yml` — path-filtered по `apps/tauri/**`, Flutter-джобы на epic-ветки не запускает |

## Теги и GitHub Releases

- **Flutter:** `X.Y.Z`, `vX.Y.Z`, беты `X.Y.Z-beta.N` — см. [tags-and-releases.md](tags-and-releases.md).
- **Tauri (план):** `querya-tauri-vX.Y.Z` — отдельный тег-стрим, своя версия в `Cargo.toml`.
- **Ловушка.** Фильтр `tags: ['*.*.*', 'v*']` в `release.yml` и `ci.yml` матчит **любой** тег с двумя точками — включая `querya-tauri-v0.1.0`. Пока нет `tauri-release.yml`, на каждую job в `release.yml` (и джобы `ci.yml`, которые вешаны на теги) вешается guard:

  ```yaml
  if: ${{ !startsWith(github.ref, 'refs/tags/querya-tauri') }}
  ```

- Tauri-релизы создаёт workflow [`tauri-release.yml`](../.github/workflows/tauri-release.yml): pnpm + `tauri build` по платформам, minisign-подпись updater-артефактов (secret `TAURI_SIGNING_PRIVATE_KEY`), GitHub Release + манифесты апдейтера (скрипт [`gen_tauri_manifest.sh`](../scripts/release/gen_tauri_manifest.sh)). Версию поднимает [`prepare_tauri.sh`](../scripts/release/prepare_tauri.sh) (триплет Cargo.toml / package.json / tauri.conf.json + msi `wix.version` + `--check`). AUR / APT / DNF / Flathub для Tauri пока не используются — только AppImage, deb, NSIS и MSI.

## Манифест апдейтера

Tauri-updater читает манифест с GitHub Releases: `…/releases/latest/download/querya-tauri-latest.json`; dev-канал — `querya-tauri-latest-dev.json`. Выбор канала — preference `updateChannel` (команда `update_check`, `apps/tauri/src-tauri/src/updates.rs`).

**Ограничение:** `releases/latest` — последний non-prerelease релиз **всего репозитория**. Поэтому выбран вариант **(a)** (#2501):

- **(a)** ✅ прикладывать `querya-tauri-latest.json` (+ `-dev`) к **каждому** релизу обоих потоков — один стабильный URL. Манифесты генерит `tauri-release.yml`; Flutter `release.yml` ре-атачит их с последнего `querya-tauri-v*` релиза (до первого Tauri-релиза — warning, endpoint 404-ит, stub это терпит: About → *Update feed unavailable*);
- **(b)** редирект на своём домене: `https://queryahub.app/updates/tauri/stable.json` — запасной вариант, не реализован.

**Каналы и rc:** endpoints апдейтера — `releases/latest/download/…`, поэтому pre-release (`querya-tauri-vX.Y.Z-beta.N`) намеренно не становится `latest` и его манифесты установлены только со страницы Releases; stable- и dev-каналы разрешают последний published non-prerelease релиз. Отдельный beta-канал потребует tag-pinned endpoint или третьего манифеста (когда dev/beta tag-поток появится).

## Подпись

| | Ключ | Где |
|---|---|---|
| Flutter macOS | Developer ID + notarize | Apple secrets в `release.yml` |
| Tauri updater | minisign (Ed25519) | pubkey — `apps/tauri/src-tauri/tauri.conf.json` → `plugins.updater.pubkey`; приватный — secret `TAURI_SIGNING_PRIVATE_KEY` (репо-secret задан), файл `querya-updater.key` gitignored, живёт на dev-машине — **бэкап: скопировать ключ на второй носитель вне dev-машины** (потеря = новые апдейты не подписать; #2627, tracker #2810) |
| Tauri macOS | signing/notarize | `APPLE_CERTIFICATE`(+`_PASSWORD`) и `APPLE_ID`/`APPLE_PASSWORD`/`APPLE_TEAM_ID` (или API-key flow) — таблица в `apps/tauri/README.md`; wiring — job `package-macos` в `tauri-release.yml` (#2627, трейс #2809; остаток — #2810): пока `APPLE_CERTIFICATE` пуст, бандл unsigned + CI-warning |

Потеря приватного ключа = новые апдейты не подписать (старые установленные версии проверяются pubkey, зашитым в них же).

## Пакеты: сосуществование

| Артефакт | Flutter | Tauri |
|---|---|---|
| `.deb` | `Package: querya-desktop` → `/opt/querya-desktop` + `/usr/bin/querya_desktop` | `Package: querya` → `/usr/bin/querya_desktop_tauri` + sidecars (`querya-mcp`, `querya-ext-*`) |
| `.rpm` | да (`release.yml`) | план — с tauri-release |
| AppImage | да (`scripts/linux/build_appimage.sh`) | да — job `package-linux` в `tauri-ci.yml` |
| macOS `.app` / `.dmg` | signed + notarized (`release.yml`: `MACOS_CERTIFICATE_P12` + notarytool) | app + dmg — job `package-macos`; signing/notarize-секреты в README (#1907) |
| Windows-инсталляторы | Inno Setup `*-windows-setup.exe` (`packaging/windows/querya.iss`) | NSIS `*-setup.exe` + MSI `*.msi` — `tauri.windows.conf.json`, job `package-windows` (#1908); per-user, upgradeCode закреплён |
| Flatpak / Flathub | да (`org.gnome.Platform//48`, `packaging/linux/flatpak/`) | позже |
| AUR | `querya-desktop` | позже |
| APT + DNF репозиторий | `QueryaHub/repo` | позже |
| Portable zip + in-app updater | да | позже (сейчас — AppImage/deb + tauri-plugin-updater) |

Имена не конфликтуют: оба `.deb` ставятся рядом (разные `Package`, бинарники, `.desktop`-файлы, иконки в hicolor).

## Где брать Tauri-артефакты сегодня

1. **Локально:** `cd apps/tauri && pnpm tauri:build:linux` → `target/release/bundle/{appimage,deb}/`.
2. **CI:** jobs `package-linux` (AppImage + deb), `package-windows` (NSIS + MSI) и `package-macos` (app + dmg) в [tauri-ci.yml](../.github/workflows/tauri-ci.yml) — запускаются на push в `epic/tauri-migration`, push тегов `querya-tauri-v*` / `v*` (bundle-proof релизного тега) и вручную (`workflow_dispatch`); артефакты `querya-tauri-{linux,windows,macos}-packages` (retention 14 дней). Linux-job проверяет control-метаданные deb и делает install smoke test.
3. **Формальный релиз** — push тега `querya-tauri-vX.Y.Z` → `tauri-release.yml` (бандлы + minisign + манифесты + GitHub Release; первый тег — `querya-tauri-v0.5.0-3`, 16.12, его набор ассетов и есть целевая форма).

## Связанное

- [#1854](https://github.com/QueryaHub/Querya-Desktop/issues/1854) — epic packaging & dual-ship (Linux ✅ #1906, updater stub ✅ #1909, macOS ✅ #1907, Windows ✅ #1908, этот док ✅ #1910).
- [#1843](https://github.com/QueryaHub/Querya-Desktop/issues/1843) — зонтичный эпик миграции.
- [tags-and-releases.md](tags-and-releases.md) — Flutter-теги, beta-канал, promote/rollback.