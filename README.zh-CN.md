<p align="center">
  <a href="https://openidea.sh/zh">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
      <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="56">
    </picture>
  </a>
  <br>
  <strong>One IDE. Every Stack. Anywhere.</strong>
</p>

<p align="center">
  以 Rust 为核心的开源 IDE，支持本地开发、远程开发与多 Agent 协作。
</p>

<p align="center">
  <a href="#语言与框架"><code>60+&nbsp;语言</code></a>
  <a href="#多-agent-开发环境"><code>20&nbsp;款&nbsp;Agent</code></a>
  <a href="#插件"><code>200+&nbsp;插件</code></a>
</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest"><strong>下载</strong></a> ·
  <a href="https://openidea.sh/zh/introduction">文档</a> ·
  <a href="#性能实测">性能实测</a> ·
  <a href="#社区">社区</a> ·
  <a href="#赞助">赞助</a>
  <br>
  <sub><a href="README.md">English</a> · 简体中文 · <a href="README.tr.md">Türkçe</a> · <a href="README.ru.md">Русский</a> · <a href="README.ja.md">日本語</a></sub>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

## 安装

- **桌面端** · [下载 macOS、Windows 或 Linux 版](https://github.com/l0ng-ai/openidea/releases/latest) · [安装指南](https://openidea.sh/zh/guide/install)
- **移动端** · [iOS 和 Android 构建与配对](mobile/README.md)

**macOS · Homebrew**

```bash
brew install --cask l0ng-ai/tap/openidea
```

## 开发工具

连按两次 <kbd>Shift</kbd> 打开[随处搜索](https://openidea.sh/zh/guide/search)。除了文件、类和符号，还可以搜索 HTTP 路由，例如输入 `POST /api/users` 跳转到对应的处理方法。

> `视频占位 · 15 秒` 修改方法签名 → 预览跨文件改动 → 运行测试并查看覆盖率

- **代码导航** · 沿调用层次追踪实现。编辑器提供代码补全、检查和快速修复。
- **跨文件重构** · 更改方法签名时，先预览各处调用的变化，再应用修改。可用的[重构操作](https://openidea.sh/zh/guide/refactoring)因语言而异。
- **测试与调试** · 从失败的测试跳回源码，查看逐行覆盖率，在断点处检查变量。[调试器](https://openidea.sh/zh/guide/debugging)支持 20 多种语言。
- **性能分析** · 通过[火焰图和调用树](https://openidea.sh/zh/guide/profiler)定位耗时的函数和调用路径。
- **接口联调** · 从路由生成 HTTP 请求，检查数据库写入和 Docker 日志。
- **代码审查** · 查看 Git 差异，创建或审阅 [GitHub 拉取请求](https://openidea.sh/zh/guide/github)。

内置六套快捷键方案，也可以[导入已有设置](https://openidea.sh/zh/guide/migrate)，沿用原来的快捷键、配色、代码模板和运行配置。

## 语言与框架

同一项目可以包含 Web 前端、后端服务和移动应用。OpenIDEA 识别各自的构建工具和运行配置，搜索、测试和调试共用一套快捷键。

> `截图占位 · 16:9` 左右分屏显示 React 组件和 Spring 控制器，下方展示 SQL 查询结果

| 开发方向           | 集成示例                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------- |
| **Web**            | 编辑 React、Vue、Angular 和 Svelte 组件，在浏览器和 Node.js 中调试 JavaScript 与 TypeScript |
| **Java 与 Kotlin** | 导入 Maven 和 Gradle 项目，分析依赖，从 Spring 控制器生成 HTTP 请求                         |
| **后端服务**       | 调试 Go 服务，浏览 FastAPI 和 Laravel 路由，运行 Ruby on Rails 测试                         |
| **.NET**           | 浏览 C# 和 F# 解决方案，管理 NuGet 包，构建、测试和调试项目                                 |
| **移动应用**       | 切换 Android 构建变体，在 iOS 模拟器中运行 Swift 应用，热重载 Flutter 应用                  |
| **系统编程**       | 用 CMake 和 CTest 构建、测试 C/C++ 项目，用 Cargo 运行 Rust 项目，调试 Rust 和 Zig 程序     |
| **数据分析**       | 管理 Python 虚拟环境，运行 Jupyter 笔记本，查看 Matplotlib 图表                             |
| **数据库**         | 根据 PostgreSQL、MySQL 和 SQLite 的表结构补全 SQL，查看和编辑数据                           |
| **游戏开发**       | 编辑 Unity 的 C# 脚本，单独运行或调试 Godot 场景                                            |

[查看 60 多种语言的代码智能、工具链与调试支持](https://openidea.sh/zh/languages/index)

## 多 Agent 开发环境

OpenIDEA 支持 Claude Code、Codex、Gemini CLI 等 [20 款编程 Agent](https://openidea.sh/zh/guide/agents)，也可通过 ACP 接入其他 Agent。

> `视频占位 · 20 秒` Swarm 分配开发与测试任务 → 查看任务依赖和进度 → 审查代码差异

- **任务分工** · [Swarm](https://openidea.sh/zh/guide/agents#swarm) 支持最多 8 个成员在本机和 SSH 主机上并行开发、测试和审查代码。任务图显示进度和依赖关系。
- **方案对比** · 让不同模型在独立的 Git 工作树中实现同一需求，并排查看差异或交给另一个模型评审。采纳后仍可切换方案。
- **项目上下文** · 集中管理[技能、项目规则和记忆](https://openidea.sh/zh/guide/agent-resources)。启用 [MCP 服务](https://openidea.sh/zh/guide/mcp)后，Agent 可查找符号、读取诊断结果和执行重构。
- **审查与回滚** · 按任务处理权限请求。可查看整个任务的改动，也可只撤销最近一轮，或回到指定消息并恢复代码。
- **定时任务** · 在本机或远程主机上[设置运行计划](https://openidea.sh/zh/guide/agents#agent-自动化任务)，例如每天排查构建失败的原因。

## 远程开发与移动端

在笔记本上启动远程构建，合上电脑后，仍可用手机查看同一终端的输出和 Agent 的改动。换一台电脑重新连接，未保存的修改也会保留。

> `视频占位 · 20 秒` 电脑启动远程构建 → 手机查看同一终端 → 另一台电脑接续会话

- **运行环境** · 通过 SSH、WSL、开发容器或[加密的点对点连接](https://openidea.sh/zh/guide/remote/p2p)打开项目。索引、语言服务器、构建和调试都在项目所在的环境中运行。
- **会话恢复** · 只要[远程后端](https://openidea.sh/zh/guide/remote/server)保持运行，关闭窗口或网络中断后，终端、测试和 Agent 任务仍会继续。
- **手机直连** · 在桌面端为 SSH 主机授权一次后，[iOS 和 Android 客户端](mobile/README.md)可直连运行中的远程后端。即使桌面端已关机，也能继续对话、处理权限请求或发起任务。

## 插件

[插件市场](https://openidea.sh/zh/plugins)收录了 200 多款插件，可在「设置 › 插件」中安装。

> `截图占位 · 16:9` 插件市场的搜索结果与 Spring Beans Navigator 详情页

- **社区插件** · 用 Spring Beans Navigator 浏览依赖关系，用 MyBatis Duo 在代码和 XML 映射间跳转，或用 Kube Explorer 查看集群资源。
- **扩展能力** · 插件可以添加代码补全、检查和工具窗口，也能通过 [MCP](https://openidea.sh/zh/plugins/guides/mcp) 向 Agent 提供工具。
- **运行机制** · 插件代码在 WebAssembly 沙箱中按需加载，默认空闲 5 分钟后卸载。主题、图标和语言定义无需编写代码。
- **开发与发布** · 用 `openidea-plugin new` [创建插件](https://openidea.sh/zh/plugins/quickstart)，发布到社区市场或[自建市场](https://openidea.sh/zh/plugins/publishing/self-hosted)。插件 API 仍处于预览阶段。

<a name="性能对比"></a>

## 性能实测

在 Windows 11 上打开 [freqtrade](https://github.com/freqtrade/freqtrade)（Python，约 770 个文件）。下表为缓存预热后 5 次运行的中位数。

| 显示项目窗口 | 就绪时间   | 私有内存   |
| ------------ | ---------- | ---------- |
| **0.9 秒**   | **1.1 秒** | **169 MB** |

OpenIDEA 在后台维护项目索引，重新打开项目时跳过内容未变的文件。语言服务器启动期间，随处搜索会先返回已索引的文件和符号，再陆续补入语言服务器的结果。

<details>
<summary>其他指标、测试环境与复现方法</summary>

| 指标                  | 中位数    |
| --------------------- | --------- |
| 就绪前消耗的 CPU 时间 | 2.4 秒    |
| 空闲 CPU 占用         | 单核的 4% |
| 退出耗时              | 0.3 秒    |

测试使用 `main` 分支的发布构建，硬件为 32 核 AMD 处理器和 62 GB 内存。CPU 使用率趋于平稳时视为就绪。私有内存为所有进程的独占内存（USS）之和。

> `视频占位 · 原速` 重新打开 freqtrade → 在语言服务器启动期间搜索文件和符号

[复现基准测试](perf/compare) · [输入、补全和大文件编辑的响应时间预算](perf/budgets.json)

</details>

## 项目赞助商

<table>
  <tr>
    <td width="180" align="center"><a href="https://openidea.hualong-ai.com/"><img src=".github/assets/hualong.png" alt="华龙算力" width="150"></a></td>
    <td>感谢 <strong>华龙算力（HuaLongAI）</strong> 赞助本项目！<br>华龙算力是一家稳定、高效的 API 中转服务商，主营 Codex、DeepSeek 与 Claude 系列模型。100% 官方源直供，不掺假，平均 SLA 高于 99.2%。计费透明，Token 级账单可逐笔核验，支持企业合同与发票。 <a href="https://openidea.hualong-ai.com/">通过 OpenIDEA 专属链接注册，即可获赠 2 美元使用额度。</a></td>
  </tr>
</table>

## 社区

[Discord](https://discord.gg/AsZqMgxZm) · [参与贡献](CONTRIBUTING.md) · [开发环境搭建](https://openidea.sh/zh/contribute/setup)

<details>
<summary>QQ 群（959996167）与微信群</summary>

<img src=".github/assets/qq-group-qr.png" alt="OpenIDEA QQ 群二维码" width="150">
<img src=".github/assets/wechat-group-7.png" alt="OpenIDEA 微信群二维码" width="150">

</details>

## 赞助

<details>
<summary>如果 OpenIDEA 帮你节省了时间，可以通过支付宝或微信支付支持它的开发。</summary>

<img src=".github/assets/sponsor-alipay.png" alt="支付宝收款码" width="150">
<img src=".github/assets/sponsor-wechat.png" alt="微信支付收款码" width="150">

</details>

## 许可证

[Apache 2.0](LICENSE)。随附的第三方资源列在 [`THIRD_PARTY_LICENSES.md`](THIRD_PARTY_LICENSES.md) 中。
