# lekalo-typescript

Языковой адаптер [Lekalo](https://github.com/ichinya/lekalo) для TypeScript/JavaScript (Node): понимание исходников, типов и символов, observed-scan, bindings и native gates.

- Протокол к ядру — `lekalo.target/v1` process/JSON protocol. Реализация и сборка находятся здесь; ядро использует внешний checkout по точному commit для интеграционных проверок.
- Hono, Drizzle и Zod подключены как зависимости из отдельных репозиториев. Это legacy compiler-backed adapter; отдельный `lekalo/runtime/v1` уже выбирает декларативные rules по конфигурации. Перенос всей семантики observed scan/generate и произвольных legacy провайдеров остаётся задачей [ichinya/lekalo#241](https://github.com/ichinya/lekalo/issues/241).
- Общий план отделения — [ichinya/lekalo#241](https://github.com/ichinya/lekalo/issues/241).

## Исходники и самостоятельная сборка

`adapters/node-typescript/` — runtime, compiler client, языковые генераторы и тесты. Реализации Hono, Drizzle и Zod принадлежат `lekalo-typescript-hono`, `lekalo-typescript-drizzle` и `lekalo-typescript-zod`. Файл `package-lock.json` закрепляет их Git-коммиты. Пример дескриптора PostgreSQL находится в `adapters/node-typescript/test/postgres-extension.mjs`. Сборка включает зависимости в распространяемый runtime. Их тесты и framework fixtures находятся в репозиториях владельцев. `tests/fixtures/` и `docs/` содержат публичные данные для самостоятельных проверок; соседний checkout ядра не используется.

```sh
npm ci --prefix adapters/node-typescript --ignore-scripts --no-audit --no-fund
node adapters/node-typescript/provision-compiler.mjs
node adapters/node-typescript/build.mjs --check
node --test --test-concurrency=1 adapters/node-typescript/test/*.test.mjs
```

Lifecycle scripts намеренно запрещены: зависимости устанавливаются только с `--ignore-scripts`. Сканирование использует закреплённый native compiler; версия языка, версия runtime-пакета и версия хостового Node различаются. Runtime snapshot удалён из ядра; его development lock закрепляет внешний checkout. В legacy compiler-backed bundle регистрация провайдеров задана сборкой; независимый выбор data-only rules относится к отдельному portable runtime ниже.

GitHub Actions запускает [проверки пакета](.github/workflows/ci.yml) для pull request и изменений в `main`.

## Проверка поведения планировщика

Из корня хоста Lekalo после `lekalo-external-tool --provision` выполните

```sh
node tests/external/lekalo-typescript/scripts/test-observed-baseline.mjs
```

Команда берёт адаптер и тестовый порт из этого пакета. Она сверяет
контрольные суммы, запускает шесть общих сценариев через `node --test`
и сравнивает каждую запись с эталоном хоста. Расхождение завершает
проверку с ошибкой. Эталон остаётся без изменений. Эту же команду
запускает пилот Laravel и Vue.

## Проверка AI lint

В подготовленной копии хоста с собранным CLI и закреплённым компилятором
запустите проверку коллектора. Node.js исполняет адаптер, а Rust проверяет
протокол и сравнивает результаты с эталоном.

```sh
cargo run --locked --manifest-path scripts/contracts/Cargo.toml --bin protocol-schema-tool -- ai-lint-adapter node-typescript node --check
```

Проверка включает имя файла `src/Service.ts` с сохранением регистра,
подтверждение привязок и ограничение в 32 позиции. Для обновления
эталона используйте `--write-goldens` вместо `--check` и проверьте
изменения перед переносом в пакет.

## Инструменты Node и архивный скан TaskHub

Каталог описывает уже установленный физический набор Vitest, TypeScript и Vite.
Скрипт читает версии, размеры и хеши файлов. Rust-хост повторно проверяет
каталог при планировании выполнения.

```sh
node scripts/create-node-tool-catalog.mjs /physical/tool-store/node_modules > native-tools.json
```

Исторический скан TaskHub закреплён в ядре. Для воспроизведения нужны bundle и
контрольный JSON из ревизии ядра `96abbf9d`. Источники синтетического проекта
скрипт берёт из `host-tests/tests/fixtures/pilot/taskhub`.

```sh
node scripts/gen-taskhub-scan.mjs --adapter /path/to/archived/adapter.mjs --check /path/to/taskhub.scan.v0_2_16.json
```

Без `--check` результат выводится в stdout. `--output` сохраняет результат в
новый файл. Закреплённая версия сканера сохраняет исходные хеши и ревизию
опубликованной записи.

Экран Vue и клиент TypeScript хранятся в `tests/fixtures/php-laravel/routes/ui/`.
При подготовке тестов ядро добавляет в `ui/generated/` клиент из `lekalo-go`.
В подготовленном хосте Laravel и Vue команда
`node tests/external/lekalo-typescript/scripts/test-planner-ui.mjs` проверяет
проекцию экрана, шаблон Vue, клиент TypeScript и сборку Go. Проверка
использует временную копию экрана. Зависимости через `NODE_PATH` задаёт
[процесс сборки Laravel](https://github.com/ichinya/lekalo-php-laravel/blob/main/.github/workflows/host.yml).

Для сравнения с Laratesto команда `run-planner-scenarios.mjs` возвращает
JSON с отчётами `node:test` до и после имитации потери события.
Для HTTP-проверок `reference-node-probe.mjs` запускает тест смены даты
и отдельный сервер с изменённой записью фокуса. Обе команды вызывает PHP
из корня подготовленного хоста.

Проверки Node-проектов находятся в `host-tests/`. В [host CI](.github/workflows/host.yml)
эта папка накладывается на закреплённый checkout ядра по `host-test-paths.json`.
CI проверяет реальный SDK MCP, установку расширения AI Factory, adoption,
managed и передачу владения. Выполнение native gates проверяется на Windows,
а на Linux и macOS проверяется планирование.

Для локального повтора в подготовленном checkout ядра сохраните переменную
`LEKALO_EXTERNAL_TOOLS` из шага подготовки SDK. Она связывает пакет
`lekalo-typescript` с проверяемой ревизией. Следующие команды добавляют
её рендерер `managed/node-typescript` к нативным сервисам хоста.

```sh
LEKALO_SERVICES="$(lekalo-external-tool --service-environment --with-packages)"
export LEKALO_SERVICES
node scripts/test-managed-cli.mjs
node scripts/test-ownership-transitions.mjs
```

## Распознавание проектов для `init --adopt`

`crates/discovery` владеет языковыми правилами обнаружения, перенесёнными из
`lekalo-core/src/init/detect.rs`. Эта небольшая Rust-библиотека принимает
байты/значения; обход каталогов, no-follow чтение, проверка путей и ограничения
остаются в хосте. Команды build/test являются предложениями и не исполняются.

```sh
cargo test --locked --manifest-path crates/discovery/Cargo.toml
```

Ядро вызывает самостоятельный процесс `lekalo-typescript-discovery` по `lekalo/runtime/v1`; копий и Cargo-зависимости на этот пакет в ядре нет. Формат существующего adoption receipt сохраняется.

## Установка discovery-сервиса

```sh
cargo install --locked --path crates/discovery --root /your/tools
```

Добавьте `/your/tools/bin` в `PATH`. В `lekalo.yaml` используйте блочный YAML. Если раздел `services` уже есть, добавьте в него `discovery/typescript`.

```yaml
schema: lekalo/runtime-config/v1
services:
  discovery/typescript:
    command:
      - lekalo-typescript-discovery
```

Выполните `lekalo runtime lock` и `lekalo runtime check`. Сервис поддерживает `describe`, `discovery.describe` и `discovery.inspect`. Он получает входные файлы как данные и не читает проект. [Контракт сервиса](https://github.com/ichinya/lekalo/blob/main/docs/external-services.md). Сборка сервиса использует `debug=0`, `incremental=false`.

## Portable runtime

Select `gh/ichinya/lekalo-typescript` as a component runtime and run `lekalo runtime lock`. Node runs the pinned WebAssembly grammar. The `source.declarations/v1` result lists syntactic declarations with path, kind and name. Rule-specific `source.matches/v1` bindings under `lekalo-typescript.queries/v1` map each check ID to a Tree-sitter query. Syntax errors produce incomplete evidence. Grammar from tree-sitter-typescript 0.23.2 (see `runtime/LICENSE.grammar`).

### Independent framework rules (portable check)

The manifest-only runtime installs its pinned parser library, not the legacy
compiler bundle or npm framework packages. Select data-only rules separately;
no package code or scripts are executed. For the 1.3.9 integration fixture:

```json
{
  "schema": "lekalo/runtime-config/v1",
  "components": {
    "app": {
      "path": "src",
      "runtime": "path:/absolute/path/to/lekalo-typescript",
      "rules": [
        "gh/ichinya/lekalo-typescript-hono#36576dbde5bad8fc5f4e05d41eb8b8520754f20c",
        "gh/ichinya/lekalo-typescript-zod#229fc7321a7290ef39d10ed23f9955fae9e1d591",
        "gh/ichinya/lekalo-typescript-drizzle#9e10e2948dfc5ab1a6575cea8fe58f0cb2e44c88"
      ]
    }
  }
}
```

Run `lekalo runtime lock`, review the pins and run `lekalo runtime check`.
Use `rules: []` for a neutral component without framework checks (select a
`source.declarations/v1` rule for declaration evidence), or
select only the rules needed by the component. Each capability uses exactly one explicitly selected, compatible binding
provider. Pure portable policy packs can consume that provider's facts; missing,
malformed or conflicting providers produce partial evidence. The standard packs cover a bounded direct Hono router (`app.ts`,
`index.ts`, `src/index.ts`), exported `z.object` calls and exported direct
`pgTable` calls, not arbitrary dynamic factories, routing or schema semantics.
A positive check is not full compiler-backed observed scan/generate parity.
Legacy `lekalo.target/v1` and its build-time package selection are retained.
The portable integration test stages only files declared in the four manifests;
it checks neutral, individual and combined selection and rejects missing facts.

Install the expression generator with `cargo install --locked --path crates/expressions`. Add `expressions/node` to the `services` section of `lekalo.yaml`. A minimal configuration looks like this.

```yaml
schema: lekalo/runtime-config/v1
services:
  expressions/node:
    command:
      - lekalo-expressions-node
```

Run `lekalo runtime lock` and `lekalo runtime check`, then run `lekalo expressions render FILE --target node`.

### Managed planner renderer

Select the runtime package for the managed target in `lekalo.yaml`. The same package can also be the runtime of a source component.

```json
{
  "schema": "lekalo/runtime-config/v1",
  "components": {},
  "services": {
    "managed/node-typescript": "gh/ichinya/lekalo-typescript"
  }
}
```

A local package uses `path:/absolute/path/to/lekalo-typescript`. To select the standalone renderer executable, use the following configuration and replace its script path with the installed location.

```json
{
  "schema": "lekalo/runtime-config/v1",
  "components": {},
  "services": {
    "managed/node-typescript": {
      "command": ["node", "/opt/lekalo-typescript/runtime/managed-render.cjs"]
    }
  }
}
```

Run `lekalo runtime lock --project .` before planning. The service renders the implementation and behavioral test from the reviewed Model projections. It returns the exported function name in `nativeSymbol` for ownership verification. The host verifies the plan, writes artifacts on apply, and retains the rollback data.

The managed service inspects pinned JS, JSX, TS and TSX source using its bundled Babel parser. Both inspections consume the staged `lekalo-source` file after checking its SHA-256 pin. `managed.inspectBinding` checks a named export against its local function declaration or callable initializer. Re-exporting a symbol from another file requires evidence outside those pinned bytes and is refused. `managed.inspectAdapter` reads lifecycle operations and protocol negotiation from the adapter entry. `managed.nativeSymbol` maps a semantic name such as `planner.complete_task` to `completeTask`. All three operations work with the standalone renderer file.

To rebuild the renderer from `adapters/node-typescript/src/managed-render.cjs`, install the locked build dependencies with `npm ci --prefix adapters/node-typescript --ignore-scripts` and run `node adapters/node-typescript/build-managed.mjs`. Add `--check` to verify the committed artifact.
