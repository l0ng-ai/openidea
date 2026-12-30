<p align="center">
  <a href="https://openidea.sh">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
      <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="80">
    </picture>
  </a>
</p>

<h3 align="center">One IDE. Every Stack. Anywhere.</h3>

<p align="center">Відкрита full-stack IDE для будь-якого стека й будь-якої машини.</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest"><img src="https://img.shields.io/github/v/release/l0ng-ai/openidea?style=flat-square" alt="Release"></a>
  <a href="https://discord.gg/AsZqMgxZm"><img src="https://img.shields.io/badge/Discord-5865F2?style=flat-square&amp;logo=discord&amp;logoColor=white" alt="Discord"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue?style=flat-square" alt="Apache 2.0"></a>
</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest">Завантажити</a> ·
  <a href="https://openidea.sh/en/introduction">Документація</a> ·
  <a href="https://openidea.sh/plugins">Плагіни</a> ·
  <a href="https://openidea.sh/en/roadmap">План розвитку</a>
</p>

<p align="center">
  <sub><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ru.md">Русский</a> · Українська · <a href="README.tr.md">Türkçe</a> · <a href="README.az.md">Azərbaycanca</a> · <a href="README.ar.md">العربية</a></sub>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

OpenIDEA — full-stack IDE з ядром на Rust. Фронтенд, бекенд, мобільний застосунок і SQL пишуться в одному вікні. Доручіть роботу команді агентів, тримайте проєкт на віддаленій машині та стежте за ним із телефона. Працює на macOS, Windows і Linux.

## Встановлення

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

Інсталятори для Windows, Linux і macOS є в [останньому релізі](https://github.com/l0ng-ai/openidea/releases/latest), для кожної платформи — збірки x64 та arm64. Розкладки клавіш IntelliJ IDEA, VS Code, Eclipse і Vim вбудовані, а [налаштування можна імпортувати](https://openidea.sh/en/guide/migrate).

## Full-stack розробка

Введіть `POST /api/users` у Search Everywhere, і відкриється метод, який обробляє цей запит. Підтримуються Spring, FastAPI, Django, Laravel, ASP.NET Core, Express, NestJS і Go. Створіть запит із маршруту, зупиніться на точці зупину та погляньте на записаний рядок.

Клієнт баз даних доповнює SQL за вашою схемою та дає змогу редагувати результати на місці. Один `SELECT` може з’єднати таблиці з PostgreSQL, ClickHouse і SQLite:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/db-dark.webp">
    <img src=".github/assets/readme/db-light.webp" alt="Запит, що з’єднує таблиці трьох баз даних, і його результат" width="100%">
  </picture>
</p>

<table>
  <tr>
    <th align="left">Фронтенд</th>
    <td>TypeScript, React, Vue, Angular, Svelte, Next.js, Astro</td>
  </tr>
  <tr>
    <th align="left">Бекенд</th>
    <td>Java, Kotlin, Go, Python, C#, PHP, Ruby, Rust, C++</td>
  </tr>
  <tr>
    <th align="left">Мобільні застосунки</th>
    <td>Android із попереднім переглядом Compose, Flutter із hot reload, Swift</td>
  </tr>
  <tr>
    <th align="left">Бази даних</th>
    <td>PostgreSQL, MySQL, SQL Server, Oracle, SQLite, ClickHouse, MongoDB</td>
  </tr>
</table>

Рефакторинг, тести, покриття, профілювання, Git, pull request GitHub і Docker уже вбудовані. Підтримується понад 60 мов: [що доступно для кожної](https://openidea.sh/en/languages/index).

## Агенти

Користуйтеся агентами, на які ви вже підписані. Claude Code, Codex, Gemini CLI, GitHub Copilot, Cursor та інші, загалом майже 20, працюють одразу. Можна додати будь-якого агента з підтримкою [ACP](https://agentclientprotocol.com). OpenIDEA запускає їх під вашими обліковими записами.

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

### Доручіть велике завдання команді Swarm

Опишіть мету координатору. Він розділить роботу, поставить завдання агентам (одночасно до восьми) й об’єднає їхні гілки після рев’ю. Учасниками можуть бути різні агенти та моделі, зокрема на інших машинах через SSH. [Посібник зі Swarm](https://openidea.sh/en/guide/agents#swarms)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/swarm-dark.webp">
    <img src=".github/assets/readme/swarm-light.webp" alt="Swarm: відкриті завдання, виконавці та стан рев’ю" width="100%">
  </picture>
</p>

### Порівняйте моделі на одному завданні

Надішліть один запит кільком моделям, до восьми, кожній у власному Git worktree. Агент-суддя порівняє результати, зокрема тести, збирання та лінтер. Прийміть найкращий варіант; якщо передумаєте, його можна скасувати.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/compare-dark.webp">
    <img src=".github/assets/readme/compare-light.webp" alt="Порівняння трьох розв’язків одного завдання" width="100%">
  </picture>
</p>

### Рішення залишається за вами

- **Рев’ю за завданням, ходом або окремою зміною.** Коментуйте рядки diff і надсилайте зауваження агенту.
- **Повернення до будь-якого повідомлення.** Файли, які агент змінив після нього, теж відновляться.
- **Зміна агента на ходу.** Почніть із Claude Code, продовжте з Codex, зберігши розмову. Сеанси, розпочаті в терміналі, можна імпортувати.
- **Рутина за розкладом.** Запускайте запит щоранку за cron на своєму комп’ютері або віддаленому хості, без хмарного сервісу.
- **Видно, куди йдуть токени.** Переглядайте витрати, час і виклики інструментів для кожного ходу або експортуйте їх як трасування OpenTelemetry.

## Віддалена розробка

Відкрийте проєкт через [SSH](https://openidea.sh/en/guide/remote/ssh), у WSL, у [dev-контейнері](https://openidea.sh/en/guide/remote/containers) або через [P2P-з’єднання](https://openidea.sh/en/guide/remote/p2p) без VPN. Індексація, мовні сервери, збирання та агенти працюють поруч із кодом. Закрийте ноутбук — робота триватиме. З іншого комп’ютера можна підключитися до тих самих терміналів і сеансів.

## На телефоні

Відскануйте код, щоб підключити [застосунок для iOS або Android](https://openidea.sh/en/guide/remote/mobile) до комп’ютера. Ви побачите той самий проєкт, термінали й агентів, зокрема незбережені зміни. Дозвольте команду, дайте відповідь на запитання або почніть нове завдання. Телефон може підключатися й безпосередньо до віддаленого сервера, коли комп’ютер вимкнено. Застосунки доступні в попередній версії.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/mobile-dark.webp">
    <img src=".github/assets/readme/mobile-light.webp" alt="Застосунок на телефоні: список завдань, дозвіл команди та запитання агента" width="88%">
  </picture>
</p>

## Продуктивність

Відкриття [freqtrade](https://github.com/freqtrade/freqtrade), проєкту на Python приблизно з 770 файлів:

| Поява вікна | Готовність до роботи | Пам’ять, усі процеси |   Вихід   |
| :---------: | :------------------: | :------------------: | :-------: |
|  **0.9 s**  |      **1.1 s**       |      **169 MB**      | **0.3 s** |

Медіана 5 запусків із прогрітим кешем: Windows 11, 32-ядерний AMD, 62 ГБ ОЗП. [Запустіть тест самі](perf/compare).

## Плагіни

Встановлюйте підтримку мов і фреймворків, вікна інструментів, бази даних і теми з [каталогу](https://openidea.sh/plugins). Плагіни працюють у пісочниці WebAssembly та отримують лише дозволений вами доступ. Щоб написати власний, почніть із [посібника з Rust SDK](https://openidea.sh/en/plugins/quickstart). API плагінів поки в попередній версії.

## Спільнота

Ставте запитання та діліться відгуками в [Discord](https://discord.gg/AsZqMgxZm), стежте за розробкою в [X](https://x.com/l0ng_ai).

## Ліцензія

OpenIDEA поширюється за ліцензією [Apache License 2.0](LICENSE). Сторонні ресурси наведено в [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
