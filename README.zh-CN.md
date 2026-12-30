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
  <a href="README.md">English</a> · 简体中文 · <a href="README.tr.md">Türkçe</a> · <a href="README.az.md">Azərbaycanca</a> · <a href="README.ru.md">Русский</a> · <a href="README.ja.md">日本語</a> · <a href="README.ar.md">العربية</a> · <a href="README.uk.md">Українська</a>
</p>

<p align="center">
  <a href="#下载"><b>下载</b></a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/zh">官网</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/zh/introduction">文档</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/plugins">插件市场</a>
  &nbsp;·&nbsp;
  <a href="https://discord.gg/AsZqMgxZm">Discord</a>
  &nbsp;·&nbsp;
  <a href="https://x.com/l0ng_ai">X</a>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

## 下载

| 平台             | 下载                                                                                         |
| ---------------- | -------------------------------------------------------------------------------------------- |
| **macOS**        | [Apple Silicon · Intel][desktop]                                                             |
| **Windows**      | [EXE · MSI · 便携版][desktop]                                                                |
| **Linux**        | [AppImage · DEB · RPM][desktop]                                                              |
| **iOS / iPadOS** | [TestFlight](https://testflight.apple.com/join/AnGmv4mr) （预览版）                          |
| **Android**      | [ARM64 APK](https://github.com/l0ng-ai/openidea/releases?q=%22OpenIDEA+Mobile%22) （预览版） |

[desktop]: https://github.com/l0ng-ai/openidea/releases/latest

桌面端各平台均提供 x64 和 ARM64 版本。

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

[所有版本](https://github.com/l0ng-ai/openidea/releases) · [CNB 国内镜像](https://cnb.cool/l0ng-ai/openidea/-/releases) · [安装指南](https://openidea.sh/zh/guide/install) · [导入原有设置](https://openidea.sh/zh/guide/migrate)

## 主要功能

OpenIDEA 是一款轻量、开源的 IDE，核心用 Rust 编写。如果你用过 IntelliJ IDEA，应该会对这里的快捷键、工具窗口和「随处搜索」感到熟悉。你也可以切换到 VS Code、Eclipse 或 Vim 快捷键方案。

- **[60 多种语言](https://openidea.sh/zh/languages/index)** — 支持 Java、Kotlin、Go、Rust、Python、TypeScript、C#、PHP、Swift 等。
- **智能编码辅助** — 代码补全、导航、检查、快速修复和重构。
- **运行与调试** — 设置断点、运行测试、查看代码覆盖率和分析性能。
- **内置工具** — Git、GitHub 拉取请求、Docker、终端、HTTP 客户端和数据库客户端。
- **远程开发** — 通过 SSH 或点对点连接打开项目，也可以在 WSL 或开发容器中工作。
- **移动端** — 在手机上访问项目、终端和 Agent 会话。
- **插件** — 从[插件市场](https://openidea.sh/plugins)安装扩展，插件在 WebAssembly 沙箱中运行。

## 编程 Agent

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

使用你已有的账号接入 Claude Code、Codex、Gemini CLI、GitHub Copilot、Cursor 和 OpenCode，也可以添加任何兼容 [ACP](https://agentclientprotocol.com) 的 Agent。

- **Swarm** — 把目标交给协调 Agent，由它拆分任务，分派给最多 8 个 Agent 并行处理。各分支经过评审后再合并。
- **对比方案** — 把同一条提示词发给多个模型，让它们在各自的 Git worktree 中工作。对比结果，采纳你最满意的方案。
- **审查改动** — 按任务或对话轮次查看改动，在 diff 上逐行评论，单独回退某处修改。
- **切换 Agent** — 用 Claude Code 开始，换 Codex 接着做，保留之前的对话。
- **定时任务** — 在本机或远程服务器上定期运行任务。

[了解更多 Agent 功能 →](https://openidea.sh/zh/guide/agents)

## 远程开发

把项目放在远程机器上，让语言服务器、构建任务和 Agent 在那里运行。合上笔记本，远程任务仍会继续。

换一台电脑重新连接，就能回到原来的终端和 Agent 会话。你也可以用 OpenIDEA Mobile 直连服务器，批准命令、回答问题或发起新任务。

[SSH](https://openidea.sh/zh/guide/remote/ssh) · [开发容器](https://openidea.sh/zh/guide/remote/containers) · [P2P](https://openidea.sh/zh/guide/remote/p2p) · [移动端](https://openidea.sh/zh/guide/remote/mobile)

## 性能测试

打开 [freqtrade](https://github.com/freqtrade/freqtrade)（约 770 个文件的 Python 项目）时测得以下数据。

| 显示项目窗口 | CPU 占用趋于稳定 | 内存占用（USS） |   退出    |
| :----------: | :--------------: | :-------------: | :-------: |
|  **0.9 s**   |    **1.1 s**     |   **169 MB**    | **0.3 s** |

测试环境为 Windows 11、32 核 AMD 处理器、62 GB 内存。缓存预热后打开项目 5 次，取各项指标的中位数。内存统计包含所有子进程。

[自行运行性能测试 →](perf/compare)

## 文档

在 [openidea.sh](https://openidea.sh/zh/introduction) 查看使用指南、语言支持和配置说明。

想开发插件？从 [Rust SDK 快速入门](https://openidea.sh/zh/plugins/quickstart) 开始。插件 API 目前处于预览阶段。

## 参与贡献

提交拉取请求前，请先阅读[贡献指南](CONTRIBUTING.md)。

[搭建开发环境](https://openidea.sh/zh/contribute/setup) · [报告问题](https://github.com/l0ng-ai/openidea/issues) · [安全策略](SECURITY.md)

## 赞助

<table>
  <tr>
    <td width="180" align="center"><a href="https://openidea.hualong-ai.com/"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/hualong-dark.png"><img src=".github/assets/hualong.png" alt="华龙算力" width="120"></picture></a></td>
    <td>感谢 <strong>华龙算力（HuaLongAI）</strong> 赞助本项目！<br>华龙算力是一家稳定、高效的 API 中转服务商，主营 Codex、DeepSeek 与 Claude 系列模型。100% 官方源直供，不掺假，平均 SLA 高于 99.2%。计费透明，Token 级账单可逐笔核验，支持企业合同与发票。 <a href="https://openidea.hualong-ai.com/">通过 OpenIDEA 专属链接注册，即可获赠 2 美元使用额度。</a></td>
  </tr>
</table>

也可以通过[支付宝](.github/assets/sponsor-alipay.png)或[微信支付](.github/assets/sponsor-wechat.png)支持 OpenIDEA 的开发。

## 许可证

[Apache 2.0](LICENSE) · [第三方许可证](THIRD_PARTY_LICENSES.md)

---

**加入社区** · [Discord](https://discord.gg/AsZqMgxZm) · [X](https://x.com/l0ng_ai)

<table>
  <tr>
    <td align="center" width="200"><img src=".github/assets/qq-group-qr.png" alt="QQ 群二维码" width="150"><br><sub>QQ 群 959996167</sub></td>
    <td align="center" width="200"><img src=".github/assets/wechat-contact.png" alt="微信好友二维码" width="150"><br><sub>微信加好友，邀请入群</sub></td>
  </tr>
</table>
