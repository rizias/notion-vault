# @rizias/notion-vault

[English](README.md) | **Русский**

<img src="docs/assets/icon.svg" width="72" height="72" alt="Notion Vault" align="left" />

[![GitHub: rizias/notion-vault](https://img.shields.io/badge/github-rizias%2Fnotion--vault-181717?logo=github)](https://github.com/rizias/notion-vault)
[![Node.js >= 22.18.0](https://img.shields.io/badge/node-%3E%3D22.18.0-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Platform: Windows | macOS | Linux](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-0078D4)](#установка-и-быстрый-старт)
[![Notion: Read-Only](https://img.shields.io/badge/Notion-Read--Only-000000?logo=notion&logoColor=white)](#границы-и-ограничения)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Notion Vault** (`notion-vault` / `nvault`) сохраняет выбранные разделы Notion в локальную базу на вашей машине с мгновенным поиском по тексту (выборки быстрее `2 мс`, медиана чтения страницы с маскировкой секретов `~3 мс`, p50 UI `/api/state` и `/api/tree` `< 250 мс` на `5 000` страницах): вы читаете документацию офлайн, а ИИ-агенты работают с заметками проекта без доступа к токенам, секретам и именам сотрудников.

<br clear="left" />

## Оглавление

- [Зачем нужен Notion Vault](#зачем-нужен-notion-vault)
- [Архитектура](#архитектура)
- [Установка и быстрый старт](#установка-и-быстрый-старт)
- [Несколько компаний и профилей](#несколько-компаний-и-профилей)
- [Настройка и переменные окружения](#настройка-и-переменные-окружения)
- [Команды CLI](#команды-cli)
- [Контракт вывода и коды возврата](#контракт-вывода-и-коды-возврата)
- [Скилл для ИИ-агента и спецификации](#скилл-для-ии-агента-и-спецификации)
- [Границы и ограничения](#границы-и-ограничения)

## Зачем нужен Notion Vault

- **Полный офлайн-архив Notion с мгновенным поиском по тексту (выборки `< 2 мс`, медиана очищенного чтения `~3 мс`, офлайн-открытие ссылок Notion).** Режим `all` по умолчанию сохраняет 100% страниц, многотысячные матричные и связанные таблицы, содержимое абсолютно всех карточек и вложенных подстраниц, точные вкладки видов Notion (`Table`, `Board`, `List`, `Calendar`, `Gallery`), формулы `KaTeX`, блоки кода Atom One, ветки комментариев и потоково скачиваемые на диск вложения до `2 ГБ` на файл (для каждого раздела также доступны режимы `smart`, `recent_days` и `table_only`). Вставьте любую ссылку `https://www.notion.so/...` в `Ctrl+K`, откройте `http://127.0.0.1:4321/?url=<ссылка>` или выполните `nvault open <url>`, чтобы сразу перейти к локальной странице, виду `?v=` или блоку `#block`.
- **Изоляция секретов от ИИ на уровне БД (`AgentReadView` вместо сырых MCP-серверов и дампов).** Найденные ключи, пароли и текстовые/JSON-вложения с секретами скрыты от ИИ по умолчанию уже во время первой синхронизации (переключатели доступны прямо на стартовом экране и в Настройках). Человек читает и редактирует полные страницы на `http://127.0.0.1:4321` с 5-вкладочным разделом **Приватность и ИИ** (с мгновенной группировкой дубликатов секретов на таблицах любого размера) и живым переключателем **Глазами ИИ**, а ИИ-агенты читают данные строго через SQLite `{ readOnly: true }` `AgentReadView` (`PRAGMA query_only = ON`) и папку `assets-public/`. Ключи API, пароли внутри `DATABASE_URL`, закрытые страницы и блоки, секретные колонки таблиц, выделенные в тексте фразы, имена сотрудников (`PERSON_01..NN`) и приватные комментарии маскируются внутри процесса до вывода в stdout, возвращая двойные ссылки `localUrl` и `notionUrl` для проверки человеком.
- **Строго read-only по отношению к Notion на уровне архитектуры.** Оба драйвера, `session` (вход в 1 клик через изолированное окно браузера с белым списком из 12 read-only эндпоинтов) и `official-api`, никогда не отправляют мутирующие запросы в Notion. Локальные правки Markdown хранятся в отдельной таблице SQLite с неразрушающим 3-way diff и merge (`base` к `local`, `base` к `remote`, `local` против `remote`) и историей ревизий, а выгрузка в чистый автономный HTML или офлайн-папку с подстраницами (`Сохранить HTML` и `nvault export --format html`) доступна в режиме `original` и в обезличенном режиме `clean` (маски `••••••••` и метки `Участник 1..N` без служебных панелей).
- **Лёгкое приложение на Node.js `>= 22.18.0` без Electron для Windows, macOS и Linux.** Команда `nvault shortcut install` создаёт системные ярлыки без окна консоли (`.lnk`, `.app`, `.desktop`). Профили компаний (`nvault config rename default company-a`, `nvault config bind`) изолируют `credentials.json`, `vault.sqlite`, папки вложений и параллельную фоновую синхронизацию для каждого репозитория.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/ui-board-dark.png" />
  <img src="docs/screenshots/ui-reader-light.png" alt="Локальный ридер и Kanban-доска Notion Vault" width="100%" />
</picture>

<details>
  <summary>Ещё экраны: таблица базы, режим «Глазами ИИ», «Приватность и ИИ», карта синхронизации</summary>
  <p align="center">
    <img src="docs/screenshots/ui-database-table.png" alt="Широкая таблица базы данных с изменением ширины колонок, переносом текста, чипами участников и секретной колонкой" width="49%" />
    <img src="docs/screenshots/ui-ai-view.png" alt="Живой режим Глазами ИИ со строгой маскировкой секретов и PERSON_01 через AgentReadView" width="49%" />
  </p>
  <p align="center">
    <img src="docs/screenshots/ui-privacy-hub.png" alt="Полноэкранный раздел Приватность и ИИ с псевдонимами PERSON_01, алиасами, проверкой тёзок и журналом откатов" width="49%" />
    <img src="docs/screenshots/ui-sync-map.png" alt="Карта синхронизации со статистикой страниц и карточек баз, фазой, скоростью, ETA, расписанием и исключениями веток" width="49%" />
  </p>
</details>

## Архитектура

```mermaid
flowchart LR
  Notion["Notion (Read-Only)\nsession / official-api"] --> Sync["Двухфазная синхронизация\n100% полный архив · Поток 2 ГБ"]
  subgraph Profiles["Профили компаний (~/.notion-vault/profiles/{company}/ + config bind)"]
    Vault["vault.sqlite (FTS5)\n+ assets-public/ и assets-private/"]
    Privacy["Приватность и ИИ\nPERSON_NN · Границы · Фразы · Комментарии"]
    Privacy --> Vault
  end
  Sync --> Vault
  Vault --> WebUI["Локальный веб-UI (127.0.0.1:4321)\nЧтение/Редактор + Глазами ИИ"]
  Vault --> Gate["AgentReadView ({ readOnly: true })\nБез доступа к токенам · Редактор масок"]
  Gate --> CLI["CLI для ИИ-агентов\ntree / search / get / db / asset / diff / export --redacted"]
```

## Установка и быстрый старт

Требуется [Node.js >= 22.18.0](https://nodejs.org/) на Windows, macOS или Linux:

```bash
npm install -g @rizias/notion-vault
```

### Десктопное приложение на Windows, macOS и Linux

Создайте системный ярлык без окна консоли (`.lnk` на Рабочем столе и в меню «Пуск» на Windows, `~/Applications/Notion Vault.app` на macOS, `~/.local/share/applications/notion-vault.desktop` на Linux):

```bash
nvault shortcut install
```

Откройте **Notion Vault**, нажмите **Войти в Notion через браузер** для авторизации в изолированном окне без ручного копирования cookies, выберите разделы через **Найти мои разделы в Notion** и запустите синхронизацию. Для удаления ярлыка выполните `nvault shortcut uninstall`.

### Быстрый старт через CLI

```bash
nvault config init
nvault auth set main --kind session --stdin
nvault scope add https://www.notion.so/0123456789abcdef0123456789abcdef
nvault sync
nvault search "architecture" --json
nvault ui --app
```

## Несколько компаний и профилей

Изолируйте рабочие пространства разных компаний или клиентов: у каждого профиля свои `credentials.json`, `vault.sqlite`, папки вложений и независимый цикл фоновой синхронизации.

1. **Переименуйте профиль `default` в первую компанию.** Выполните команду CLI или нажмите иконку редактирования в шапке `ProfileSwitcher` веб-интерфейса. Переименование закрывает SQLite-соединение только выбранного профиля, не прерывая синхронизацию других компаний:
   ```bash
   nvault config rename default company-a --description "Company A Engineering"
   ```
2. **Добавьте профиль второй компании и войдите в аккаунт.** Каждый вход через браузер использует отдельный временный каталог cookies, исключая пересечение сессий между компаниями:
   ```bash
   nvault config init --profile company-b --description "Company B Workspace"
   ```
3. **Привяжите каталоги репозиториев.** Команды `nvault` и ИИ-агенты будут автоматически выбирать базу нужной компании по текущей рабочей директории:
   ```bash
   cd ~/work/company-a-api && nvault config bind company-a
   cd ~/work/company-b-web && nvault config bind company-b
   ```

## Настройка и переменные окружения

Данные хранятся в `~/.notion-vault/` (`NOTION_VAULT_HOME`), активный профиль по умолчанию и привязки папок `bindings` лежат в `config.json`. В каждом каталоге `profiles/<company>/` (`0700` на POSIX) находятся `profile.json`, `credentials.json` (DPAPI на Windows или `0600` на POSIX), `vault.sqlite`, `assets-public/` и `assets-private/`.

Порядок выбора профиля: `--config <путь>`, `--profile <имя>`, `NOTION_VAULT_PROFILE`, самый длинный совпадающий путь в `config.json#bindings`, `config.json#profile`, затем `default`.

| Поле конфига / область        | Переменная окружения                       | Умолчание               | Описание                                               |
| ----------------------------- | ------------------------------------------ | ----------------------- | ------------------------------------------------------ |
| _(каталог состояния)_         | `NOTION_VAULT_HOME`                        | `~/.notion-vault`       | Корневой каталог состояния (`~` раскрывается)          |
| _(выбранный профиль)_         | `NOTION_VAULT_PROFILE`                     | `config.json#profile`   | Переопределение активного профиля                      |
| `description`                 | _(файл или `config describe`)_             | `""`                    | Описание компании или контура (до 200 символов)        |
| `language`                    | `NOTION_VAULT_LANGUAGE`                    | `en`                    | Язык CLI и веб-интерфейса (`en` или `ru`)              |
| `ui.host`                     | `NOTION_VAULT_UI_HOST`                     | `127.0.0.1`             | Loopback-хост (`127.0.0.1`, `localhost`, `::1`)        |
| `ui.port`                     | `NOTION_VAULT_UI_PORT`                     | `4321`                  | Порт (`0..65535`) для `nvault ui` и ссылок `localUrl`  |
| `defaultServer`               | _(файл или `auth set`)_                    | авто                    | Сервер по умолчанию при нескольких записях `servers`   |
| `limits.requestTimeoutMs`     | `NOTION_VAULT_REQUEST_TIMEOUT_MS`          | `30000`                 | Таймаут HTTP-запроса к Notion (`1..300000` мс)         |
| `limits.downloadTimeoutMs`    | `NOTION_VAULT_DOWNLOAD_TIMEOUT_MS`         | `600000`                | Таймаут скачивания вложения (`1..3600000` мс)          |
| `limits.lockTimeoutMs`        | `NOTION_VAULT_LOCK_TIMEOUT_MS`             | `5000`                  | Таймаут межпроцессной блокировки (`1..60000` мс)       |
| `limits.assetMaxBytes`        | `NOTION_VAULT_ASSET_MAX_BYTES`             | `2147483648`            | Макс. размер потокового вложения (`2 ГБ` по умолчанию) |
| `limits.searchLimitDefault`   | `NOTION_VAULT_SEARCH_LIMIT_DEFAULT`        | `20`                    | Лимит выдачи FTS5 (`1..200`, в CLI для агентов `<=20`) |
| `servers.<name>.kind`         | _(файл или `auth set`)_                    | обязательно             | Тип драйвера (`session` или `official-api`)            |
| `servers.<name>.origin`       | `NOTION_VAULT_SERVER_<NAME>_ORIGIN`        | `https://www.notion.so` | Базовый URL пространства Notion                        |
| `servers.<name>.rateLimitMs`  | `NOTION_VAULT_SERVER_<NAME>_RATE_LIMIT_MS` | `350`                   | Минимальная пауза между запросами (`0..60000` мс)      |
| `credentials.<name>.tokenV2`  | `NOTION_VAULT_SERVER_<NAME>_TOKEN_V2`      | не задан                | Значение сессионной куки `token_v2`                    |
| `credentials.<name>.cookie`   | `NOTION_VAULT_SERVER_<NAME>_COOKIE`        | не задан                | Полный заголовок `Cookie` сессии                       |
| `credentials.<name>.apiToken` | `NOTION_VAULT_SERVER_<NAME>_API_TOKEN`     | не задан                | Токен интеграции официального Notion API               |
| _(каталог ярлыков)_           | `NOTION_VAULT_SHORTCUT_DIR`                | системный               | Переопределение целевой папки для `nvault shortcut`    |
| _(отключение Windows DPAPI)_  | `NOTION_VAULT_DISABLE_DPAPI`               | не задан                | Значение `1` отключает шифрование Windows DPAPI        |

## Команды CLI

Глобальные флаги для всех команд: `--profile <имя>`, `--config <путь>`, `--lang <en|ru>`, `--host <ip>`, `--port <n>`, `--json`, `--help`, `--version`.

| Команда                                                                  | Описание                                                                                                  |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `init [--lang en\|ru]`                                                   | Интерактивная установка скилла в выбранную область и каталоги агентов (`claude`, `codex`, `agents`)       |
| `update`                                                                 | Глобальное обновление `@rizias/notion-vault` через npm                                                    |
| `config [show\|init\|use\|rename\|describe\|bind\|unbind\|profiles]`     | Просмотр настроек без секретов, управление профилями компаний, переименование и привязка папок            |
| `auth set\|status`                                                       | Сохранение или проверка статуса учётных данных (`session` или `official-api`) без вывода секретов         |
| `scope [list\|add\|set-depth\|remove\|discover]`                         | Поиск разделов Notion, скоупы и глубина баз (`all` 100% архив, `smart`, `table_only`, `recent_days`)      |
| `sync [--page\|--branch\|--scope\|--force]`                              | Двухфазная read-only инкрементальная или точечная синхронизация                                           |
| `tree [--root <url-or-id>] [--depth <n>]`                                | Чистое дерево страниц через `AgentReadView` (строки баз исключены, опциональная глубина `--depth <n>`)    |
| `search <query...> [--limit <n>]`                                        | Полнотекстовый `bm25` FTS5-поиск по открытым страницам, строкам баз, `PERSON_NN` и `agentHint`            |
| `get <url-or-id>`                                                        | Очищенный Markdown, сводка масок, публичные и скрытые вложения, метки времени и двойные ссылки            |
| `db [list\|show <url-or-id>] [--filter col=val] [--sort col]`            | Список баз или просмотр схемы и строк с маскированием секретных колонок и представлений                   |
| `asset <id>`                                                             | Локальный путь в `assets-public/` (read-only, ничего не скачивает; код `3` нет файла, `4` секрет)         |
| `diff <url-or-id> [--mode base-local\|base-remote\|local-remote]`        | Построчное сравнение очищенных версий Markdown (код `4` для закрытых страниц и скрытых блоков)            |
| `export --out <dir> [--redacted] [--keep-markers]`                       | Выгрузка в Markdown и Obsidian со ссылками на файлы и удалением устаревших заметок (агентам `--redacted`) |
| `export --format html --out <path> [--page <id>] [--clean] [--subpages]` | Выгрузка в автономный HTML или офлайн-папку подстраниц (агентам `--clean`; код `4` на закрытом корне)     |
| `ui [--host <ip>] [--port <n>] [--app]`                                  | Запуск локального веб-интерфейса чтения, редактора, карты синхронизации, Приватности и 3-way diff         |
| `open <url-or-id> [--no-browser]`                                        | Офлайн-открытие любой ссылки Notion (`?p=`, `?v=`, `#block`) по всем локальным профилям в веб-интерфейсе  |
| `shortcut [install\|uninstall] [--target-dir <dir>]`                     | Установка или удаление нативных ярлыков приложения без консоли на Windows, macOS и Linux                  |

## Контракт вывода и коды возврата

Флаг `--json` печатает детерминированный JSON в `stdout`; диагностика и суточные уведомления `update-notifier` выводятся только в `stderr`.

```json
{
  "id": "00000000-0000-4000-8000-000000000001",
  "parentId": null,
  "title": "[СЕКРЕТНАЯ СТРАНИЦА]",
  "isSecretLocked": true,
  "agentHint": "Регламент биллинга продакшена. Запросите доступ у владельца.",
  "localUrl": "http://127.0.0.1:4321/page/00000000-0000-4000-8000-000000000001",
  "notionUrl": "https://www.notion.so/00000000000040008000000000000001",
  "syncedAt": "2026-12-29T12:00:00.000Z",
  "remoteEditedAt": "2026-12-29T11:55:00.000Z",
  "markdown": null,
  "redactions": []
}
```

| Код возврата | Класс              | Значение                                                                                |
| ------------ | ------------------ | --------------------------------------------------------------------------------------- |
| `0`          | Успех              | Команда выполнена (`get` на закрытой странице возвращает `0` и `isSecretLocked`)        |
| `1`          | Выполнение         | Ошибка сети, диска, занятый `sync.lock` или полный сбой синхронизации                   |
| `2`          | Аргументы / конфиг | Неверные флаги, некорректное или занятое имя профиля, отсутствие `--profile`/`--config` |
| `3`          | Не найдено         | Страница, база данных, скоуп, офлайн-ссылка или локальный публичный файл не найдены     |
| `4`          | Защищено           | Секретное вложение (`nvault asset`), diff или `--clean` HTML-выгрузка закрытой страницы |

## Скилл для ИИ-агента и спецификации

Команда `notion-vault init` (`nvault init`) запрашивает область установки (`global`, путь `project` или `custom`), список каталогов агентов (`claude` для `.claude/skills`, `codex` для `.codex/skills`, `agents` для `.agents/skills`) и финальное подтверждение путей `[y/N]` перед записью файлов. Установленные копии автоматически обновляются при запуске команд, сохраняя пользовательские файлы:

- [skills/notion-vault/SKILL.md](skills/notion-vault/SKILL.md): входная точка скилла и правила безопасного чтения для ИИ-агента.
- [skills/notion-vault/references/cli.md](skills/notion-vault/references/cli.md): полный справочник флагов CLI, переменных окружения, кодов возврата и JSON-ответов.
- [skills/notion-vault/references/secrets.md](skills/notion-vault/references/secrets.md): изоляция `AgentReadView`, шесть уровней защиты (`PERSON_NN`, фразы, комментарии) и границы масок.
- [skills/notion-vault/references/drivers.md](skills/notion-vault/references/drivers.md): драйверы `session` и `official-api`, двухфазный 100% архив и режим `smart`, потоковое скачивание до `2 ГБ` и виды Notion.
- [openspec/specs/](openspec/specs/), [CHANGELOG.md](CHANGELOG.md) и [LICENSE](LICENSE): спецификации поведения, журнал изменений и лицензия MIT.

## Границы и ограничения

- Никогда не пишет, не редактирует, не комментирует и не удаляет данные в Notion (строго read-only).
- Не включает Electron и не требует системный демон связки ключей (keychain).
- Не работает как MCP-сервер (только CLI и локальный HTTP UI).
- Никогда не открывает командам чтения агента прямой доступ к `vault.sqlite`, `assets-private/` или `credentials.json`.
