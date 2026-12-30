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
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.az.md">Azərbaycanca</a> · <a href="README.ru.md">Русский</a> · <a href="README.ja.md">日本語</a> · <a href="README.ar.md">العربية</a> · Українська
</p>

<p align="center">
  <a href="#завантажити"><b>Завантажити</b></a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh">Сайт</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/en/introduction">Документація</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/plugins">Плагіни</a>
  &nbsp;·&nbsp;
  <a href="https://discord.gg/AsZqMgxZm">Discord</a>
  &nbsp;·&nbsp;
  <a href="https://x.com/l0ng_ai">X</a>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

## Завантажити

| Платформа        | Завантажити                                                                                          |
| ---------------- | ---------------------------------------------------------------------------------------------------- |
| **macOS**        | [Apple Silicon · Intel][desktop]                                                                     |
| **Windows**      | [EXE · MSI · Портативна версія][desktop]                                                             |
| **Linux**        | [AppImage · DEB · RPM][desktop]                                                                      |
| **iOS / iPadOS** | [TestFlight](https://testflight.apple.com/join/AnGmv4mr) (попередня версія)                          |
| **Android**      | [ARM64 APK](https://github.com/l0ng-ai/openidea/releases?q=%22OpenIDEA+Mobile%22) (попередня версія) |

[desktop]: https://github.com/l0ng-ai/openidea/releases/latest

Для всіх настільних платформ доступні збірки x64 та ARM64.

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

[Усі випуски](https://github.com/l0ng-ai/openidea/releases) · [Посібник зі встановлення](https://openidea.sh/en/guide/install) · [Імпорт налаштувань](https://openidea.sh/en/guide/migrate)

## Можливості

OpenIDEA — легке середовище розробки з відкритим кодом і ядром на Rust. Якщо ви працювали в IntelliJ IDEA, вам уже знайомі сполучення клавіш, вікна інструментів і пошук Search Everywhere. Також є схеми клавіш для VS Code, Eclipse і Vim.

- **Понад 60 мов** — Java, Kotlin, Go, Rust, Python, TypeScript, C#, PHP, Swift та [інші](https://openidea.sh/en/languages/index).
- **Допомога під час написання коду** — Автодоповнення, навігація, перевірки, швидкі виправлення та рефакторинг.
- **Запуск і налагодження** — Точки зупину, запуск тестів, аналіз покриття коду та профілювання.
- **Вбудовані інструменти** — Git, запити на злиття в GitHub, Docker, термінал, HTTP-клієнт і клієнт для роботи з базами даних.
- **Віддалена розробка** — Відкривайте проєкти у WSL і контейнерах розробки або підключайтеся через SSH чи P2P.
- **Мобільний застосунок** — Працюйте з проєктами, терміналами й агентами з телефона.
- **Плагіни** — Встановлюйте розширення з [каталогу](https://openidea.sh/plugins). Плагіни працюють у пісочниці WebAssembly.

## Агенти для програмування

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

Використовуйте свої облікові записи в Claude Code, Codex, Gemini CLI, GitHub Copilot, Cursor і OpenCode. Можна підключити й будь-якого іншого агента з підтримкою [ACP](https://agentclientprotocol.com).

- **Swarm** — Задайте мету координатору. Він розподілить роботу між агентами й організує перевірку коду перед злиттям гілок. Одночасно можуть працювати до восьми агентів.
- **Порівняння** — Надішліть один запит кільком моделям. Кожна працює в окремому робочому дереві Git. Порівняйте результати й виберіть найкращу реалізацію.
- **Перегляд** — Переглядайте зміни за все завдання або за один крок діалогу, коментуйте рядки коду й скасовуйте окремі правки.
- **Зміна агента** — Почніть у Claude Code і продовжте в Codex зі збереженням історії розмови.
- **Розклад** — Запускайте завдання за розкладом на своєму комп’ютері або на віддаленому сервері.

[Докладніше про агентів →](https://openidea.sh/en/guide/agents)

## Віддалена розробка

Зберігайте код на віддаленій машині й запускайте там мовні сервери, збирання проєкту та агентів. Навіть якщо закрити кришку ноутбука, робота на віддаленій машині триватиме.

Підключіться з іншого комп’ютера, щоб повернутися до тих самих терміналів і сеансів агентів. Через OpenIDEA Mobile можна підключитися безпосередньо до сервера, схвалювати команди, відповідати на запитання й ставити нові завдання.

[SSH](https://openidea.sh/en/guide/remote/ssh) · [Контейнери розробки](https://openidea.sh/en/guide/remote/containers) · [P2P](https://openidea.sh/en/guide/remote/p2p) · [Мобільний застосунок](https://openidea.sh/en/guide/remote/mobile)

## Продуктивність

Відкриття [freqtrade](https://github.com/freqtrade/freqtrade), проєкту на Python, що містить близько 770 файлів.

| Поява вікна | Стабілізація навантаження на ЦП | Пам’ять (USS) |   Вихід   |
| :---------: | :-----------------------------: | :-----------: | :-------: |
|  **0.9 s**  |            **1.1 s**            |  **169 MB**   | **0.3 s** |

Медіана п’яти запусків із прогрітим кешем у Windows 11. Конфігурація — 32-ядерний процесор AMD і 62 ГБ оперативної пам’яті. Показник пам’яті охоплює всі дочірні процеси.

[Запустити тест самостійно →](perf/compare)

## Документація

На [openidea.sh](https://openidea.sh/en/introduction) ви знайдете посібники, відомості про підтримку мов і опис налаштувань.

Хочете написати плагін? Почніть із [короткого посібника з Rust SDK](https://openidea.sh/en/plugins/quickstart). API плагінів поки доступний у попередній версії.

## Участь у розробці

Перш ніж надіслати запит на злиття, прочитайте [посібник для учасників](CONTRIBUTING.md).

[Налаштування середовища розробки](https://openidea.sh/en/contribute/setup) · [Повідомити про помилку](https://github.com/l0ng-ai/openidea/issues) · [Політика безпеки](SECURITY.md)

## Ліцензія

[Apache 2.0](LICENSE) · [Ліцензії сторонніх компонентів](THIRD_PARTY_LICENSES.md)

---

**Долучайтеся до спільноти** · [Discord](https://discord.gg/AsZqMgxZm) · [X](https://x.com/l0ng_ai)
