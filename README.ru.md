<p align="center">
  <a href="https://openidea.sh">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
      <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="80">
    </picture>
  </a>
</p>

<h3 align="center">One IDE. Every Stack. Anywhere.</h3>

<p align="center">Открытая full-stack IDE для любого стека и любой машины.</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest"><img src="https://img.shields.io/github/v/release/l0ng-ai/openidea?style=flat-square" alt="Release"></a>
  <a href="https://discord.gg/AsZqMgxZm"><img src="https://img.shields.io/badge/Discord-5865F2?style=flat-square&amp;logo=discord&amp;logoColor=white" alt="Discord"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue?style=flat-square" alt="Apache 2.0"></a>
</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest">Скачать</a> ·
  <a href="https://openidea.sh/en/introduction">Документация</a> ·
  <a href="https://openidea.sh/plugins">Плагины</a> ·
  <a href="https://openidea.sh/en/roadmap">План развития</a>
</p>

<p align="center">
  <sub><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · Русский · <a href="README.uk.md">Українська</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.az.md">Azərbaycanca</a> · <a href="README.ar.md">العربية</a></sub>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

OpenIDEA — full-stack IDE с ядром на Rust. Фронтенд, бэкенд, мобильное приложение и SQL пишутся в одном окне. Поручите работу команде агентов, держите проект на удалённой машине и следите за ним с телефона. Работает на macOS, Windows и Linux.

## Установка

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

Установщики для Windows, Linux и macOS есть в [последнем релизе](https://github.com/l0ng-ai/openidea/releases/latest), для каждой платформы — сборки x64 и arm64. Раскладки клавиш IntelliJ IDEA, VS Code, Eclipse и Vim встроены, а [настройки можно импортировать](https://openidea.sh/en/guide/migrate).

## Full-stack разработка

Введите `POST /api/users` в Search Everywhere, и откроется метод, который обрабатывает этот запрос. Поддерживаются Spring, FastAPI, Django, Laravel, ASP.NET Core, Express, NestJS и Go. Создайте запрос из маршрута, остановитесь на точке останова и посмотрите на записанную строку.

Клиент баз данных дополняет SQL по вашей схеме и позволяет править результаты на месте. Один `SELECT` может соединить таблицы из PostgreSQL, ClickHouse и SQLite:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/db-dark.webp">
    <img src=".github/assets/readme/db-light.webp" alt="Запрос, соединяющий таблицы трёх баз данных, и его результат" width="100%">
  </picture>
</p>

<table>
  <tr>
    <th align="left">Фронтенд</th>
    <td>TypeScript, React, Vue, Angular, Svelte, Next.js, Astro</td>
  </tr>
  <tr>
    <th align="left">Бэкенд</th>
    <td>Java, Kotlin, Go, Python, C#, PHP, Ruby, Rust, C++</td>
  </tr>
  <tr>
    <th align="left">Мобильные приложения</th>
    <td>Android с предпросмотром Compose, Flutter с hot reload, Swift</td>
  </tr>
  <tr>
    <th align="left">Базы данных</th>
    <td>PostgreSQL, MySQL, SQL Server, Oracle, SQLite, ClickHouse, MongoDB</td>
  </tr>
</table>

Рефакторинг, тесты, покрытие, профилирование, Git, pull request GitHub и Docker уже встроены. Поддерживается более 60 языков: [что доступно для каждого](https://openidea.sh/en/languages/index).

## Агенты

Используйте агентов, на которые вы уже подписаны. Claude Code, Codex, Gemini CLI, GitHub Copilot, Cursor и другие, всего почти 20, работают сразу. Можно добавить любого агента с поддержкой [ACP](https://agentclientprotocol.com). OpenIDEA запускает их под вашими учётными записями.

<p align="center">
  <img src="src/ui/openidea/agents/claude.svg" width="26" height="26" alt="Claude Code" title="Claude Code"> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/codex_dark.svg"><img src="src/ui/openidea/agents/codex.svg" width="26" height="26" alt="Codex" title="Codex"></picture> &nbsp;&nbsp;
  <img src="src/ui/openidea/agents/gemini.svg" width="26" height="26" alt="Gemini CLI" title="Gemini CLI"> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/copilot_dark.svg"><img src="src/ui/openidea/agents/copilot.svg" width="26" height="26" alt="GitHub Copilot" title="GitHub Copilot"></picture> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/cursor_dark.svg"><img src="src/ui/openidea/agents/cursor.svg" width="26" height="26" alt="Cursor" title="Cursor"></picture> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/agents/antigravity-acp_dark.svg"><img src="src/ui/openidea/agents/antigravity-acp.svg" width="26" height="26" alt="Antigravity" title="Antigravity"></picture> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/opencode_dark.svg"><img src="src/ui/openidea/agents/opencode.svg" width="26" height="26" alt="OpenCode" title="OpenCode"></picture> &nbsp;&nbsp;
  <img src="src/ui/openidea/agents/qwen.svg" width="26" height="26" alt="Qwen Code" title="Qwen Code"> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/kimi_dark.svg"><img src="src/ui/openidea/agents/kimi.svg" width="26" height="26" alt="Kimi CLI" title="Kimi CLI"></picture> &nbsp;&nbsp;
  <img src="src/ui/openidea/agents/kiro.svg" width="26" height="26" alt="Kiro" title="Kiro"> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/goose_dark.svg"><img src="src/ui/openidea/agents/goose.svg" width="26" height="26" alt="Goose" title="Goose"></picture> &nbsp;&nbsp;
  <img src="src/ui/openidea/agents/vibe.svg" width="26" height="26" alt="Mistral Vibe" title="Mistral Vibe"> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/qoder_dark.svg"><img src="src/ui/openidea/agents/qoder.svg" width="26" height="26" alt="Qoder" title="Qoder"></picture> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/trae_dark.svg"><img src="src/ui/openidea/agents/trae.svg" width="26" height="26" alt="TRAE" title="TRAE"></picture> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/agents/codebuddy-code_dark.svg"><img src="src/ui/openidea/agents/codebuddy-code.svg" width="26" height="26" alt="CodeBuddy" title="CodeBuddy"></picture>
</p>

### Поручите большую задачу команде Swarm

Опишите цель координатору. Он разделит работу, поставит задачи агентам (одновременно до восьми) и объединит их ветки после ревью. Участниками могут быть разные агенты и модели, в том числе на других машинах по SSH. [Руководство по Swarm](https://openidea.sh/en/guide/agents#swarms)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/swarm-dark.webp">
    <img src=".github/assets/readme/swarm-light.webp" alt="Swarm: открытые задачи, исполнители и состояние ревью" width="100%">
  </picture>
</p>

### Сравните модели на одной задаче

Отправьте один запрос нескольким моделям, до восьми, каждой в своём Git worktree. Агент-судья сравнит результаты, включая тесты, сборку и линтер. Примите лучший вариант; если передумаете, его можно отменить.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/compare-dark.webp">
    <img src=".github/assets/readme/compare-light.webp" alt="Сравнение трёх решений одной задачи" width="100%">
  </picture>
</p>

### Решение остаётся за вами

- **Ревью по задаче, ходу или отдельному изменению.** Комментируйте строки diff и отправляйте замечания агенту.
- **Возврат к любому сообщению.** Файлы, изменённые агентом после него, тоже восстановятся.
- **Смена агента на ходу.** Начните с Claude Code, продолжите с Codex, сохранив диалог. Сеансы, начатые в терминале, можно импортировать.
- **Рутина по расписанию.** Запускайте запрос каждое утро по cron на своём компьютере или удалённом хосте, без облачного сервиса.
- **Видно, на что уходят токены.** Смотрите расход, время и вызовы инструментов по каждому ходу или экспортируйте их как трассировки OpenTelemetry.

## Удалённая разработка

Откройте проект по [SSH](https://openidea.sh/en/guide/remote/ssh), в WSL, в [dev-контейнере](https://openidea.sh/en/guide/remote/containers) или через [P2P-соединение](https://openidea.sh/en/guide/remote/p2p) без VPN. Индексация, языковые серверы, сборка и агенты работают рядом с кодом. Закройте ноутбук — работа продолжится. С другого компьютера можно подключиться к тем же терминалам и сеансам.

## На телефоне

Отсканируйте код, чтобы подключить [приложение для iOS или Android](https://openidea.sh/en/guide/remote/mobile) к компьютеру. Вы увидите тот же проект, терминалы и агентов, включая несохранённые правки. Разрешите команду, ответьте на вопрос или начните новую задачу. Телефон может подключаться и напрямую к удалённому серверу, когда компьютер выключен. Приложения доступны в предварительной версии.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/mobile-dark.webp">
    <img src=".github/assets/readme/mobile-light.webp" alt="Приложение на телефоне: список задач, разрешение команды и вопрос агента" width="88%">
  </picture>
</p>

## Производительность

Открытие [freqtrade](https://github.com/freqtrade/freqtrade), проекта на Python примерно из 770 файлов:

| Появление окна | Готовность к работе | Память, все процессы |   Выход   |
| :------------: | :-----------------: | :------------------: | :-------: |
|   **0.9 s**    |      **1.1 s**      |      **169 MB**      | **0.3 s** |

Медиана 5 запусков с прогретым кэшем: Windows 11, 32-ядерный AMD, 62 ГБ ОЗУ. [Запустите тест сами](perf/compare).

## Плагины

Устанавливайте поддержку языков и фреймворков, окна инструментов, базы данных и темы из [каталога](https://openidea.sh/plugins). Плагины работают в песочнице WebAssembly и получают только разрешённый вами доступ. Чтобы написать свой, начните с [руководства по Rust SDK](https://openidea.sh/en/plugins/quickstart). API плагинов пока в предварительной версии.

## Сообщество

Задавайте вопросы и делитесь отзывами в [Discord](https://discord.gg/AsZqMgxZm), следите за разработкой в [X](https://x.com/l0ng_ai).

## Лицензия

OpenIDEA распространяется по лицензии [Apache License 2.0](LICENSE). Сторонние ресурсы перечислены в [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
