<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
    <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="52">
  </picture>
</h1>

OpenIDEA 是一款开源 IDE，既沿用 IntelliJ IDEA 的快捷键和操作方式，也提供并行运行编程智能体的工作区。后端用 Rust 编写，支持 macOS、Windows 和 Linux。

[下载](https://github.com/l0ng-ai/openidea/releases/latest) | [文档](https://openidea.sh/zh/introduction) | [插件](https://openidea.sh/plugins) | [路线图](https://openidea.sh/zh/roadmap) | [社区](#社区)

[English](README.md) | 简体中文 | [日本語](README.ja.md) | [Русский](README.ru.md) | [Türkçe](README.tr.md) | [Azərbaycanca](README.az.md) | [العربية](README.ar.md)

- **完整的 IDE。** 内置代码智能、调试器、测试、Git、数据库和 HTTP 客户端。
- **60 多种语言。** 一个应用支持 Java、Python、TypeScript、Go、Rust、C/C++、C#、PHP 等。
- **智能体并行。** 同时运行 Claude Code、Codex、Antigravity 等智能体，每个任务使用独立的 Git worktree。
- **使用自己的账号。** OpenIDEA 调用你已安装并登录的智能体命令行工具，不转售模型。
- **本地或远程。** 支持 SSH、WSL 和开发容器；断开连接后，远程主机上的智能体会继续运行。
- **资源占用低。** 打开一个 770 个文件的 Python 项目占用 169 MB 内存，IntelliJ IDEA 为 2011 MB（[测试说明](#性能)）。

## 安装

```bash
# macOS
brew install --cask l0ng-ai/tap/openidea
```

Windows（`.exe`、`.msi`、`.zip`）、Linux（`.deb`、`.rpm`、`.AppImage`）和 macOS `.dmg` 见[发布页](https://github.com/l0ng-ai/openidea/releases/latest)，均提供 x64 和 arm64 版本。国内可使用 [CNB 镜像](https://cnb.cool/l0ng-ai/openidea/-/releases)。

## 项目赞助商

<table>
  <tr>
    <td width="180" align="center"><a href="https://openidea.hualong-ai.com/"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/hualong-dark.png"><img src=".github/assets/hualong.png" alt="华龙算力" width="120"></picture></a></td>
    <td>感谢 <strong>华龙算力（HuaLongAI）</strong> 赞助本项目！<br>华龙算力是一家稳定、高效的 API 中转服务商，主营 Codex、DeepSeek 与 Claude 系列模型。100% 官方源直供，不掺假，平均 SLA 高于 99.2%。计费透明，Token 级账单可逐笔核验，支持企业合同与发票。 <a href="https://openidea.hualong-ai.com/">通过 OpenIDEA 专属链接注册，即可获赠 2 美元使用额度。</a></td>
  </tr>
</table>

## 语言支持

| 语言                                                                                                                                                                                                                                  | 语言服务器                         | 调试器                    | 测试                              | 覆盖率 | 性能分析 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------- | --------------------------------- | :----: | :------: |
| <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/expui/fileTypes/java_dark.svg"><img src="src/ui/expui/fileTypes/java.svg" width="16" height="16" alt=""></picture>&nbsp;&nbsp;Java                               | java-analyzer、Eclipse JDT LS      | java-analyzer、java-debug | JUnit、TestNG                     |   ✓    |    ✓     |
| <img src="src/ui/brands/kotlin.svg" width="16" height="16" alt="">&nbsp;&nbsp;Kotlin                                                                                                                                                  | Kotlin LSP                         | kotlin-debug-adapter      | JUnit、TestNG                     |   ✓    |    ✓     |
| <img src="src/ui/brands/python.svg" width="16" height="16" alt="">&nbsp;&nbsp;Python                                                                                                                                                  | basedpyright、Pyright、ty、Pyrefly | debugpy                   | pytest、unittest                  |   ✓    |    ✓     |
| <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/expui/fileTypes/typeScript_dark.svg"><img src="src/ui/expui/fileTypes/typeScript.svg" width="16" height="16" alt=""></picture>&nbsp;&nbsp;JavaScript、TypeScript | vtsls、typescript-language-server  | vscode-js-debug           | Jest、Vitest、Playwright、Cypress |   ✓    |    ✓     |
| <img src="src/ui/brands/go.svg" width="16" height="16" alt="">&nbsp;&nbsp;Go                                                                                                                                                          | gopls                              | Delve                     | `go test`、testify                |   ✓    |          |
| <img src="src/ui/brands/rust.svg" width="16" height="16" alt="">&nbsp;&nbsp;Rust                                                                                                                                                      | rust-analyzer                      | CodeLLDB                  | `cargo test`、nextest             |   ✓    |  Linux   |
| <img src="src/ui/brands/cpp.svg" width="16" height="16" alt="">&nbsp;&nbsp;C、C++                                                                                                                                                     | clangd                             | lldb-dap、GDB             | CTest                             |        |  Linux   |
| <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/brands/dotnet_dark.svg"><img src="src/ui/brands/dotnet.svg" width="16" height="16" alt=""></picture>&nbsp;&nbsp;C#                                               | Roslyn、csharp-ls                  | netcoredbg                | xUnit、NUnit、MSTest              |   ✓    |    ✓     |
| <img src="src/ui/brands/php.svg" width="16" height="16" alt="">&nbsp;&nbsp;PHP                                                                                                                                                        | Intelephense、PHPantom、Phpactor   | Xdebug                    | PHPUnit、Pest                     |   ✓    |          |
| <img src="src/ui/brands/ruby.svg" width="16" height="16" alt="">&nbsp;&nbsp;Ruby                                                                                                                                                      | Ruby LSP、Solargraph               | rdbg                      | Minitest、RSpec                   |   ✓    |          |
| <img src="src/ui/brands/swift.svg" width="16" height="16" alt="">&nbsp;&nbsp;Swift                                                                                                                                                    | sourcekit-lsp                      | lldb-dap                  | XCTest、Swift Testing             |   ✓    |          |

共支持 60 多种语言，还包括 Vue、Svelte、Astro、Dart、Scala、Elixir、Zig、Lua、SQL 等，见[完整列表](https://openidea.sh/zh/languages/index)。

| 领域       | 框架与平台                                                   |
| ---------- | ------------------------------------------------------------ |
| JVM        | Spring、Micronaut、JAX-RS、MyBatis                           |
| Python     | Django、Flask、FastAPI、Jupyter                              |
| Web        | React、Vue、Angular、Svelte、Astro、Express、NestJS、Fastify |
| PHP、Ruby  | Laravel、Symfony、Rails                                      |
| .NET       | ASP.NET Core、Aspire、EF Core                                |
| 移动与游戏 | Android（含 Compose 预览）、Flutter、Unity、Godot            |

## 内置工具

| 工具        | 主要功能                                                                                                    |
| ----------- | ----------------------------------------------------------------------------------------------------------- |
| 搜索        | 随处搜索、结构化搜索与替换、按路径搜索 HTTP 接口                                                            |
| 调试器      | 条件断点、内联变量值、附加到进程；JVM 支持类重载、Stream 跟踪和堆分析                                       |
| Git         | 部分提交、变更列表、搁置、交互式变基、三方合并、本地历史                                                    |
| GitHub      | 审查、评论和创建 PR                                                                                         |
| 数据库      | PostgreSQL、MySQL、SQL Server、Oracle、SQLite、ClickHouse、Snowflake、DuckDB；执行计划、ER 图、跨数据库联表 |
| HTTP 客户端 | 运行 IntelliJ 格式的 `.http` 文件                                                                           |
| 容器        | Docker 和 Docker Compose                                                                                    |
| 快捷键      | IntelliJ IDEA、VS Code、Eclipse；Vim 模式可读取 `.ideavimrc`                                                |
| 插件        | [插件市场](https://openidea.sh/plugins)有近 400 个插件，在 WebAssembly 沙箱中运行                           |

## 编程智能体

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

还支持 Hermes Agent、Jcode、OMP，以及其他使用 [Agent Client Protocol](https://agentclientprotocol.com) 的智能体。配置方法见[智能体指南](https://openidea.sh/zh/guide/agents)。

| 功能                                                           | 说明                                                              |
| -------------------------------------------------------------- | ----------------------------------------------------------------- |
| 并行任务                                                       | 每个任务可以在新的 Git worktree 中运行，也可以使用当前检出目录    |
| 任务状态                                                       | 查看哪些任务正在运行、等待输入或可以审查                          |
| Diff 审查                                                      | 审查整个任务或最后一轮的改动，并把评论发回给智能体                |
| 回滚                                                           | 回到之前的某条消息，智能体改过的文件一并还原                      |
| 模型对比                                                       | 同一条提示词最多发给八个模型，并排对比结果                        |
| 切换智能体                                                     | 换另一个智能体继续当前对话                                        |
| 导入会话                                                       | 继续在终端中开始的会话                                            |
| [Swarm](https://openidea.sh/zh/guide/agents#swarm)             | 由协调者把任务拆给多个智能体，可在本机或通过 SSH 在其他机器上运行 |
| [自动化](https://openidea.sh/zh/guide/agents#agent-自动化任务) | 用 cron 定时运行任务，不依赖云服务                                |
| [手机端](https://openidea.sh/zh/guide/remote/mobile)           | 在 iOS 或 Android 上跟进任务、回复智能体（预览版）                |

## 远程开发

索引、语言服务器、构建和智能体都在代码所在的机器上运行。

| 连接方式                                                     | 说明                                          |
| ------------------------------------------------------------ | --------------------------------------------- |
| [SSH](https://openidea.sh/zh/guide/remote/ssh)               | 支持 Linux、macOS 和 Windows 主机             |
| WSL                                                          | 直接打开发行版中的项目，不经过 SSH            |
| [开发容器](https://openidea.sh/zh/guide/remote/containers)   | 使用项目的 `devcontainer.json`                |
| [点对点](https://openidea.sh/zh/guide/remote/p2p)            | 连接 NAT 后的 Linux 和 macOS 主机，不需要 VPN |
| [浏览器](https://openidea.sh/zh/guide/web-server)            | 由你自己的机器提供服务                        |
| [iOS 和 Android](https://openidea.sh/zh/guide/remote/mobile) | 跟进和回复智能体任务，预览版                  |

## 性能

打开 [freqtrade](https://github.com/freqtrade/freqtrade)（Python，约 770 个文件）：

|                  | OpenIDEA | IntelliJ IDEA 2026.2.3 |
| ---------------- | -------: | ---------------------: |
| 显示项目窗口     |    0.9 s |                  3.1 s |
| 就绪（CPU 平稳） |    1.1 s |                 13.2 s |
| 内存（所有进程） |   169 MB |                2011 MB |

缓存已预热，默认设置，5 次运行的中位数；Windows 11、32 核 AMD、62 GB 内存。IDEA 对 Python 的分析更深入，两者就绪前完成的工作并不相同。测试方法和脚本见 [`perf/compare`](perf/compare)。

## 社区

[Discord](https://discord.gg/AsZqMgxZm) | QQ 群 `959996167`（[二维码](.github/assets/qq-group-qr.png)） | [微信群二维码](.github/assets/wechat-group-9.png)

## 赞助

如果 OpenIDEA 帮你节省了时间，可以通过[支付宝](.github/assets/sponsor-alipay.png)或[微信支付](.github/assets/sponsor-wechat.png)支持它的开发。

## 许可证

[Apache 2.0](LICENSE)。与 JetBrains 无关联，IntelliJ IDEA 是 JetBrains s.r.o. 的商标。
