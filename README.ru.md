<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
    <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="52">
  </picture>
</h1>

OpenIDEA — IDE с открытым исходным кодом. Она сочетает раскладку клавиш и приёмы работы IntelliJ IDEA со средой для параллельного запуска ИИ-агентов. Бэкенд написан на Rust; поддерживаются macOS, Windows и Linux.

[Скачать](https://github.com/l0ng-ai/openidea/releases/latest) | [Документация](https://openidea.sh/en/introduction) | [Плагины](https://openidea.sh/plugins) | [Планы](https://openidea.sh/en/roadmap) | [Discord](https://discord.gg/AsZqMgxZm)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | Русский | [Türkçe](README.tr.md) | [Azərbaycanca](README.az.md) | [العربية](README.ar.md)

- **Полноценная IDE.** Анализ кода, отладчик, запуск тестов, Git, клиенты баз данных и HTTP уже встроены.
- **Более 60 языков.** Java, Python, TypeScript, Go, Rust, C/C++, C#, PHP и другие в одном приложении.
- **Параллельные агенты.** Claude Code, Codex, Antigravity и другие работают одновременно, каждый в своём Git worktree.
- **Ваши учётные записи.** OpenIDEA управляет CLI-агентами, которые вы установили и в которые вошли. Модели она не перепродаёт.
- **Локально или удалённо.** Работайте по SSH, в WSL или в dev-контейнере. После отключения агенты на удалённом хосте продолжают работу.
- **Низкое потребление ресурсов.** 169 МБ памяти с открытым Python-проектом из 770 файлов против 2011 МБ у IntelliJ IDEA ([подробнее](#производительность)).

## Установка

```bash
# macOS
brew install --cask l0ng-ai/tap/openidea
```

Пакеты для Windows (`.exe`, `.msi`, `.zip`), Linux (`.deb`, `.rpm`, `.AppImage`) и `.dmg` для macOS есть на странице [Releases](https://github.com/l0ng-ai/openidea/releases/latest). Все они доступны для x64 и arm64.

## Языки

| Язык                                                                                                                                                                                                                                  | Языковой сервер                    | Отладчик                  | Тесты                             | Покрытие | Профилировщик |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------- | --------------------------------- | :------: | :-----------: |
| <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/expui/fileTypes/java_dark.svg"><img src="src/ui/expui/fileTypes/java.svg" width="16" height="16" alt=""></picture>&nbsp;&nbsp;Java                               | java-analyzer, Eclipse JDT LS      | java-analyzer, java-debug | JUnit, TestNG                     |    ✓     |       ✓       |
| <img src="src/ui/brands/kotlin.svg" width="16" height="16" alt="">&nbsp;&nbsp;Kotlin                                                                                                                                                  | Kotlin LSP                         | kotlin-debug-adapter      | JUnit, TestNG                     |    ✓     |       ✓       |
| <img src="src/ui/brands/python.svg" width="16" height="16" alt="">&nbsp;&nbsp;Python                                                                                                                                                  | basedpyright, Pyright, ty, Pyrefly | debugpy                   | pytest, unittest                  |    ✓     |       ✓       |
| <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/expui/fileTypes/typeScript_dark.svg"><img src="src/ui/expui/fileTypes/typeScript.svg" width="16" height="16" alt=""></picture>&nbsp;&nbsp;TypeScript, JavaScript | vtsls, typescript-language-server  | vscode-js-debug           | Jest, Vitest, Playwright, Cypress |    ✓     |       ✓       |
| <img src="src/ui/brands/go.svg" width="16" height="16" alt="">&nbsp;&nbsp;Go                                                                                                                                                          | gopls                              | Delve                     | `go test`, testify                |    ✓     |               |
| <img src="src/ui/brands/rust.svg" width="16" height="16" alt="">&nbsp;&nbsp;Rust                                                                                                                                                      | rust-analyzer                      | CodeLLDB                  | `cargo test`, nextest             |    ✓     |     Linux     |
| <img src="src/ui/brands/cpp.svg" width="16" height="16" alt="">&nbsp;&nbsp;C,&nbsp;C++                                                                                                                                                | clangd                             | lldb-dap, GDB             | CTest                             |          |     Linux     |
| <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/brands/dotnet_dark.svg"><img src="src/ui/brands/dotnet.svg" width="16" height="16" alt=""></picture>&nbsp;&nbsp;C#                                               | Roslyn, csharp-ls                  | netcoredbg                | xUnit, NUnit, MSTest              |    ✓     |       ✓       |
| <img src="src/ui/brands/php.svg" width="16" height="16" alt="">&nbsp;&nbsp;PHP                                                                                                                                                        | Intelephense, PHPantom, Phpactor   | Xdebug                    | PHPUnit, Pest                     |    ✓     |               |
| <img src="src/ui/brands/ruby.svg" width="16" height="16" alt="">&nbsp;&nbsp;Ruby                                                                                                                                                      | Ruby LSP, Solargraph               | rdbg                      | Minitest, RSpec                   |    ✓     |               |
| <img src="src/ui/brands/swift.svg" width="16" height="16" alt="">&nbsp;&nbsp;Swift                                                                                                                                                    | sourcekit-lsp                      | lldb-dap                  | XCTest, Swift Testing             |    ✓     |               |

Всего более 60 языков, включая Vue, Svelte, Astro, Dart, Scala, Elixir, Zig, Lua и SQL: см. [полный список](https://openidea.sh/en/languages/index#support-matrix).

| Область         | Фреймворки и платформы                                       |
| --------------- | ------------------------------------------------------------ |
| JVM             | Spring, Micronaut, JAX-RS, MyBatis                           |
| Python          | Django, Flask, FastAPI, Jupyter                              |
| Веб             | React, Vue, Angular, Svelte, Astro, Express, NestJS, Fastify |
| PHP, Ruby       | Laravel, Symfony, Rails                                      |
| .NET            | ASP.NET Core, Aspire, EF Core                                |
| Мобильные, игры | Android с предпросмотром Compose, Flutter, Unity, Godot      |

## Встроенные инструменты

| Инструмент       | Возможности                                                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Поиск            | Поиск везде (Search Everywhere), структурный поиск и замена, поиск HTTP-эндпоинтов по пути                                                  |
| Отладчик         | Условные точки останова, значения в строках кода, подключение к процессу; для JVM — перезагрузка классов, трассировка Stream и анализ кучи  |
| Git              | Частичные коммиты, списки изменений, полка (shelf), интерактивный rebase, трёхстороннее слияние, локальная история                          |
| GitHub           | Ревью, комментирование и создание pull request                                                                                              |
| Базы данных      | PostgreSQL, MySQL, SQL Server, Oracle, SQLite, ClickHouse, Snowflake, DuckDB; планы запросов, ER-диаграммы, соединения таблиц из разных баз |
| HTTP-клиент      | Запускает файлы `.http` в формате IntelliJ                                                                                                  |
| Контейнеры       | Docker и Docker Compose                                                                                                                     |
| Раскладки клавиш | IntelliJ IDEA, VS Code, Eclipse; режим Vim с поддержкой `.ideavimrc`                                                                        |
| Плагины          | Почти 400 в [маркетплейсе](https://openidea.sh/plugins), работают в песочнице WebAssembly                                                   |

## ИИ-агенты

<table>
  <tr>
    <td align="center" width="160"><img src="src/ui/openidea/agents/claude.svg" width="28" height="28" alt=""><br>Claude Code</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/codex_dark.svg"><img src="src/ui/openidea/agents/codex.svg" width="28" height="28" alt=""></picture><br>Codex</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/copilot_dark.svg"><img src="src/ui/openidea/agents/copilot.svg" width="28" height="28" alt=""></picture><br>GitHub Copilot</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/agents/antigravity-acp_dark.svg"><img src="src/ui/openidea/agents/antigravity-acp.svg" width="28" height="28" alt=""></picture><br>Antigravity</td>
    <td align="center" width="160"><img src="src/ui/openidea/agents/gemini.svg" width="28" height="28" alt=""><br>Gemini CLI</td>
  </tr>
  <tr>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/cursor_dark.svg"><img src="src/ui/openidea/agents/cursor.svg" width="28" height="28" alt=""></picture><br>Cursor</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/opencode_dark.svg"><img src="src/ui/openidea/agents/opencode.svg" width="28" height="28" alt=""></picture><br>OpenCode</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/kimi_dark.svg"><img src="src/ui/openidea/agents/kimi.svg" width="28" height="28" alt=""></picture><br>Kimi CLI</td>
    <td align="center" width="160"><img src="src/ui/openidea/agents/qwen.svg" width="28" height="28" alt=""><br>Qwen Code</td>
    <td align="center" width="160"><img src="src/ui/openidea/agents/kiro.svg" width="28" height="28" alt=""><br>Kiro</td>
  </tr>
  <tr>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/qoder_dark.svg"><img src="src/ui/openidea/agents/qoder.svg" width="28" height="28" alt=""></picture><br>Qoder</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/agents/codebuddy-code_dark.svg"><img src="src/ui/openidea/agents/codebuddy-code.svg" width="28" height="28" alt=""></picture><br>CodeBuddy</td>
    <td align="center" width="160"><img src="src/ui/openidea/agents/vibe.svg" width="28" height="28" alt=""><br>Mistral Vibe</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/goose_dark.svg"><img src="src/ui/openidea/agents/goose.svg" width="28" height="28" alt=""></picture><br>Goose</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/auggie_dark.svg"><img src="src/ui/openidea/agents/auggie.svg" width="28" height="28" alt=""></picture><br>Auggie</td>
  </tr>
</table>

Также поддерживаются Hermes Agent, Jcode, OMP и любые другие агенты, работающие по [Agent Client Protocol](https://agentclientprotocol.com). См. [руководство по настройке](https://openidea.sh/en/guide/agents#supported-agents).

| Функция                                                                | Описание                                                                                     |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Параллельные задачи                                                    | Каждая задача выполняется в новом Git worktree или в текущей рабочей копии                   |
| Состояние задач                                                        | Видно, какие задачи выполняются, ждут ответа или готовы к ревью                              |
| Ревью изменений                                                        | Просмотр изменений всей задачи или последнего хода и отправка комментариев агенту            |
| Откат                                                                  | Возврат к более раннему сообщению; изменённые агентом файлы тоже восстанавливаются           |
| Сравнение моделей                                                      | Один запрос можно отправить максимум восьми моделям и сравнить результаты рядом              |
| Смена агента                                                           | Продолжение разговора с другим агентом                                                       |
| Импорт сеансов                                                         | Продолжение сеанса, начатого в терминале                                                     |
| [Swarm](https://openidea.sh/en/guide/agents#swarms)                    | Координатор делит задачу между несколькими агентами, на этом компьютере или на других по SSH |
| [Автоматизации](https://openidea.sh/en/guide/agents#agent-automations) | Запуск задач по расписанию cron без облачного сервиса                                        |
| [Мобильное приложение](https://openidea.sh/en/guide/remote/mobile)     | Следить за задачами и отвечать агентам с iOS или Android (предварительная версия)            |

## Удалённая разработка

Индексация, языковые серверы, сборка и агенты работают там же, где находится код.

| Подключение                                                      | Примечания                                                        |
| ---------------------------------------------------------------- | ----------------------------------------------------------------- |
| [SSH](https://openidea.sh/en/guide/remote/ssh)                   | Хосты на Linux, macOS и Windows                                   |
| WSL                                                              | Открывает дистрибутив напрямую, без SSH                           |
| [Dev-контейнеры](https://openidea.sh/en/guide/remote/containers) | Использует `devcontainer.json` проекта                            |
| [Peer-to-peer](https://openidea.sh/en/guide/remote/p2p)          | Доступ к хостам Linux и macOS за NAT без VPN                      |
| [Браузер](https://openidea.sh/en/guide/web-server)               | Работает с вашего собственного компьютера                         |
| [iOS и Android](https://openidea.sh/en/guide/remote/mobile)      | Следить за задачами агентов и отвечать им; предварительная версия |

## Производительность

Открытие [freqtrade](https://github.com/freqtrade/freqtrade) (Python, около 770 файлов):

|                                   | OpenIDEA | IntelliJ IDEA 2026.2.3 |
| --------------------------------- | -------: | ---------------------: |
| Появление окна проекта            |    0.9 s |                  3.1 s |
| Готовность (CPU стабилизировался) |    1.1 s |                 13.2 s |
| Память (все процессы)             |   169 MB |                2011 MB |

Прогретые кеши, медиана пяти запусков, настройки по умолчанию, Windows 11, 32-ядерный AMD, 62 ГБ ОЗУ. IDEA глубже анализирует Python, поэтому объём работы до готовности различается. Методика и скрипты: [`perf/compare`](perf/compare).

## Лицензия

[Apache 2.0](LICENSE). Проект не связан с JetBrains; IntelliJ IDEA — товарный знак JetBrains s.r.o.
