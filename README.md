# OpenIDEA

**One IDE. Every Stack. Anywhere.**

An open-source, full-stack IDE with a Rust core, for macOS, Windows and Linux.

`Full-stack` `Multi-agent` `Remote` `Mobile` `Lightweight` `Plugins`

[Download](https://github.com/l0ng-ai/openidea/releases/latest) · [Documentation](https://openidea.sh/en/introduction) · [Plugins](https://openidea.sh/plugins) · [Roadmap](https://openidea.sh/en/roadmap) · [Discord](https://discord.gg/AsZqMgxZm) · [X](https://x.com/l0ng_ai)

English · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [Русский](README.ru.md) · [Українська](README.uk.md) · [Türkçe](README.tr.md) · [Azərbaycanca](README.az.md) · [العربية](README.ar.md)

## Install

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

Installers for Windows, Linux and macOS: [GitHub Releases](https://github.com/l0ng-ai/openidea/releases/latest). Available for x64 and arm64.

## Full-stack development

| Area            | Stack                                                              |
| --------------- | ------------------------------------------------------------------ |
| **Front end**   | JavaScript, TypeScript, React, Vue, Angular, Svelte                |
| **Back end**    | Java, Kotlin, Go, Python, C#, PHP, Ruby, Rust                      |
| **Mobile apps** | Android, Jetpack Compose, Flutter, Swift                           |
| **Databases**   | PostgreSQL, MySQL, SQL Server, Oracle, SQLite, ClickHouse, MongoDB |

- **Code intelligence** · Completion, navigation, refactoring and inspections for [60+ languages](https://openidea.sh/en/languages/index); depth varies by language
- **Endpoint index** · Find handlers by HTTP method and path; generate requests from routes
- **Run and debug** · Breakpoints, tests, coverage and profiling
- **Data tools** · SQL completion, data editing, query plans, ER diagrams and joins across data sources
- **Engineering tools** · Git, GitHub pull requests, terminal, HTTP client and Docker

## Multi-agent workflows

Nearly 20 [agents](https://openidea.sh/en/guide/agents) built in, including Claude Code, Codex, Gemini CLI, GitHub Copilot and Cursor. Others connect over [ACP](https://agentclientprotocol.com). Uses your existing accounts; no model resale.

**Orchestrate**

- **Swarm** · A coordinator splits, assigns, reviews and combines the work of up to 8 concurrent members
- **Mixed teams** · Combine agents, models and effort levels; members can run on several SSH hosts
- **Compare** · Run up to 8 attempts at one task in parallel, with a judge agent to help evaluate them
- **Automations** · Cron, one-shot and recurring tasks, scheduled locally or on a remote host

**Control**

- **Isolation** · A separate Git worktree for a task
- **Review** · Changes by task, turn or hunk; keep or undo each hunk
- **Rollback** · Return to any message and restore the files the agent changed since
- **Handoff** · Switch agents within a conversation and pass on the context

**Manage**

- **Resources** · Skills, memory, plugins and model providers in one place
- **Observability** · Tokens, timing and tool calls, with OpenTelemetry export

## Remote development

Indexing, language servers, builds, debugging and agents run on the host that holds the project.

- **Connections** · [SSH](https://openidea.sh/en/guide/remote/ssh), WSL, [dev containers](https://openidea.sh/en/guide/remote/containers) and [P2P](https://openidea.sh/en/guide/remote/p2p)
- **Persistent sessions** · Terminals, runs and agents keep going after a disconnect by default
- **Continuity** · Reconnect to the same project and sessions from another computer

## Mobile

[iOS and Android clients](https://openidea.sh/en/guide/remote/mobile), in preview.

- **Sync** · Projects, terminals, agent tasks and unsaved edits from the desktop
- **Respond** · Follow progress, answer permission requests and start tasks
- **Direct connection** · Reach a remote host over P2P or SSH, with no desktop online

## Performance

| Project window | Project ready | Memory |  Quit |
| -------------: | ------------: | -----: | ----: |
|          0.9 s |         1.1 s | 169 MB | 0.3 s |

<sub>[freqtrade](https://github.com/freqtrade/freqtrade), about 770 files; warm caches, median of 5 runs; Windows 11, 32-core AMD, 62 GB RAM; memory is the total of all processes. [Method](perf/compare)</sub>

## Plugins

- **Extend** · Languages, frameworks, tool windows, editors, data sources and themes
- **Isolate** · WebAssembly sandbox, explicit permissions, loaded on demand
- **Build** · Rust SDK and the `openidea-plugin` CLI; the API is in preview

[Browse plugins](https://openidea.sh/plugins) · [Build a plugin](https://openidea.sh/en/plugins/quickstart)

## Community

[Discord](https://discord.gg/AsZqMgxZm) · [X](https://x.com/l0ng_ai)

## Sponsors

**[HuaLongAI](https://openidea.hualong-ai.com/)** · A stable, efficient API relay service for Codex, DeepSeek and Claude models, with 100% direct access to official sources, undiluted models and an average SLA above 99.2%. It offers transparent, token-level billing you can verify line by line, plus enterprise contracts and invoices. [Sign up through OpenIDEA to get $2 in free credit.](https://openidea.hualong-ai.com/)

## License

[Apache 2.0](LICENSE). Third-party resources are listed in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
