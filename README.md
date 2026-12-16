<p align="center">
  <a href="https://openidea.sh">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
      <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="56">
    </picture>
  </a>
  <br>
  <strong>One IDE. Every Stack. Anywhere.</strong>
</p>

<p align="center">
  An open-source IDE built in Rust. Work locally or remotely, on your own or with AI agents.
</p>

<p align="center">
  <a href="#languages-and-frameworks"><code>60+&nbsp;languages</code></a>
  <a href="#coding-agents"><code>20&nbsp;agents</code></a>
  <a href="#plugins"><code>200+&nbsp;plugins</code></a>
</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest"><strong>Download</strong></a> ·
  <a href="https://openidea.sh/en/introduction">Docs</a> ·
  <a href="#benchmark">Benchmark</a> ·
  <a href="#community">Community</a>
  <br>
  <sub>English · <a href="README.zh-CN.md">简体中文</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.ru.md">Русский</a> · <a href="README.ja.md">日本語</a></sub>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

## Installation

- **Desktop** · [Download for macOS, Windows or Linux](https://github.com/l0ng-ai/openidea/releases/latest) · [Installation guide](https://openidea.sh/en/guide/install)
- **Mobile** · [Build and pair on iOS or Android](mobile/README.md)

**macOS · Homebrew**

```bash
brew install --cask l0ng-ai/tap/openidea
```

## Development tools

Press <kbd>Shift</kbd> twice to open [Search Everywhere](https://openidea.sh/en/guide/search). Find files, classes and symbols,
or enter `POST /api/users` to jump to the handler for that route.

> `Video placeholder · 15 s` Change a method signature → Preview edits across files → Run tests with coverage

- **Navigation** · Trace calls to their definitions. Get completions, inspections and quick fixes as you edit.
- **Refactoring** · Preview changes to callers across files before applying a new method signature.
  Available [refactorings](https://openidea.sh/en/guide/refactoring) vary by language.
- **Testing and debugging** · Jump from a failed test to its source, see line coverage and
  [debug in over 20 languages](https://openidea.sh/en/guide/debugging).
- **Profiling** · Identify slow functions and their callers with [flame graphs and call trees](https://openidea.sh/en/guide/profiler).
- **API testing** · Generate HTTP requests from routes, check database writes and inspect Docker logs.
- **Code review** · Inspect Git diffs and open or review [GitHub pull requests](https://openidea.sh/en/guide/github).

Choose from six keymaps or [import your settings](https://openidea.sh/en/guide/migrate) to keep your shortcuts,
colour schemes, live templates and run configurations.

## Languages and frameworks

A web client, backend service and mobile app can share a project. OpenIDEA detects their build tools and run
configurations. The same shortcuts work across stacks for search, testing and debugging.

> `Screenshot placeholder · 16:9` React component and Spring controller side by side, with SQL results below

| Area                 | Examples                                                                                                   |
| -------------------- | ---------------------------------------------------------------------------------------------------------- |
| **Web**              | Edit React, Vue, Angular and Svelte components. Debug JavaScript and TypeScript in browsers and Node.js.   |
| **Java and Kotlin**  | Import Maven and Gradle projects, analyse dependencies and generate HTTP requests from Spring controllers. |
| **Backend services** | Debug Go services, browse FastAPI and Laravel routes and run Ruby on Rails tests.                          |
| **.NET**             | Explore C# and F# solutions, manage NuGet packages, build, test and debug projects.                        |
| **Mobile**           | Switch Android build variants, run Swift apps in the iOS simulator and hot reload Flutter apps.            |
| **Systems**          | Build and test C/C++ with CMake and CTest, run Rust projects with Cargo and debug Rust and Zig programs.   |
| **Data analysis**    | Manage Python environments, run Jupyter notebooks and view Matplotlib plots.                               |
| **Databases**        | Get schema-aware SQL completion and edit data in PostgreSQL, MySQL and SQLite.                             |
| **Games**            | Edit C# scripts for Unity and run or debug individual Godot scenes.                                        |

[Code intelligence, toolchains and debugging for 60+ languages](https://openidea.sh/en/languages/index)

## Coding agents

OpenIDEA supports [20 coding agents](https://openidea.sh/en/guide/agents), including Claude Code, Codex and Gemini CLI.
Additional agents can connect through ACP.

> `Video placeholder · 20 s` Assign tasks in a swarm → Track dependencies and progress → Review diffs

- **Coordination** · Up to eight members of a [swarm](https://openidea.sh/en/guide/agents#swarms) can develop, test and review
  code in parallel across local and SSH hosts. A live graph shows progress and dependencies.
- **Model comparison** · Run the same prompt across models in separate Git worktrees. Review diffs side by side,
  ask another model to evaluate them or switch implementations after accepting one.
- **Project context** · Manage [skills, rules and memory](https://openidea.sh/en/guide/agent-resources) in one place.
  With the built-in [MCP server](https://openidea.sh/en/guide/mcp) enabled, agents can query the project index,
  read diagnostics and apply refactorings.
- **Review and rollback** · Handle permissions per task. Inspect or undo changes from the entire task or the last turn.
  Rewind to a message to restore the code at that point.
- **Automation** · [Schedule tasks](https://openidea.sh/en/guide/agents#agent-automations) locally or on a remote host,
  such as a daily investigation of failed builds.

## Remote development and mobile

Start a remote build on a laptop, close the lid and check the same terminal on a phone. Reconnecting from another
computer restores the session, including unsaved edits.

> `Video placeholder · 20 s` Start a remote build → Check the terminal on a phone → Resume on another computer

- **Project host** · Connect over SSH, use WSL or a dev container, or pair with a host over an
  [encrypted peer-to-peer connection](https://openidea.sh/en/guide/remote/p2p). Indexing, language servers,
  builds and debugging run where the project lives.
- **Session recovery** · While the [remote backend](https://openidea.sh/en/guide/remote/server) is running,
  terminals, tests and agent tasks continue after a window closes or a connection drops.
- **Mobile access** · Authorize an SSH host once from the desktop. The [iOS and Android apps](mobile/README.md)
  can then connect directly to the running backend to resume conversations, respond to permission requests
  or start tasks, even with the desktop off.

## Plugins

Browse and install over 200 [marketplace plugins](https://openidea.sh/plugins) in **Settings › Plugins**.

> `Screenshot placeholder · 16:9` Marketplace search results and the Spring Beans Navigator details page

- **Community plugins** · Spring Beans Navigator shows dependencies, MyBatis Duo links code to XML mappings
  and Kube Explorer lists cluster resources.
- **Extensions** · Plugins can add completions, inspections and tool windows. They can also expose tools to agents through
  [MCP](https://openidea.sh/en/plugins/guides/mcp).
- **Runtime** · Plugin code runs in a WebAssembly sandbox, loads on demand and unloads after five idle minutes by default.
  Themes, icons and language definitions require no code.
- **Publishing** · [Create a plugin](https://openidea.sh/en/plugins/quickstart) with `openidea-plugin new` and publish it
  to the community or a [private marketplace](https://openidea.sh/en/plugins/publishing/self-hosted).
  The plugin API is in preview.

## Benchmark

We measured startup and memory use on Windows 11 with [freqtrade](https://github.com/freqtrade/freqtrade),
a Python project of about 770 files. Each figure is the median of five runs with warm caches.

| Project window | Ready     | Private memory |
| -------------- | --------- | -------------- |
| **0.9 s**      | **1.1 s** | **169 MB**     |

OpenIDEA maintains a project index in the background and skips unchanged files when reopening a project.
Search Everywhere returns indexed files and symbols while language servers start, then adds their results as they arrive.

<details>
<summary>Additional metrics, test environment and methodology</summary>

| Metric               | Median       |
| -------------------- | ------------ |
| CPU time until ready | 2.4 s        |
| Idle CPU             | 4% of a core |
| Quit time            | 0.3 s        |

The test used a release build from `main` on a 32-core AMD processor with 62 GB of RAM.
The IDE counts as ready when CPU usage settles. Private memory is the sum of unique set sizes (USS) across all processes.

> `Video placeholder · Real time` Reopen freqtrade → Search for files and symbols while language servers start

[Reproduce the benchmark](perf/compare) · [Latency budgets for typing, completion and large files](perf/budgets.json)

</details>

## Sponsors

<table>
  <tr>
    <td width="180" align="center"><a href="https://openidea.hualong-ai.com/"><img src=".github/assets/hualong.png" alt="HuaLongAI" width="150"></a></td>
    <td>Thanks to <strong>HuaLongAI</strong> for sponsoring this project!<br>HuaLongAI is a stable, efficient API relay service for Codex, DeepSeek and Claude models, with 100% direct access to official sources, undiluted models and an average SLA above 99.2%. It offers transparent, token-level billing you can verify line by line, plus enterprise contracts and invoices. <a href="https://openidea.hualong-ai.com/">Sign up through OpenIDEA to get $2 in free credit.</a></td>
  </tr>
</table>

## Community

[Discord](https://discord.gg/AsZqMgxZm) · [Contributing](CONTRIBUTING.md) · [Development setup](https://openidea.sh/en/contribute/setup)

<details>
<summary>QQ group (959996167) and WeChat group</summary>

<img src=".github/assets/qq-group-qr.png" alt="OpenIDEA QQ group QR code" width="150">
<img src=".github/assets/wechat-group-7.png" alt="OpenIDEA WeChat group QR code" width="150">

</details>

## License

[Apache 2.0](LICENSE). Bundled third-party assets are listed in [`THIRD_PARTY_LICENSES.md`](THIRD_PARTY_LICENSES.md).
