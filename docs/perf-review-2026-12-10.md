# Performance Review — apps/tauri (Querya Desktop, Tauri 2 + Vue 3) — 2026-12-10

Второй perf-проход после #2041 (все 15 findings ревью 2026-12-06 влиты). На момент аудита: 269 коммитов с прошлого ревью в `apps/tauri`; влита audit-волна PR #2229–#2266.

## Методика

- 5 finder-агентов по зонам: **Rust/IPC** (`src-tauri/src`), **Stores/API** (Pinia stores + api-слой), **Grid/Charts/ERD** (ResultGrid, glide-мост, QuickChart, ErdCanvas, editors), **Shell/Motion** (titlebar, dialogs, theme, motion, glass), **Build/Startup** (vite/Cargo конфиги, dist-анализ, `pnpm build` прогнан офлайн).
- 3 адверсарий-верификатора: каждый finding опровергался по цитируемым file:line; dist-числа пересчитаны (`gzip -c`), бинарник и чанки — из свежего build.
- Итог: **67 findings (65 + 2 микро) → 57 уникальных: 3 high / 22 medium / 32 low**. Вердикты: 0 refuted, 5 adjusted (S1 medium→low, G1 high→medium, G12 double→triple, R5/R6 — правки формулировок, severity те же), 8 дополнений от верификаторов.
- Дедуп: S6≡G1, S8≡G8, S11≡G11 (слияние), G2⊂S5, H1≡B2, H2≡B1, H3≡B4, H8≡B3 (частичное слияние — шрифты).

## Общий вердикт

Rust-ядро и stores-слой — зрелые: batch-стрим без Value-tree (#2043), COW-staging (#2045), generation-токены (#2033), bounded-всё. Потери живут **на границах**: (1) синхронный IPC-мир вокруг async-ядра, (2) boot-граф, который #2048 недокосил, (3) «одна правка → полный rebuild» в grid/charts-консьюмерах. Три high-находки чинят первый кадр и tree-load; остальное — medium под нагрузкой и low-микро.

## High severity (3)

| ID | Зона | Файл | Проблема |
|---|---|---|---|
| B1/H2 | build | `vite.config.ts:36-55`, `dist/index.html:10` | object-form `manualChunks` посадил `__vitePreload`-хелпер в glide-чанк → у entry статическое ребро `import{_ as _t}from"./glide-…js"`; **313 KB (gzip 105 KB) glide-data-grid парсятся на каждом старте** ради одной Promise-функции |
| B2/H1 | build/ui | `src/ui/ConnectionHome.vue:34` | ErdView импортируется статически (в TableObjectView.vue:20 тот же ErdView уже `defineAsyncComponent`) → **vue-flow 247 KB + 119 селекторов `.vue-flow` CSS** в boot-графе; ERD-тап по умолчанию не открыт |
| R1 | rust/IPC | `commands.rs:1064-1210` | Все команды кроме `db_execute_query` — **sync на GTK main thread**: tree load для PG/MySQL = синхронный сетевой round-trip на каждый узел, окно не перерисовывается пока ждём сервер. Свой же код констатирует это в комментарии `commands.rs:1177-1179` (причина #2042) |

Boot-граф сейчас: entry 252 KB + glide 313 KB + vue-flow 247 KB = **813 KB raw JS (gzip 268 KB)** + 82 KB CSS. После B1+B2 → ~252 KB JS + ~70 KB CSS: двукратное уменьшение первого кадра по JS.

## Системные кластеры (верификаторы подтвердили все)

1. **«Синхронные границы вокруг async-ядра»** (R1, R2, R5, R7–R9, R13–R15): ядро tokio/sqlx асинхронное и оптимизированное (#2042/#2043/#2049/#2052), а потери живут ровно на границах — sync-команды, std Mutex guard через весь `block_on`-стрим, per-call construction (connection+thread+env, provider+handle, describe round-trip, полный AST-парс).
2. **«Boot-граф течёт мимо #2048»** (B1, B2, B4/H3): lazy-дисциплина применена к view-чанкам, но statик-импорт ErdView и placement preload-хелпера возвращают 561 KB вендоров в первый кадр; 10 диалогов живут в entry-чанке.
3. **«Полная инвалидация на правку»** (G1/S6, S5/G2, sizeGlideColumns, G9): один коммит ячейки в сортированной таблице стоит effectiveRows O(n) + damage-массив rows×cols + полный re-parse/re-sort + пересчёт ширин — всё по O(rows) на одно изменение.
4. **«Одна грязь → все деревья»** (S2, S3, S4, S9, S10): computed'ы со global-областью инвалидации (весь `byConnection`, весь walk relations) дёргаются keystroke'ом или загрузкой одной ноды. Корневой амплификатор (дополнение верификатора): `loadSubtree` eagerly грузит всю схему при коннекте (`objectTree.ts:204-208`, комментарий C14/C118) — «под нагрузкой» у кластера сразу большая схема.
5. **«Layout-свойства в анимациях»** (H5 zoom, H6 width+фиксированный dt, H7 width без rAF): tree morph осознал это порогом 24 (#2046-культура), slidingPill/sidebar/app-frame — нет; spring с `dt = 1/60` на 120 Hz-дисплее интегрирует вдвое быстрее реального времени.
6. **«Сериализовать → перевезти → распарсить заново»** (R3, R10, R11): full-baseline на apply, Value-tree на каждый mongo-документ, re-parse готового batch-JSON в MCP.
7. **«Полные проходы матрицы в charts»** (G3, G4, G5): stringify всей rows×cols + 3–4 скана + `setOption(…, true)` notMerge на каждый стрим-батч; grid-зона уже научилась сэмплировать (#2044), charts — нет. Плюс staleness: computed трекит только identity массива, а store мутирует rows in-place → чарт показывает снапшот первой оценки.
8. **«Full-viewport фильтры»** (H4, H9, H10): theme cross-fade на `*` (320 мс на каждый узел, `animateThemeChanges` по умолчанию true), scrim-blur на каждый диалог, glass-blur на тайтлбаре — три разных места, где blur/recalc покрывает весь вьюпорт.
9. **«O(n)/O(doc) работа на каждый ивент без каденсинга»** (S7, G8, G9, G11): render() на каждый стрим-батч, два `doc.toString()` на keystroke, localeCompare-sort всех накопленных ключей на каждой странице скана.

## Зона Rust/IPC (15 + 2 микро)

| ID | sev | Файл:строки | Проблема |
|---|---|---|---|
| R1 | high | `commands.rs:1064-1210` | sync-команды на main thread (см. выше) |
| R2 | med | `postgres.rs:53-78`, `mysql.rs:53-78`, `mongo.rs:51-65` | std Mutex guard держится весь срок стрима (`block_on` внутри); пул на 4 соединения не параллелится: UI + MCP сериализуются |
| R3 | med | `staging/ipc.rs:25-56` + `buffer.ts:225-249` | apply шлёт весь baseline (`original_rows: Vec<Vec<String>>` — копия всей таблицы); COW (#2045) починил только effectiveRows на фронте |
| R4 | med | `redis.rs:155-166,171-175,200-204` | read_key = 3 последовательных RTT (каждый со своим mutex-захватом); #2049-пайплайн только у types_and_ttls; HGETALL/SMEMBERS без лимита |
| R5 | med | `sqlite.rs:150-166,284-334` | open+busy_timeout+pragma+spawn watcher-потока на каждый запрос; env-чтение per-query только в sqlite (верификатор: pool читает один раз) |
| R6 | med | `dml.rs:334-336,438-445,528-545,577-637` | аллокационный шторм в generate_plan: normalize/clone/to_string на каждый cell; без PK where-clause строит O(cols·log cols) lookups на строку (+дополнение верификатора: `has_matching_primary_key` dml.rs:565-575 — тот же normalize-шторм на каждый план) |
| R7 | low | `manager.rs:406-452,463-477` | новый `Arc<ObjectTree>` + `clone_handle()` на каждый вызов дерева |
| R8 | low | `postgres_query.rs:46-74`, `mysql_query.rs:42-69` | describe round-trip + unprepared query на каждый запуск |
| R9 | low | `postgres_object_tree.rs:322-373` (+`mysql_object_tree.rs:133-161` — дополнение) | раскрытие колонок гоняет полный describe_relation (correlated subquery про PK на каждую колонку) ради имён колонок |
| R10 | low | `mongo.rs:148-165,326-329` | Value-tree на каждый документ; паттерн #2043 убран только в SQL-стримах |
| R11 | low | `mcp/server.rs:156-165,242-245` | re-parse готового batch-JSON + pretty-print |
| R12 | low | `query.rs:103-108`, `postgres_query.rs:298-299`, `sqlite_query.rs:155-164` | временные String на каждый float/numeric/blob-cell |
| R13 | low | `sql_guard.rs:272-315` | полный AST-парс на каждое выполнение (+повторный parse при чужом диалекте) |
| R14 | low | `mcp/host.rs:236-267`, `ssh_tunnel.rs:322-344` | polling accept-лупы просыпаются каждые 400 мс вечно |
| R15 | low | `lib.rs:103-113` + `profiles/store.rs:283-300` | блокирующий I/O (open+pragma+migrate) до open_main_window |
| М1 | — | `extensions/rpc.rs:55-68` | cap 4 MiB проверяется после буферизации всей строки |
| М2 | — | `commands.rs:1106-1132` | `db_list_tables` shim делает два list_children ради поиска `main` |

## Зона Stores/API + Grid/Charts/ERD (26 → 22 уникальных)

| ID | sev | Файл:строки | Проблема |
|---|---|---|---|
| S1 | low (↓) | `App.vue:315-337` | startup сериализует app_info → hydrate; Promise.all срезал бы один round-trip (верификатор: микро) |
| S2 | med | `objectTree.ts:303-311` + `ConnectionRow.vue:173` | filteredRootsByConnection — один computed на все соединения; re-filter+re-clone всех деревьев при любом изменении фильтра |
| S3 | med | `TreeSearchInput.vue:42-46` + `treeSearch.ts:13-19` | счётчик matched на каждый keystroke обходит всё дерево с toLowerCase на каждой ноде (debounce только у setFilter) |
| S4 | med | `QuickSwitcher.vue:34-78` + `App.vue:388` | QuickSwitcher смонтирован всегда; watch(hits) полносте ходит по relations и строит Hit-объекты на всю реляцию ради slice(0, 50); каждая загрузка ноды инвалидирует |
| S5 | med | `ResultGrid.vue:77-84` + `gridSorting.ts:97-104` | sort-keys заново парсятся для всех строк на каждое staged-изменение (NUMERIC_RE + Date.parse); indices-массив строится даже без сортировки (⊃ G2) |
| G1/S6 | med | `ResultDataEditor.ts:144-158` | damage-массив rows×cols + updateCells при каждой смене identity rows — т.е. на каждый commit правки (дефолт 5k×20 = 100k объектов; 50k×20 = 1M) |
| S7 | low | `queryResult.ts:108-120` + `ResultGrid.vue:144-157` | render() на каждый стрим-батч (256 строк) без rAF-коалесинга |
| S8/G8 | low | `SqlEditor.vue:95-114` + `SqlWorkspace.vue:28-37` | два полных doc.toString() на keystroke + round-trip через computed |
| S9 | low | `objectTree.ts:106-109,261-283` | side-effect inside computed: stateOf пишет ключ в byConnection во время evaluation → инвалидация global-filter |
| S10 | low | `objectTree.ts:64-81` | filterTree спред-клонирует каждый выживший узел на каждый re-filter |
| S11/G11 | low | `RedisBrowserView.vue:51-86,204-220` | loadKeys: 2 последовательных IPC + пересборка Map + localeCompare-sort всех накопленных ключей на каждой странице; нет generation-token (в отличие от selectKey); v-for без виртуализации |
| S12 | low | `preferences.ts:90-97` | deep-watch + JSON.stringify всего состояния на любое изменение pref'а |
| S13 | low | `connections.ts:318-325` и др. | findIndex при наличии byId; ensureLoaded для всех expanded id на toggle |
| G3 | med | `QuickChartView.vue:62-65,139-152` + `chartData.ts:41-62,237-248` | 4 полных прохода матрицы на каждый chart re-run; topN-срез после парсинга всех points; сэмплирования нет |
| G4 | med | `QuickChartView.vue:62,206-212` | computed трекит identity, store мутирует in-place → чарт показывает снапшот первой оценки во время стриминга (staleness) |
| G5 | med | `QuickChartView.vue:191-216` | setOption(notMerge) — полный rebuild ECharts-опции на каждый revision-батч (+recomputeDefaults per-batch — дополнение) |
| G6 | med | `ErdCanvas.vue:22-52` | nodes/edges — глубокие ref; каталог с живым ErdTable внутри прокси; Vue Flow мутирует position во время drag → прокси-чурн на кадр (контраст: shallowRef #2045) |
| G7 | low | `ErdTableNode.vue:11` | chartPalette() (getComputedStyle + 5 getPropertyValue) в setup каждой ноды |
| G9 | low | `ResultGrid.vue:130-138` | ResizeObserver → синхронный render() на каждый тик resize |
| G10 | low | `gridSorting.ts:66-69` | toLowerCase-аллокации на каждое сравнение в mixed-type fall-through |
| G12 | low | `ErdCanvas.vue:34-36,53-54,77` | тройной fitView на загрузку схемы (onNodesInitialized + watch + fit-view-on-init) |
| G13 | low | `QuickChartView.vue:104-109` | Math.max(...pts.map()) — spread на 50k аргументов при topN=all |
| + | — | `ResultDataEditor.ts:193-202` | sizeGlideColumns (useMemo по identity rows) прогоняется заново на каждый staged-commit — дополнение верификатора |
| + | — | `objectTree.ts:204-208` | loadSubtree eagerly грузит всю схему при коннекте — корневой амплификатор tree-кластера (дизайн C14/C118, но стоит переосмыслить) |

## Зона Shell/Motion + Build/Startup (24 → 20 уникальных)

| ID | sev | Файл:строки | Проблема |
|---|---|---|---|
| H1≡B2 | high | `ConnectionHome.vue:34` | static ErdView → vue-flow в boot-граф (см. выше) |
| H2≡B1 | high | `vite.config.ts:36-55` | preload-хелпер в glide-чанке (см. выше) |
| H3≡B4 | med | `App.vue:22-37` | 10 диалогов eagerly; их код в entry-чанке 252 KB; SduiSample/HelloPanel — кандидаты в async первыми |
| H4 | med | `base.css:13-21` + `preferences.ts:39` | theme cross-fade `html.q-theme-anim *` — transition на 6 свойств на каждый узел на 320 мс; animateThemeChanges по умолчанию true |
| H5 | med | `App.vue:436-437` | transition: zoom на .app-frame — layout всей иерархии каждый кадр 320 мс |
| H6 | med | `slidingPill.ts:27-33,82-84` | width-анимация каждый rAF (layout-свойство) + фиксированный dt=1/60 — на 120 Hz пружина доигрывает за половину времени |
| H7 | med | `ConnectionsPanel.vue:187-237` | drag split: pointermove → liveWidth без rAF-throttle; layout сайдбара+воркспейса на каждое событие |
| H8≡B3 | med | `fonts.css:4-42`, `public/fonts/` | Geist — 5 OTF ≈ 654 KB без сжатия (woff2 дал бы −40-50%); нет preload-ссылок (FOUT); Light (300) не используется нигде |
| H9 | low | `TitleBar.vue:111,234` + `glass.css:56-61` | always-on backdrop-filter на titlebar + transition по самому backdrop-filter |
| H10 | low | `glass.css:94-105` + 4 диалога | scrim-blur поверх glass-тайтлбара — два blur-прохода при открытии диалога |
| H11 | low | grep src/ui, src/styles | ноль will-change/contain во всей зоне |
| H12 | low | `CommandPalette.vue:33-38` + `QuickSwitcher.vue:87-92` | mouseenter → selected → nextTick → querySelector + scrollIntoView на каждый хит |
| H13 | low | `main.ts:16` + `App.vue:316` | initTheme() дважды на старте |
| B5 | med | `package.json:33,36,41` | мёртвые deps: umbrella `codemirror`, `marked`, `react-responsive-carousel` — ноль импортов (marked — только строка UI) |
| B6 | med | `Cargo.toml:46-75`, Cargo.lock | 770 пакетов, 3 версии rand; бинарник 31.8 MB stripped; AppImage 117 MB pre-trim — осознанный обмен, но mmap/link/CI-время реальны |
| B7 | low | `src/bin/keyring_probe.rs` | untracked probe-bin компилируется на каждый cargo build |
| B8 | low | `Cargo.toml:14` | crate-type staticlib/cdylib — наследие mobile-шаблона |
| B9 | low | `package.json:37` | material-symbols (13 MB) в dependencies, нужен только subset-скрипту |
| B10 | low | `QuickChartView.vue:11` | оба ECharts-рендерера (Canvas+SVG) в lazy-чанке 580 KB |
| B11 | low | `index.html:5` | vite.svg — иконка вкладки и scaffold-остатки в dist |

## Здоровое (не регрессировать)

- **Rust**: batch-стрим без Value-tree (#2043), redis TYPE+TTL пайплайн (#2049), SQLite stream-handle + WAL + pragmas (#2022/#2052), ERD batched columns + culling (#2047), bounded MCP sessions/messages/caps, stderr-ring с drain-таском.
- **Frontend**: generation-токены везде где гонки реальны (#2033 — конвенция жива, пропуск только у Redis loadKeys), in-place буфер без O(n²) concat, COW staging с lazy baseline (#2045), mount-cap 300 + debounce 150ms в tree (#2046), sampling 40 строк в column widths (#2044), zero утечек listener'ов в stores/api-зоне, v-if у всех оверлеев, global keydown-гарды на месте, motion-токены обнуляют стоимость (blur/scrim), а не только duration.
- **Build**: release-профиль教科书 (fat LTO, codegen-units=1, opt-level=3, panic=abort, strip), минимальные tauri-фичи и 3 плагина, модульный echarts, icon-font subset 5.4 MB → 381 KB woff2, AppImage trim с CI-ассертом (#2051), lean startup (3 invoke до ready, update-check в фоне).

## Пробелы аудита

1. **Нет рантайм-профиля**: все оценки — статические (код + размеры dist). Миллисекунды cold start, edit-commit и tree-filter не замерены; DevTools-протокол (docs/perf-baseline.md) на Tauri-стороне ещё не завёлён.
2. **B-гипотеза не проверена сборкой**: вынос preload-helper'а в свой чанк (function-form manualChunks) — фикс не гонялся.
3. **cargo bloat не запускался**: вклад sqlparser/rmcp/mongodb/russh в 31.8 MB оценён косвенно.
4. **macOS/Windows не измерялись**: только Linux (AppImage/deb); цена backdrop-filter на WebView2/WebKitGTK — без миллисекунд.
5. **MCP nested-runtime starvation** (#2267-класс): block_on с той же 2-worker runtime при 2+ конкурентных MCP-запросах — нужен живой тест, по коду не подтверждено.
6. **Vue Flow internals / glide-data-grid internals** не аудировались (стоимость updateCells оценена по вызывающей стороне).

## Трекер: epic #2271 + 22 children

| Issue | Приоритет | Findings |
|---|---|---|
| #2272 | P1 | B1/H2 — preload-helper в свой чанк |
| #2273 | P1 | B2/H1 — async ErdView в ConnectionHome |
| #2274 | P1 | R1a — async IPC tree/detail-путь |
| #2275 | P2 | R1b — async IPC apply + redis/mongo |
| #2276 | P2 | R2 — pool Mutex через стрим |
| #2277 | P2 | R3 — delta apply snapshot |
| #2278 | P2 | R4 — redis 1-RTT key read + caps |
| #2279 | P2 | R5 — sqlite per-query overhead |
| #2280 | P2 | R6 — dml allocation storm |
| #2281 | P2 | R7+R8 — provider cache + prepared statements |
| #2282 | P2 | R9 — describe_relation → column names (PG+MySQL) |
| #2283 | P2 | G1/S6+S5/G2 — grid damage/sort-keys/widths |
| #2284 | P3 | S7+G9 — rAF coalescing grid |
| #2285 | P2 | G3+G4+G5 — charts sampling/incremental/staleness |
| #2286 | P2 | S2+S3+S4+S9+S10 — tree computeds |
| #2287 | P2 | G6+G7+G12 — ERD shallowRef/palette/fitView |
| #2288 | P2 | H4+H5+H6+H7 — motion/layout-анимации |
| #2289 | P2 | B3/H8 — шрифты woff2+preload |
| #2290 | P3 | B4/H3+B5+B7+B8+B9+B11 — lazy dialogs + cleanup |
| #2291 | P3 | S11/G11 — redis browser |
| #2292 | P3 | R10–R15+M1+M2 — rust micro-sweep |
| #2293 | P3 | G8/S8+S12+S13+G13+H11+H12+H13 — frontend micro-sweep |

## Ожидаемый выигрыш

- **Первый кадр**: 813 KB → ~252 KB boot-JS (B1+B2), + preload-ссылки на шрифты убирают FOUT (H8/B3).
- **Tree load (PG/MySQL)**: sync-freeze на каждый узел уходит (R1); describe_relation → только имена колонок (R9); готовность UI без второго round-trip (S1).
- **Edit-commit в сортированной таблице**: O(rows) damage+sort+widths → точечный invalidate (G1/S6, S5/G2, sizeGlideColumns).
- **Apply на 5000 строк**: мегабайты baseline → delta (R3).
- **Charts во время стриминга**: снапшот → инкрементально (G3+G4+G5).