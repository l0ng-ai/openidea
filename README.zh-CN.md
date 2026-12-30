<p align="center">
  <a href="https://openidea.sh">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
      <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="80">
    </picture>
  </a>
</p>

<h3 align="center">One IDE. Every Stack. Anywhere.</h3>

<p align="center">开源全栈 IDE，写任何技术栈，连任何机器。</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest"><img src="https://img.shields.io/github/v/release/l0ng-ai/openidea?style=flat-square" alt="Release"></a>
  <a href="https://discord.gg/AsZqMgxZm"><img src="https://img.shields.io/badge/Discord-5865F2?style=flat-square&amp;logo=discord&amp;logoColor=white" alt="Discord"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue?style=flat-square" alt="Apache 2.0"></a>
</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest">下载</a> ·
  <a href="https://openidea.sh/zh/introduction">文档</a> ·
  <a href="https://openidea.sh/plugins">插件市场</a> ·
  <a href="https://openidea.sh/zh/roadmap">路线图</a>
</p>

<p align="center">
  <sub><a href="README.md">English</a> · 简体中文 · <a href="README.ja.md">日本語</a> · <a href="README.ru.md">Русский</a> · <a href="README.uk.md">Українська</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.az.md">Azərbaycanca</a> · <a href="README.ar.md">العربية</a></sub>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

OpenIDEA 是一款以 Rust 为核心的全栈 IDE。前端、后端、移动应用和 SQL，都在同一个窗口里写。你可以把任务交给一组编程 Agent，把项目放在远程机器上，再用手机查看进展。支持 macOS、Windows 和 Linux。

## 安装

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

Windows、Linux 安装包和 macOS 磁盘映像可在[最新版本](https://github.com/l0ng-ai/openidea/releases/latest)中下载，国内可用 [CNB 镜像](https://cnb.cool/l0ng-ai/openidea/-/releases)，各平台均有 x64 和 arm64 版本。内置 IntelliJ IDEA、VS Code、Eclipse 和 Vim 快捷键，也可以[导入原来的设置](https://openidea.sh/zh/guide/migrate)。

## 全栈开发

在随处搜索中输入 `POST /api/users`，就能打开处理它的方法，支持 Spring、FastAPI、Django、Laravel、ASP.NET Core、Express、NestJS 和 Go。从路由生成一个请求，停在断点上，再去看它写入的那行数据。

数据库客户端会根据表结构补全 SQL，查询结果可以直接修改。一条 `SELECT` 就能联结 PostgreSQL、ClickHouse 和 SQLite 里的表：

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/db-dark.webp">
    <img src=".github/assets/readme/db-light.webp" alt="一条联结三个数据库的查询及其结果" width="100%">
  </picture>
</p>

<table>
  <tr>
    <th align="left">前端</th>
    <td>TypeScript、React、Vue、Angular、Svelte、Next.js、Astro</td>
  </tr>
  <tr>
    <th align="left">后端</th>
    <td>Java、Kotlin、Go、Python、C#、PHP、Ruby、Rust、C++</td>
  </tr>
  <tr>
    <th align="left">移动应用</th>
    <td>Android（含 Compose 预览）、Flutter（含热重载）、Swift</td>
  </tr>
  <tr>
    <th align="left">数据库</th>
    <td>PostgreSQL、MySQL、SQL Server、Oracle、SQLite、ClickHouse、MongoDB</td>
  </tr>
</table>

重构、测试、覆盖率、性能分析、Git、GitHub 拉取请求和 Docker 均已内置。支持 60 多种语言，[查看每种语言的支持情况](https://openidea.sh/zh/languages/index)。

## 编程 Agent

继续用你已经订阅的 Agent。Claude Code、Codex、Gemini CLI、GitHub Copilot、Cursor 等近 20 种开箱即用，其他支持 [ACP](https://agentclientprotocol.com) 的 Agent 也能接入。OpenIDEA 使用你自己的账号运行它们。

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

### 把大任务交给 Swarm

把目标告诉协调者，由它拆分任务、给成员派活，最多 8 个 Agent 同时工作；各成员的分支经过评审后再合并。成员可以是不同的 Agent 和模型，也可以通过 SSH 运行在其他机器上。[Swarm 指南](https://openidea.sh/zh/guide/agents#swarm)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/swarm-dark.webp">
    <img src=".github/assets/readme/swarm-light.webp" alt="Swarm 中进行中的任务、负责人和评审状态" width="100%">
  </picture>
</p>

### 让多个模型做同一道题

把同一条提示词发给最多 8 个模型，每个模型在独立的 Git worktree 中实现。评审 Agent 会比较各个方案，包括测试、构建和代码检查的结果。选中满意的方案采纳，改主意了还能撤销。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/compare-dark.webp">
    <img src=".github/assets/readme/compare-light.webp" alt="同一任务三个方案的评分卡" width="100%">
  </picture>
</p>

### 改动由你决定

- **按任务、轮次或单处改动审查。** 可以在 diff 上逐行评论，再发回给 Agent 修改。
- **回到任意一条消息。** Agent 在那之后改过的文件也会一起还原。
- **中途换一个 Agent。** 用 Claude Code 开头，换 Codex 接着做，对话不会丢。在终端里开始的会话也可以导入。
- **把例行工作排进日程。** 用 cron 让 Agent 每天早上自动执行，可以跑在本机或远程主机上，不依赖云服务。
- **看清 token 花在哪里。** 逐轮查看用量、耗时和工具调用，也可以导出为 OpenTelemetry 追踪数据。

## 远程开发

通过 [SSH](https://openidea.sh/zh/guide/remote/ssh)、WSL、[开发容器](https://openidea.sh/zh/guide/remote/containers)，或无需 VPN 的[点对点连接](https://openidea.sh/zh/guide/remote/p2p)打开项目。索引、语言服务器、构建和 Agent 都在代码所在的机器上运行。合上笔记本，它们会继续工作；换一台电脑重新连接，终端和会话都还在。

## 手机端

用 [iOS 或 Android 应用](https://openidea.sh/zh/guide/remote/mobile)扫码连接电脑，看到的是同一个项目、同一批终端和 Agent，连没保存的修改都在。你可以批准命令、回答问题，或者派一个新任务。电脑关机时，手机也能直连远程服务器。手机端目前为预览版。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/mobile-dark.webp">
    <img src=".github/assets/readme/mobile-light.webp" alt="手机端的任务列表、命令审批和 Agent 提问" width="88%">
  </picture>
</p>

## 性能

打开 [freqtrade](https://github.com/freqtrade/freqtrade)（约 770 个文件的 Python 项目）：

| 显示窗口  | 可以开始工作 | 内存（所有进程） |   退出    |
| :-------: | :----------: | :--------------: | :-------: |
| **0.9 s** |  **1.1 s**   |    **169 MB**    | **0.3 s** |

缓存已预热，取 5 次运行的中位数；Windows 11、32 核 AMD、62 GB 内存。[自己跑一遍测试](perf/compare)。

## 插件市场

在[插件市场](https://openidea.sh/plugins)安装语言支持、框架、工具窗口、数据库和主题。插件运行在 WebAssembly 沙箱中，只能使用你允许的权限。想自己写一个，可以从 [Rust SDK 快速入门](https://openidea.sh/zh/plugins/quickstart)开始。插件 API 目前为预览版。

## 社区

在 [Discord](https://discord.gg/AsZqMgxZm) 提问和反馈，在 [X](https://x.com/l0ng_ai) 上关注开发进展。提交代码前请先阅读[贡献指南](CONTRIBUTING.md)；Bug 请提到 [Issues](https://github.com/l0ng-ai/openidea/issues)，安全问题请按[安全策略](SECURITY.md)报告。

<table>
  <tr>
    <td align="center" width="200"><img src=".github/assets/qq-group-qr.png" alt="QQ 群二维码" width="150"><br><sub>QQ 群 959996167</sub></td>
    <td align="center" width="200"><img src=".github/assets/wechat-contact.png" alt="微信好友二维码" width="150"><br><sub>微信加好友，邀请入群</sub></td>
  </tr>
</table>

## 赞助

<table>
  <tr>
    <td width="180" align="center"><a href="https://openidea.hualong-ai.com/"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/hualong-dark.png"><img src=".github/assets/hualong.png" alt="华龙算力" width="120"></picture></a></td>
    <td>感谢 <strong>华龙算力（HuaLongAI）</strong> 赞助本项目！<br>华龙算力是一家稳定、高效的 API 中转服务商，主营 Codex、DeepSeek 与 Claude 系列模型。100% 官方源直供，不掺假，平均 SLA 高于 99.2%。计费透明，Token 级账单可逐笔核验，支持企业合同与发票。 <a href="https://openidea.hualong-ai.com/">通过 OpenIDEA 专属链接注册，即可获赠 2 美元使用额度。</a></td>
  </tr>
</table>

也可以通过[支付宝](.github/assets/sponsor-alipay.png)或[微信支付](.github/assets/sponsor-wechat.png)支持 OpenIDEA 的开发。

## 许可证

OpenIDEA 以 [Apache License 2.0](LICENSE) 发布。随附的第三方资源见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。
