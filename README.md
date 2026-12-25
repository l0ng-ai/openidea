<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
    <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="52">
  </picture>
</h1>

OpenIDEA is an open-source IDE that combines IntelliJ IDEA's keymap and workflow with a workspace for running coding agents in parallel. It has a Rust backend and runs on macOS, Windows and Linux.

[Download](https://github.com/l0ng-ai/openidea/releases/latest) | [Documentation](https://openidea.sh/en/introduction) | [Plugins](https://openidea.sh/plugins) | [Roadmap](https://openidea.sh/en/roadmap) | [Discord](https://discord.gg/AsZqMgxZm)

English | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [Русский](README.ru.md) | [Türkçe](README.tr.md) | [Azərbaycanca](README.az.md) | [العربية](README.ar.md)

- **A complete IDE.** Code intelligence, debugger, test runner, Git, database and HTTP clients are built in.
- **60+ languages.** Java, Python, TypeScript, Go, Rust, C/C++, C#, PHP and more in one app.
- **Parallel agents.** Run Claude Code, Codex, Antigravity and others side by side, each in its own Git worktree.
- **Your own accounts.** OpenIDEA drives the agent CLIs you have installed and signed in to. It does not resell models.
- **Local or remote.** Work over SSH, in WSL or in a dev container. Agents keep running on a remote host after you disconnect.
- **Low resource use.** 169 MB of memory with a 770-file Python project open, against 2011 MB for IntelliJ IDEA ([details](#performance)).

## Install

```bash
# macOS
brew install --cask l0ng-ai/tap/openidea
```

For Windows (`.exe`, `.msi`, `.zip`), Linux (`.deb`, `.rpm`, `.AppImage`) and the macOS `.dmg`, see [Releases](https://github.com/l0ng-ai/openidea/releases/latest). All are available for x64 and arm64.

## Sponsors

<table>
  <tr>
    <td width="180" align="center"><a href="https://openidea.hualong-ai.com/"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/hualong-dark.png"><img src=".github/assets/hualong.png" alt="HuaLongAI" width="120"></picture></a></td>
    <td>Thanks to <strong>HuaLongAI</strong> for sponsoring this project!<br>HuaLongAI is a stable, efficient API relay service for Codex, DeepSeek and Claude models, with 100% direct access to official sources, undiluted models and an average SLA above 99.2%. It offers transparent, token-level billing you can verify line by line, plus enterprise contracts and invoices. <a href="https://openidea.hualong-ai.com/">Sign up through OpenIDEA to get $2 in free credit.</a></td>
  </tr>
</table>

## Languages

| Language                                                                                                                                                                                                                              | Language server                    | Debugger                  | Tests                             | Coverage | Profiler |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------- | --------------------------------- | :------: | :------: |
| <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/expui/fileTypes/java_dark.svg"><img src="src/ui/expui/fileTypes/java.svg" width="16" height="16" alt=""></picture>&nbsp;&nbsp;Java                               | java-analyzer, Eclipse JDT LS      | java-analyzer, java-debug | JUnit, TestNG                     |    ✓     |    ✓     |
| <img src="src/ui/brands/kotlin.svg" width="16" height="16" alt="">&nbsp;&nbsp;Kotlin                                                                                                                                                  | Kotlin LSP                         | kotlin-debug-adapter      | JUnit, TestNG                     |    ✓     |    ✓     |
| <img src="src/ui/brands/python.svg" width="16" height="16" alt="">&nbsp;&nbsp;Python                                                                                                                                                  | basedpyright, Pyright, ty, Pyrefly | debugpy                   | pytest, unittest                  |    ✓     |    ✓     |
| <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/expui/fileTypes/typeScript_dark.svg"><img src="src/ui/expui/fileTypes/typeScript.svg" width="16" height="16" alt=""></picture>&nbsp;&nbsp;TypeScript, JavaScript | vtsls, typescript-language-server  | vscode-js-debug           | Jest, Vitest, Playwright, Cypress |    ✓     |    ✓     |
| <img src="src/ui/brands/go.svg" width="16" height="16" alt="">&nbsp;&nbsp;Go                                                                                                                                                          | gopls                              | Delve                     | `go test`, testify                |    ✓     |          |
| <img src="src/ui/brands/rust.svg" width="16" height="16" alt="">&nbsp;&nbsp;Rust                                                                                                                                                      | rust-analyzer                      | CodeLLDB                  | `cargo test`, nextest             |    ✓     |  Linux   |
| <img src="src/ui/brands/cpp.svg" width="16" height="16" alt="">&nbsp;&nbsp;C,&nbsp;C++                                                                                                                                                | clangd                             | lldb-dap, GDB             | CTest                             |          |  Linux   |
| <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/brands/dotnet_dark.svg"><img src="src/ui/brands/dotnet.svg" width="16" height="16" alt=""></picture>&nbsp;&nbsp;C#                                               | Roslyn, csharp-ls                  | netcoredbg                | xUnit, NUnit, MSTest              |    ✓     |    ✓     |
| <img src="src/ui/brands/php.svg" width="16" height="16" alt="">&nbsp;&nbsp;PHP                                                                                                                                                        | Intelephense, PHPantom, Phpactor   | Xdebug                    | PHPUnit, Pest                     |    ✓     |          |
| <img src="src/ui/brands/ruby.svg" width="16" height="16" alt="">&nbsp;&nbsp;Ruby                                                                                                                                                      | Ruby LSP, Solargraph               | rdbg                      | Minitest, RSpec                   |    ✓     |          |
| <img src="src/ui/brands/swift.svg" width="16" height="16" alt="">&nbsp;&nbsp;Swift                                                                                                                                                    | sourcekit-lsp                      | lldb-dap                  | XCTest, Swift Testing             |    ✓     |          |

60+ languages in total, including Vue, Svelte, Astro, Dart, Scala, Elixir, Zig, Lua and SQL: see the [full list](https://openidea.sh/en/languages/index#support-matrix).

| Area          | Frameworks and platforms                                     |
| ------------- | ------------------------------------------------------------ |
| JVM           | Spring, Micronaut, JAX-RS, MyBatis                           |
| Python        | Django, Flask, FastAPI, Jupyter                              |
| Web           | React, Vue, Angular, Svelte, Astro, Express, NestJS, Fastify |
| PHP, Ruby     | Laravel, Symfony, Rails                                      |
| .NET          | ASP.NET Core, Aspire, EF Core                                |
| Mobile, games | Android with Compose preview, Flutter, Unity, Godot          |

## Built-in tools

| Tool        | Highlights                                                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Search      | Search Everywhere, structural search and replace, HTTP endpoints by path                                                       |
| Debugger    | Conditional breakpoints, inline values, attach to process; class reloading, stream tracing and heap analysis for the JVM       |
| Git         | Partial commits, changelists, shelf, interactive rebase, three-way merge, local history                                        |
| GitHub      | Review, comment on and create pull requests                                                                                    |
| Database    | PostgreSQL, MySQL, SQL Server, Oracle, SQLite, ClickHouse, Snowflake, DuckDB; query plans, ER diagrams, joins across databases |
| HTTP client | Runs IntelliJ-format `.http` files                                                                                             |
| Containers  | Docker and Docker Compose                                                                                                      |
| Keymaps     | IntelliJ IDEA, VS Code, Eclipse; Vim mode that reads `.ideavimrc`                                                              |
| Plugins     | Nearly 400 in the [marketplace](https://openidea.sh/plugins), sandboxed with WebAssembly                                       |

## Coding agents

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

Hermes Agent, Jcode and OMP are supported too, as is any other agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com). See the [setup guide](https://openidea.sh/en/guide/agents#supported-agents).

| Feature                                                              | What it does                                                                                  |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Parallel tasks                                                       | Run each task in a new Git worktree, or in your current checkout                              |
| Task status                                                          | See which tasks are running, need input or are ready to review                                |
| Diff review                                                          | Review the changes of a task or of its last turn, and send comments on them back to the agent |
| Rollback                                                             | Return to an earlier message; the files the agent changed are restored too                    |
| Model comparison                                                     | Send one prompt to up to eight models and compare the results side by side                    |
| Agent handoff                                                        | Continue a conversation with a different agent                                                |
| Session import                                                       | Continue a session you started in a terminal                                                  |
| [Swarm](https://openidea.sh/en/guide/agents#swarms)                  | Let a coordinator split a task among several agents, on this machine or others over SSH       |
| [Automations](https://openidea.sh/en/guide/agents#agent-automations) | Run tasks on a cron schedule, without a cloud service                                         |
| [Mobile](https://openidea.sh/en/guide/remote/mobile)                 | Follow tasks and answer agents from iOS or Android (preview)                                  |

## Remote development

Indexing, language servers, builds and agents run next to the code.

| Connect through                                                  | Notes                                                  |
| ---------------------------------------------------------------- | ------------------------------------------------------ |
| [SSH](https://openidea.sh/en/guide/remote/ssh)                   | Linux, macOS and Windows hosts                         |
| WSL                                                              | Opens the distribution directly, without SSH           |
| [Dev containers](https://openidea.sh/en/guide/remote/containers) | Uses the project's `devcontainer.json`                 |
| [Peer to peer](https://openidea.sh/en/guide/remote/p2p)          | Reaches Linux and macOS hosts behind NAT without a VPN |
| [Browser](https://openidea.sh/en/guide/web-server)               | Served by your own machine                             |
| [iOS and Android](https://openidea.sh/en/guide/remote/mobile)    | Follow and answer agent tasks; preview                 |

## Performance

Opening [freqtrade](https://github.com/freqtrade/freqtrade) (Python, about 770 files):

|                       | OpenIDEA | IntelliJ IDEA 2026.2.3 |
| --------------------- | -------: | ---------------------: |
| Project window shown  |    0.9 s |                  3.1 s |
| Ready (CPU settled)   |    1.1 s |                 13.2 s |
| Memory, all processes |   169 MB |                2011 MB |

Warm caches, median of 5 runs, default settings, Windows 11, 32-core AMD, 62 GB RAM. IDEA analyses Python more deeply, so the work done before "ready" differs. Method and scripts: [`perf/compare`](perf/compare).

## License

[Apache 2.0](LICENSE). Not affiliated with JetBrains; IntelliJ IDEA is a trademark of JetBrains s.r.o.
