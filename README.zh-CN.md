# OpenIDEA

**One IDE. Every Stack. Anywhere.**

开源全栈 IDE。Rust 核心，支持 macOS、Windows 和 Linux。

`全栈开发` `多 Agent 协作` `远程开发` `移动端` `轻量` `插件市场`

[下载](https://github.com/l0ng-ai/openidea/releases/latest) · [文档](https://openidea.sh/zh/introduction) · [插件市场](https://openidea.sh/plugins) · [路线图](https://openidea.sh/zh/roadmap) · [Discord](https://discord.gg/AsZqMgxZm) · [X](https://x.com/l0ng_ai)

[English](README.md) · 简体中文 · [日本語](README.ja.md) · [Русский](README.ru.md) · [Українська](README.uk.md) · [Türkçe](README.tr.md) · [Azərbaycanca](README.az.md) · [العربية](README.ar.md)

## 安装

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

Windows、Linux 与 macOS 安装包：[GitHub Releases](https://github.com/l0ng-ai/openidea/releases/latest) · [CNB 镜像](https://cnb.cool/l0ng-ai/openidea/-/releases)。支持 x64 和 arm64。

## 全栈开发

| 领域         | 技术栈                                                             |
| ------------ | ------------------------------------------------------------------ |
| **前端**     | JavaScript、TypeScript、React、Vue、Angular、Svelte                |
| **后端**     | Java、Kotlin、Go、Python、C#、PHP、Ruby、Rust                      |
| **移动应用** | Android、Jetpack Compose、Flutter、Swift                           |
| **数据库**   | PostgreSQL、MySQL、SQL Server、Oracle、SQLite、ClickHouse、MongoDB |

- **代码智能** · 补全、导航、重构与检查，覆盖 [60 多种语言](https://openidea.sh/zh/languages/index)，支持程度因语言而异
- **接口索引** · 按 HTTP 方法和路径定位处理函数，从路由生成请求
- **运行与调试** · 断点调试、测试、覆盖率、性能分析
- **数据工具** · SQL 补全、数据编辑、执行计划、ER 图、跨数据源联结
- **工程工具** · Git、GitHub PR、终端、HTTP 客户端、Docker

## 多 Agent 协作

内置 Claude Code、Codex、Gemini CLI、GitHub Copilot、Cursor 等近 20 种 [Agent](https://openidea.sh/zh/guide/agents)，可通过 [ACP](https://agentclientprotocol.com) 接入更多。使用已有账号，不转售模型。

**编排**

- **Swarm** · 协调者负责拆分、分派、评审与汇总，最多 8 个成员同时运行
- **混合编队** · 组合不同的 Agent、模型与推理强度，成员可分布在多台 SSH 主机
- **方案对比** · 同一需求最多并行 8 个方案，由评审 Agent 辅助评估
- **自动化** · Cron、单次与循环任务，在本机或远程主机上调度

**控制**

- **隔离** · 任务可使用独立的 Git worktree
- **审查** · 按任务、轮次或代码块查看改动，逐块保留或撤销
- **回滚** · 回到任意一条消息，同时还原 Agent 此后修改的文件
- **接力** · 在同一对话中切换 Agent，并移交上下文

**管理**

- **资源** · 统一配置技能、记忆、插件与模型服务
- **可观测性** · 记录 token、耗时与工具调用，支持导出 OpenTelemetry 数据

## 远程开发

索引、语言服务器、构建、调试与 Agent 均在项目所在主机上运行。

- **连接** · [SSH](https://openidea.sh/zh/guide/remote/ssh)、WSL、[开发容器](https://openidea.sh/zh/guide/remote/containers)、[P2P](https://openidea.sh/zh/guide/remote/p2p)
- **持久会话** · 断开连接后，终端、运行任务与 Agent 默认继续执行
- **多端接续** · 从另一台电脑重新连接同一项目与会话

## 移动端

[iOS 与 Android 客户端](https://openidea.sh/zh/guide/remote/mobile)，预览版。

- **同步** · 访问桌面端的项目、终端、Agent 任务与未保存的修改
- **处理** · 查看进度、答复权限请求、创建新任务
- **直连** · 通过 P2P 或 SSH 连接远程主机，无需桌面端在线

## 性能

| 显示项目窗口 | 项目就绪 | 内存占用 |  退出 |
| -----------: | -------: | -------: | ----: |
|        0.9 s |    1.1 s |   169 MB | 0.3 s |

<sub>[freqtrade](https://github.com/freqtrade/freqtrade)，约 770 个文件；缓存已预热，5 次运行的中位数；Windows 11、32 核 AMD、62 GB 内存；内存为所有进程合计。[测试方法](perf/compare)</sub>

## 插件市场

- **扩展** · 语言、框架、工具窗口、编辑器、数据源与主题
- **隔离** · WebAssembly 沙箱，按权限授权，按需加载
- **开发** · Rust SDK 与 `openidea-plugin` CLI，API 为预览版

[浏览插件](https://openidea.sh/plugins) · [开发插件](https://openidea.sh/zh/plugins/quickstart)

## 社区

[Discord](https://discord.gg/AsZqMgxZm) · [X](https://x.com/l0ng_ai) · [Issues](https://github.com/l0ng-ai/openidea/issues) · [贡献指南](CONTRIBUTING.md) · [安全策略](SECURITY.md)

QQ 群 `959996167`（[二维码](.github/assets/qq-group-qr.png)） · [微信（加好友入群）](.github/assets/wechat-contact.png)

## 赞助

**[华龙算力（HuaLongAI）](https://openidea.hualong-ai.com/)** · 稳定、高效的 API 中转服务商，主营 Codex、DeepSeek 与 Claude 系列模型。100% 官方源直供，不掺假，平均 SLA 高于 99.2%。计费透明，Token 级账单可逐笔核验，支持企业合同与发票。[通过 OpenIDEA 专属链接注册，即可获赠 2 美元使用额度。](https://openidea.hualong-ai.com/)

**个人赞助** · [支付宝](.github/assets/sponsor-alipay.png) · [微信支付](.github/assets/sponsor-wechat.png)

## 许可证

[Apache 2.0](LICENSE)。第三方资源见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。
