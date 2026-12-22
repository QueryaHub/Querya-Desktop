# webkitgtk-6.0 / GTK4 — dependency wave decision (#2640)

Хвост #2639: native-Wayland webview-поток залочен на 60 Hz (p50 17.00 мс), XWayland
обходит лок (p50 8.00 мс, 120 Hz). Лок живёт в GTK3-wayland frame clock
(webkit2gtk-4.1 на GTK 3.24), не в приложении и не в композиторе — Chromium на
native-Wayland даёт те же 120. Фикс 60Hz-лока в рамках итема #2639 не нашёлся;
кандидат — **GTK4-путь = webkitgtk-6.0**. Эта ишью = решение волны зависимостей.

## Решение: **wait**

Wave-upgrade `webkit2gtk-4.1 → webkitgtk-6.0` на released-стеке **невозможен**:
системный пакет доступен везде, но tauri его не экспонирует. До мержа
tauri#14684 штатный путь 120 Hz-кадрового цикла вебвью на native-Wayland-сессии —
**XWayland-fallback** `GDK_BACKEND=x11` (ручка в `probe/perf-start.sh`,
escape-hatch dmabuf — `QUERYA_DMABUF=0` в `main.rs`).

Условие волны (когда мержится tauri#14684): перепрогнать матрицу #2639 —
native Wayland должен дать 120 (p50 ~8 мс) без XWayland-флага.

## Системные пакеты — webkitgtk-6.0 доступен

Посылка ишью «его нет в системных пакетах дистрибутива» устарела: пакет есть
везде (пакет `libwebkitgtk-6.0-4` / dev `libwebkitgtk-6.0-dev`):

| Дистрибутив | Пакет | Версия |
|---|---|---|
| Arch (extra) | `webkitgtk-6.0` | 2.54.2-1 |
| Debian bookworm (stable old) | `libwebkitgtk-6.0-4` | 2.50.6-1~deb12u2 (+bookworm-backports 2.46.1) |
| Debian trixie (stable) | `libwebkitgtk-6.0-4` | 2.54.3-1~deb13u1 |
| Debian sid | `libwebkitgtk-6.0-4` | 2.54.5-1 |
| Ubuntu noble 24.04 (CI-раннер) | `libwebkitgtk-6.0-4` | 2.52.6-0ubuntu0.24.04.1 |
| Ubuntu jammy 22.04 (security pocket) | `libwebkitgtk-6.0-4` | 2.50.4-0ubuntu0.22.04.1 |
| Ubuntu resolute 26.04 | `libwebkitgtk-6.0-4` | 2.52.6-0ubuntu0.26.04.1 |

Блокер — не дистрибутив, а tauri: rig-машина (Arch) держит `webkit2gtk-4.1`
2.52.6 (его линкует текущий бинарь), `webkitgtk-6.0` 2.54.2 в extra есть, но
не используется.

## Tauri-feature — ждём #7335/#12562/#14684

- **wry 0.58.2** (последний на crates.io): `os-webview` → `webkit2gtk` (WebKitGTK
  4.1 API на GTK 3). GTK4-фичи нет.
- gtk3-релейс гексы архивирован (`tauri-apps/gtk3-rs`, 2024) — путь только вперёд.
- Порты в работе (все **open**): tao#1104 (gtk4-rs), wry#1530 (webkitgtk6),
  muda#272, tray-icon#201 → агрегируются в **tauri#14684** «feat(linux): migrate to GTK4
  and WebKitGTK 6.0» (открыт 2025-12-21, REVIEW_REQUIRED, запрошен rebase
  2026-12-05; #7335 и #12562 им закрыты-будут). Последний коммит форка ветки
  #14684 — 2026-01-14 (~11 месяцев позади tauri 2.14), т.е. даже patch-стек на
  форки потребует rebase.
- Ожидаемый эффект подтверждён извне (комментарий riki137 в tauri#7335, 2026-11):
  webkit2gtk-4.1 = 60 fps / worst 17–33 мс; webkitgtk-6.0 +
  `PreferPageRenderingUpdatesNear60FPS` off = **120 fps / 9 мс** — та же сигнатура
  60Hz-лока, что и в матрице #2639.

## Визуальная цена XWayland-fallback

Метод: один release-бинарь, boot-кадры двух бэкендов на одном рабочем столе
(`SKIP_CLICKS=1`, `probe/perf-start.sh`; окно в обеих ячейках 1028×1308
logical), `magick compare` по региону окна (1827×2325 physical):

| Метрика | Значение |
|---|---|
| AE exact | 41 298 px = **0.97%** региона окна |
| AE fuzz 5% | 0.89% |
| RMSE (норм.) | 0.060 |

Разностная карта ([2640-pixdiff.png](screenshots/2640-pixdiff.png), красное =
различия): глифы текста, hairline-бордеры (1px) и иконки — **layout-шифта
нет**, геометрия и раскладка совпадают пиксель-в-пиксель. Цена fallback'а —
растеризация текста (X-путь), а не геометрия/макет. Корробирация: rig-прогон
#2640 на ветке `ZhuchkaTriplesix/refresh-2640-webkitgtk6` (295f760c) — 2.2%
пикселей на своём кропе, та же классификация (glyph AA + hairlines).

Кадры: [native Wayland](screenshots/2640-native-boot.png) ·
[XWayland](screenshots/2640-xwayland-boot.png) ·
[разностная карта](screenshots/2640-pixdiff.png) (3 ≤ 32).

## Что потрогает wave-upgrade PR после мержа #14684

1. `tauri` → released-версия с #14684 (или patch-стек на форки до мержа).
2. `scripts/linux/build_deb.sh`: `Depends: libgtk-3-0` → `libgtk-4-1,
   libwebkitgtk-6.0-4` (попутно: `libwebkit2gtk-4.1-0` в Depends нет и сегодня —
   пред-существующий пробел, закрыть в том же PR).
3. CI (`tauri-ci.yml`): `libwebkit2gtk-4.1-dev` → `libwebkitgtk-6.0-dev`
   (noble содержит оба).
4. Перепрогон матрицы #2639 (`probe/perf-start.sh`): native Wayland → 120 Hz.