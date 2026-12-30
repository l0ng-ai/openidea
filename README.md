<p align="center">
  <a href="https://openidea.sh">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
      <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="80">
    </picture>
  </a>
</p>

<h3 align="center">One IDE. Every Stack. Anywhere.</h3>

<p align="center">The open-source IDE for every stack, on any machine.</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest"><img src="https://img.shields.io/github/v/release/l0ng-ai/openidea?style=flat-square" alt="Release"></a>
  <a href="https://discord.gg/AsZqMgxZm"><img src="https://img.shields.io/badge/Discord-5865F2?style=flat-square&amp;logo=discord&amp;logoColor=white" alt="Discord"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue?style=flat-square" alt="Apache 2.0"></a>
</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest">Download</a> ·
  <a href="https://openidea.sh/en/introduction">Docs</a> ·
  <a href="https://openidea.sh/plugins">Plugins</a> ·
  <a href="https://openidea.sh/en/roadmap">Roadmap</a>
</p>

<p align="center">
  <sub>English · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ru.md">Русский</a> · <a href="README.uk.md">Українська</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.az.md">Azərbaycanca</a> · <a href="README.ar.md">العربية</a></sub>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

OpenIDEA is a full-stack IDE with a Rust core. Write the front end, the back end, the mobile app and the SQL in one window. Hand work to a team of coding agents, keep the project on a remote machine, and check on it from your phone. It runs on macOS, Windows and Linux.

## Installation

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

For Windows, Linux or a macOS disk image, download the [latest release](https://github.com/l0ng-ai/openidea/releases/latest). Every platform has x64 and arm64 builds. Keymaps for IntelliJ IDEA, VS Code, Eclipse and Vim are built in, and you can [import your settings](https://openidea.sh/en/guide/migrate).

## Full-stack development

Type `POST /api/users` into Search Everywhere to open the method that handles it, in Spring, FastAPI, Django, Laravel, ASP.NET Core, Express, NestJS or Go. Generate a request from the route, stop at a breakpoint, then look at the row it wrote.

The database client completes SQL from your schema and lets you edit results in place. One `SELECT` can join tables in PostgreSQL, ClickHouse and SQLite:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/db-dark.webp">
    <img src=".github/assets/readme/db-light.webp" alt="A query joining tables from three databases, with its results" width="100%">
  </picture>
</p>

<table>
  <tr>
    <th align="left">Front end</th>
    <td>TypeScript, React, Vue, Angular, Svelte, Next.js, Astro</td>
  </tr>
  <tr>
    <th align="left">Back end</th>
    <td>Java, Kotlin, Go, Python, C#, PHP, Ruby, Rust, C++</td>
  </tr>
  <tr>
    <th align="left">Mobile apps</th>
    <td>Android with Compose previews, Flutter with hot reload, Swift</td>
  </tr>
  <tr>
    <th align="left">Databases</th>
    <td>PostgreSQL, MySQL, SQL Server, Oracle, SQLite, ClickHouse, MongoDB</td>
  </tr>
</table>

Refactoring, tests, coverage, profiling, Git, GitHub pull requests and Docker are built in. More than 60 languages are supported; [see what each one offers](https://openidea.sh/en/languages/index).

## Coding agents

Use the agents you already pay for. Claude Code, Codex, Gemini CLI, GitHub Copilot, Cursor and more than a dozen others work out of the box, and any agent that speaks [ACP](https://agentclientprotocol.com) can be added. OpenIDEA runs them with your own accounts.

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

### Give a large task to a swarm

Describe the goal to a coordinator. It splits the work, briefs up to eight agents at a time and has their branches reviewed before combining them. Members can be different agents and models, and can run on other machines over SSH. [Swarm guide](https://openidea.sh/en/guide/agents#swarms)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/swarm-dark.webp">
    <img src=".github/assets/readme/swarm-light.webp" alt="A swarm with open tasks, their owners and review states" width="100%">
  </picture>
</p>

### Compare models on the same task

Send one prompt to as many as eight models, each in its own Git worktree. A judge agent compares the results, including tests, build and lint. Accept the one you like, and revert it if you change your mind.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/compare-dark.webp">
    <img src=".github/assets/readme/compare-light.webp" alt="A scorecard comparing three attempts at one task" width="100%">
  </picture>
</p>

### Stay in control

- **Review by task, turn or change.** Comment on lines of the diff and send them back to the agent.
- **Go back to any message.** Files the agent changed after it are restored too.
- **Switch agents halfway.** Start with Claude Code, continue with Codex, and keep the conversation. Sessions started in a terminal can be imported.
- **Schedule the routine work.** Run a prompt every morning with cron, on your computer or a remote host, without a cloud service.
- **See where the tokens go.** Inspect usage, timing and tool calls for each turn, or export them as OpenTelemetry traces.

## Remote development

Open a project over [SSH](https://openidea.sh/en/guide/remote/ssh), in WSL, in a [dev container](https://openidea.sh/en/guide/remote/containers), or through a [peer-to-peer connection](https://openidea.sh/en/guide/remote/p2p) that needs no VPN. Indexing, language servers, builds and agents run next to the code. Close your laptop and they keep going; reconnect from another computer to the same terminals and sessions.

## On your phone

Scan a code to connect the [iOS or Android app](https://openidea.sh/en/guide/remote/mobile) to your computer. You see the same project, terminals and agents, including unsaved edits. Approve a command, answer a question or start a new task. The phone can also connect straight to a remote server while your computer is off. The apps are in preview.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/mobile-dark.webp">
    <img src=".github/assets/readme/mobile-light.webp" alt="The phone app showing the task list, a command approval and a question from an agent" width="88%">
  </picture>
</p>

## Performance

Opening [freqtrade](https://github.com/freqtrade/freqtrade), a Python project with about 770 files:

| Window appears | Ready to work | Memory, all processes |   Quit    |
| :------------: | :-----------: | :-------------------: | :-------: |
|   **0.9 s**    |   **1.1 s**   |      **169 MB**       | **0.3 s** |

Median of 5 runs with warm caches on Windows 11, 32-core AMD, 62 GB RAM. [Run the benchmark yourself](perf/compare).

## Plugins

Install language support, frameworks, tool windows, databases and themes from the [marketplace](https://openidea.sh/plugins). Plugins run in a WebAssembly sandbox and can use only what you allow. To write one, start with the [Rust SDK quickstart](https://openidea.sh/en/plugins/quickstart). The plugin API is in preview.

## Community

Ask questions and share feedback on [Discord](https://discord.gg/AsZqMgxZm), or follow development on [X](https://x.com/l0ng_ai).

## Sponsors

<table>
  <tr>
    <td width="180" align="center"><a href="https://openidea.hualong-ai.com/"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/hualong-dark.png"><img src=".github/assets/hualong.png" alt="HuaLongAI" width="120"></picture></a></td>
    <td>Thanks to <strong>HuaLongAI</strong> for sponsoring this project!<br>HuaLongAI is a stable, efficient API relay service for Codex, DeepSeek and Claude models, with 100% direct access to official sources, undiluted models and an average SLA above 99.2%. It offers transparent, token-level billing you can verify line by line, plus enterprise contracts and invoices. <a href="https://openidea.hualong-ai.com/">Sign up through OpenIDEA to get $2 in free credit.</a></td>
  </tr>
</table>

## License

OpenIDEA is released under the [Apache License 2.0](LICENSE). Bundled third-party resources are listed in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
