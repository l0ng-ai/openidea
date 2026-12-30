<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
    <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="56">
  </picture>
</p>

<p align="center">
  One IDE. Every Stack. Anywhere.
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.az.md">Azərbaycanca</a> · Русский · <a href="README.ja.md">日本語</a> · <a href="README.ar.md">العربية</a> · <a href="README.uk.md">Українська</a>
</p>

<p align="center">
  <a href="#скачать"><b>Скачать</b></a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh">Сайт</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/en/introduction">Документация</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/plugins">Плагины</a>
  &nbsp;·&nbsp;
  <a href="https://discord.gg/AsZqMgxZm">Discord</a>
  &nbsp;·&nbsp;
  <a href="https://x.com/l0ng_ai">X</a>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

## Скачать

| Платформа        | Скачать                                                                                                    |
| ---------------- | ---------------------------------------------------------------------------------------------------------- |
| **macOS**        | [Apple Silicon · Intel][desktop]                                                                           |
| **Windows**      | [EXE · MSI · Портативная версия][desktop]                                                                  |
| **Linux**        | [AppImage · DEB · RPM][desktop]                                                                            |
| **iOS / iPadOS** | [TestFlight](https://testflight.apple.com/join/AnGmv4mr) (предварительная версия)                          |
| **Android**      | [ARM64 APK](https://github.com/l0ng-ai/openidea/releases?q=%22OpenIDEA+Mobile%22) (предварительная версия) |

[desktop]: https://github.com/l0ng-ai/openidea/releases/latest

Для всех настольных платформ доступны сборки x64 и ARM64.

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

[Все релизы](https://github.com/l0ng-ai/openidea/releases) · [Руководство по установке](https://openidea.sh/en/guide/install) · [Импорт настроек](https://openidea.sh/en/guide/migrate)

## Возможности

OpenIDEA — лёгкая среда разработки с открытым исходным кодом и ядром на Rust. Если вы работали в IntelliJ IDEA, вам уже знакомы сочетания клавиш, окна инструментов и поиск Search Everywhere. Есть и схемы клавиш для VS Code, Eclipse и Vim.

- **Более 60 языков** — Java, Kotlin, Go, Rust, Python, TypeScript, C#, PHP, Swift и [другие](https://openidea.sh/en/languages/index).
- **Помощь при написании кода** — Автодополнение, навигация, инспекции, быстрые исправления и рефакторинг.
- **Запуск и отладка** — Точки останова, запуск тестов, анализ покрытия кода и профилирование.
- **Встроенные инструменты** — Git, пул-реквесты GitHub, Docker, терминал, HTTP-клиент и клиент для работы с базами данных.
- **Удалённая разработка** — Открывайте проекты в WSL и контейнерах разработки или подключайтесь по SSH и P2P.
- **Мобильное приложение** — Работайте с проектами, терминалами и агентами с телефона.
- **Плагины** — Устанавливайте расширения из [каталога](https://openidea.sh/plugins). Плагины работают в песочнице WebAssembly.

## Агенты для программирования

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

Используйте свои учётные записи в Claude Code, Codex, Gemini CLI, GitHub Copilot, Cursor и OpenCode. Можно подключить и любого другого агента с поддержкой [ACP](https://agentclientprotocol.com).

- **Swarm** — Задайте цель координатору. Он распределит работу между агентами и организует проверку кода перед слиянием веток. Одновременно могут работать до восьми агентов.
- **Сравнение** — Отправьте один запрос нескольким моделям. Каждая работает в отдельном рабочем дереве Git. Сравните результаты и выберите подходящую реализацию.
- **Проверка** — Просматривайте изменения за всю задачу или за один шаг диалога, комментируйте строки кода и отменяйте отдельные правки.
- **Смена агента** — Начните в Claude Code и продолжите в Codex с сохранением истории диалога.
- **Расписание** — Запускайте задачи по расписанию на своём компьютере или на удалённом сервере.

[Подробнее об агентах →](https://openidea.sh/en/guide/agents)

## Удалённая разработка

Храните код на удалённом сервере и запускайте там языковые серверы, сборки и агентов. Даже если закрыть крышку ноутбука, работа на сервере продолжится.

Подключитесь с другого компьютера, чтобы вернуться к тем же терминалам и сеансам агентов. Через OpenIDEA Mobile можно подключиться к серверу напрямую, подтверждать команды, отвечать на вопросы и ставить новые задачи.

[SSH](https://openidea.sh/en/guide/remote/ssh) · [Контейнеры разработки](https://openidea.sh/en/guide/remote/containers) · [P2P](https://openidea.sh/en/guide/remote/p2p) · [Мобильное приложение](https://openidea.sh/en/guide/remote/mobile)

## Производительность

Открытие [freqtrade](https://github.com/freqtrade/freqtrade), проекта на Python примерно из 770 файлов.

| Появление окна | Стабилизация загрузки ЦП | Память (USS) |   Выход   |
| :------------: | :----------------------: | :----------: | :-------: |
|   **0.9 s**    |        **1.1 s**         |  **169 MB**  | **0.3 s** |

Медиана пяти запусков с прогретым кэшем на Windows 11. Конфигурация — 32-ядерный процессор AMD и 62 ГБ ОЗУ. При подсчёте памяти учтены все дочерние процессы.

[Запустить тест самостоятельно →](perf/compare)

## Документация

Руководства, сведения о поддержке языков и описание настроек доступны на [openidea.sh](https://openidea.sh/en/introduction).

Хотите написать плагин? Начните с [краткого руководства по Rust SDK](https://openidea.sh/en/plugins/quickstart). API плагинов пока доступен в предварительной версии.

## Участие в разработке

Перед отправкой пул-реквеста прочитайте [руководство для участников](CONTRIBUTING.md).

[Настройка среды разработки](https://openidea.sh/en/contribute/setup) · [Сообщить об ошибке](https://github.com/l0ng-ai/openidea/issues) · [Политика безопасности](SECURITY.md)

## Лицензия

[Apache 2.0](LICENSE) · [Лицензии сторонних компонентов](THIRD_PARTY_LICENSES.md)

---

**Присоединяйтесь к сообществу** · [Discord](https://discord.gg/AsZqMgxZm) · [X](https://x.com/l0ng_ai)
