# ТЗ Блок C: RPC Protocol Bridge (Транспортный слой)

## 1. Введение и Зона Ответственности
**RPC Bridge (Блок C)** — это изолированный модуль внутри Flutter-приложения, отвечающий за связь с дочерними процессами плагинов. Он скрывает сложность потоков (Streams) и предоставляет ядру удобный асинхронный API (Futures).

**Основные задачи:**
1. Запуск бинарных файлов плагинов (`Process.start`).
2. Сериализация вызовов в стандарт `JSON-RPC 2.0`.
3. Мониторинг "здоровья" дочернего процесса (краши, зависания).

---

## 2. Реализация JSON-RPC 2.0 через Stdio

Связь между Querya Desktop (Flutter) и Плагином происходит локально через стандартные потоки ввода-вывода (Standard I/O). Это безопасно, так как не требует открытия сетевых портов на машине пользователя.

**Технический стек (канон зафиксирован, review D6):** `stream_channel`
для склеивания `process.stdin`/`process.stdout` — и РУКОПИСНЫЙ NDJSON-клиент
(`lib/core/extensions/rpc/json_rpc_stdio_client.dart`), а не `json_rpc_2`.
Tauri-хост (`apps/tauri/src-tauri/src/extensions/rpc.rs`) повторяет тот же
рукописный NDJSON-контракт. `json_rpc_2` — исходный план ТЗ; оба хоста пошли
своим кодом, чтобы держать потоковые лимиты (строка каппается в байтах до
декода) и pending-карту с дедлайнами.

**Пример инициализации:**
```dart
final process = await Process.start(pluginExecutablePath, []);

final channel = StreamChannel(
  process.stdout.transform(utf8.decoder).transform(jsonDocument),
  process.stdin.transform(utf8.encoder),
);

final rpcClient = json_rpc_2.Client(channel);
rpcClient.listen();

// Вызов метода на стороне плагина
final result = await rpcClient.sendRequest('db.connect', credentialsMap);
```

### 2.1. Канон wire-методов (16 sendRequest + панель)

Источник истины — `ExtensionProtocolProfile` (уровни и минимальные версии
хоста) и `ExtensionDriverSession` (вызовы). Хост вызывает плагин; плагин
хост не дёргает (нотификации без `id` — единственное исключение — мёртвы,
см. Блок D §2).

| Метод | Уровень | Назначение |
|-------|---------|------------|
| `system.handshake` | required | рукопожатие: extensionId + protocolVersion |
| `system.shutdown` | required | graceful-остановка |
| `system.ping` | recommended | liveness |
| `system.injectCredentials` | recommended | секреты через stdio (никогда argv/env) |
| `db.connect` | required | открыть соединение |
| `db.disconnect` | required | закрыть соединение |
| `db.query` | required | читающий запрос |
| `db.getSchemaTree` | required | дерево для ленивого раскрытия |
| `db.getCapabilities` | recommended | возможности драйвера |
| `db.getServerStats` | recommended | статистика сервера |
| `db.getTableSchema` | recommended (хост ≥ 0.4.14) | схема колонок таблицы |
| `commands.execute` | recommended (хост ≥ 0.4.16) | палитра-команды вкладки Extensions |
| `db.mutate` | recommended (driver session, #2307 D2) | мутация |
| `db.cancelQuery` | recommended (driver session, #2307 D2) | отмена долгого запроса |
| `db.expandTreeNode` | recommended (driver session, #2307 D2) | ленивое раскрытие узла (историч. `fetchTreeChildren`) |
| `db.getObjectMetadata` | recommended (driver session, #2307 D2) | метаданные объекта |
| `panel.get` | — (SDUI) | SDUI-дескриптор панели (hello-panel) |

Имена из ТЗ (`fetchTreeChildren`, `executeSql`, `getConnectionSchema`,
`extension.getConnectionForm`, `extension.getTreeSchema`) — исторические;
сопоставление — в extension-system-tz.md §4.

#### Payload-контракты двух «плавающих» методов (D-add2 / D-add4)

- **`commands.execute`** (`extension_command_sync.dart`) — запрос
  `{id, commandId, connectionId}`: `id` дублирует `commandId` ради
  legacy-плагинов, `connectionId` выбирает сессию, в которой команда
  выполняется. Ответ — результат действия самой команды (или пустой
  результат); ошибка маппится в `JsonRpcException`.
- **`db.mutate`** (`extension_driver_session.dart`) — запрос
  `{connectionId, database, schema?, tableName, mutations}`, где
  `mutations` — список мутаций строк (`{type: insert|update|delete, …}`:
  `where` для delete/update, значения — для insert/update). Ответ — карта
  драйвера; хост требует `affectedRows: int` (представление бросает
  `StateError`, если драйвер не вернул счётчик), иначе фолбэк
  `{'success': true, 'affectedRows': mutations.length}`.

---

## 3. Обработка Ошибок и Жизненный Цикл Процесса (Watchdog)

Так как плагины (особенно сторонние драйверы БД) могут падать из-за ошибок в работе с сетью или памятью, Блок C обязан быть отказоустойчивым.

1. **Отслеживание `process.exitCode`:** При неожиданном завершении процесса (код != 0), RPC Bridge должен корректно закрыть все активные Future (выбросить `PluginCrashedException`), чтобы UI приложения не "завис" в бесконечном ожидании загрузки.
2. **Ping / Healthcheck:** RPC Bridge должен периодически (например, раз в минуту) отправлять запрос `system.ping`. Если ответа нет более 10 секунд — процесс считается зависшим (Deadlock).
3. **Graceful Shutdown:** При удалении подключения в приложении или закрытии самого Querya Desktop, ядро отправляет `system.shutdown`. Плагин обязан корректно закрыть все TCP-соединения с БД и завершить работу. Если процесс не умер через 3 секунды, вызывается `process.kill()`.

---

## 5. Лимиты полезной нагрузки (NDJSON)

Каждый ответ — **одна JSON-строка** на `stdout` (newline-delimited). Хост (`JsonRpcStdioClient`) применяет:

| Лимит | Значение по умолчанию | Поведение |
|-------|----------------------|-----------|
| Макс. длина одной строки ответа | **32 MiB** UTF-8 | Fail closed: `JsonRpcPayloadTooLargeException`, все pending RPC завершаются ошибкой |
| Декод больших строк | **> 64 KiB** | `jsonDecode` уходит в isolate |

Для `db.query` хост всегда передаёт `params.limit` (Preferences → Max rows in results), чтобы драйвер обрезал результат **до** сериализации. Драйверы обязаны уважать `limit`.

Чанкованный / бинарный framing для очень больших выборок — follow-up; до него bound + `limit` обязательны.

### Реализация в Tauri-хосте (#2295)

`JsonRpcStdioClient` (apps/tauri/src-tauri/src/extensions/rpc.rs) повторяет контракт:

- **Кап строки** считается в байтах **до** декода поверх потокового чтения чанками по 64 KiB: строка не буферизуется целиком до проверки, переполнение fail-closed (все pending RPC завершаются ошибкой), текст ошибки в форме Flutter'ного `JsonRpcPayloadTooLargeException` («JSON-RPC line is N bytes (max 33554432)…»).
- **Декод больших строк** (> 64 KiB) уходит в `tokio::task::spawn_blocking` — Rust-эквивалент isolate из таблицы выше.
- **Backpressure** на tokio-стороне неотъемлемая: ребёнок видит полный pipe между чанками, каждая строка декодится и диспатчится до следующего чтения; явная пауза Flutter на 256 строк / 16 MiB существует потому, что Dart буферизует собственный stream, — в Rust-порту она не нужна.

**Таймауты — выровнены (#2375):** Tauri-хост держал `DEFAULT_TIMEOUT` = 10 s, Flutter — **30 s** (`lib/core/extensions/rpc/json_rpc_stdio_client.dart`); первый настоящий драйвер убрал причину расходжения — `db.query` против большой ClickHouse-таблицы легитимно живёт дольше 10 s — поэтому дефолт Tauri-хоста выровнен на 30 s (`rpc.rs`). Отдельные фазы: handshake **15 s**, shutdown **5 s** (`host.rs`). Манифест может переопределить таймаут своих вызовов через `sandbox.permissions.resources.timeout_seconds` (кламп 3600 s) — #2376; длинные операции по-прежнему проходят через `send_request_timeout`.
