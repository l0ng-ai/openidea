<p align="center">
  <a href="https://openidea.sh"><img src=".github/assets/readme/banner.webp" alt="OpenIDEA — One IDE. Every Stack. Anywhere." width="100%"></a>
</p>

<h3 align="center">开源全栈 IDE。Rust 核心，支持 macOS、Windows 和 Linux。</h3>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest"><img src="https://img.shields.io/github/v/release/l0ng-ai/openidea?style=flat-square&amp;labelColor=1B1A1A&amp;color=D9582C" alt="Release"></a>
  <a href="https://github.com/l0ng-ai/openidea/stargazers"><img src="https://img.shields.io/github/stars/l0ng-ai/openidea?style=flat-square&amp;labelColor=1B1A1A&amp;color=D9582C" alt="Stars"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-D9582C?style=flat-square&amp;labelColor=1B1A1A" alt="License"></a>
  <a href="https://discord.gg/AsZqMgxZm"><img src="https://img.shields.io/badge/Discord-join-D9582C?style=flat-square&amp;labelColor=1B1A1A&amp;logo=discord&amp;logoColor=white" alt="Discord"></a>
  <a href="https://x.com/l0ng_ai"><img src="https://img.shields.io/badge/@l0ng__ai-D9582C?style=flat-square&amp;labelColor=1B1A1A&amp;logo=x&amp;logoColor=white" alt="X"></a>
</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest"><b>下载</b></a> &nbsp;·&nbsp;
  <a href="https://openidea.sh/zh/introduction"><b>文档</b></a> &nbsp;·&nbsp;
  <a href="https://openidea.sh/plugins"><b>插件市场</b></a> &nbsp;·&nbsp;
  <a href="https://openidea.sh/zh/roadmap"><b>路线图</b></a>
</p>

<p align="center">
  <sub><a href="README.md">English</a> · 简体中文 · <a href="README.ja.md">日本語</a> · <a href="README.ru.md">Русский</a> · <a href="README.uk.md">Українська</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.az.md">Azərbaycanca</a> · <a href="README.ar.md">العربية</a></sub>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

## 安装

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

Windows、Linux 与 macOS 安装包：[GitHub Releases](https://github.com/l0ng-ai/openidea/releases/latest) · [CNB 镜像](https://cnb.cool/l0ng-ai/openidea/-/releases)。支持 x64 和 arm64。

## 全栈开发

<table>
  <tr>
    <td nowrap><strong>前端</strong></td>
    <td>
      <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/expui/fileTypes/typeScript_dark.svg"><img src="src/ui/expui/fileTypes/typeScript.svg" width="18" height="18" alt=""></picture>&nbsp;TypeScript &emsp;
      <img src=".github/assets/readme/react.svg" width="18" height="18" alt="">&nbsp;React &emsp;
      <img src="src/ui/brands/vue.svg" width="18" height="18" alt="">&nbsp;Vue &emsp;
      <img src="src/ui/brands/angular.svg" width="18" height="18" alt="">&nbsp;Angular &emsp;
      <img src="src/ui/brands/sveltekit.svg" width="18" height="18" alt="">&nbsp;Svelte &emsp;
      <img src="src/ui/brands/nextjs.svg" width="18" height="18" alt="">&nbsp;Next.js &emsp;
      <img src="src/ui/brands/astro.svg" width="18" height="18" alt="">&nbsp;Astro
    </td>
  </tr>
  <tr>
    <td nowrap><strong>后端</strong></td>
    <td>
      <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/expui/fileTypes/java_dark.svg"><img src="src/ui/expui/fileTypes/java.svg" width="18" height="18" alt=""></picture>&nbsp;Java &emsp;
      <img src="src/ui/brands/kotlin.svg" width="18" height="18" alt="">&nbsp;Kotlin &emsp;
      <img src="src/ui/brands/go.svg" width="18" height="18" alt="">&nbsp;Go &emsp;
      <img src="src/ui/brands/python.svg" width="18" height="18" alt="">&nbsp;Python &emsp;
      <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/brands/dotnet_dark.svg"><img src="src/ui/brands/dotnet.svg" width="18" height="18" alt=""></picture>&nbsp;C# &emsp;
      <img src="src/ui/brands/php.svg" width="18" height="18" alt="">&nbsp;PHP &emsp;
      <img src="src/ui/brands/ruby.svg" width="18" height="18" alt="">&nbsp;Ruby &emsp;
      <img src="src/ui/brands/rust.svg" width="18" height="18" alt="">&nbsp;Rust &emsp;
      <img src="src/ui/brands/cpp.svg" width="18" height="18" alt="">&nbsp;C++<br>
      <img src="src/ui/brands/spring-boot.svg" width="18" height="18" alt="">&nbsp;Spring &emsp;
      <img src="src/ui/brands/django.svg" width="18" height="18" alt="">&nbsp;Django &emsp;
      <img src="src/ui/brands/laravel.svg" width="18" height="18" alt="">&nbsp;Laravel
    </td>
  </tr>
  <tr>
    <td nowrap><strong>移动应用</strong></td>
    <td>
      <img src="src/ui/brands/android.svg" width="18" height="18" alt="">&nbsp;Android &emsp;
      <img src="src/ui/brands/flutter.svg" width="18" height="18" alt="">&nbsp;Flutter &emsp;
      <img src="src/ui/brands/swift.svg" width="18" height="18" alt="">&nbsp;Swift
    </td>
  </tr>
  <tr>
    <td nowrap><strong>数据库</strong></td>
    <td>
      <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/database/postgres_dark.svg"><img src="src/ui/openidea/database/postgres.svg" width="18" height="18" alt=""></picture>&nbsp;PostgreSQL &emsp;
      <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/database/mysql_dark.svg"><img src="src/ui/openidea/database/mysql.svg" width="18" height="18" alt=""></picture>&nbsp;MySQL &emsp;
      <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/database/sqlserver_dark.svg"><img src="src/ui/openidea/database/sqlserver.svg" width="18" height="18" alt=""></picture>&nbsp;SQL&nbsp;Server &emsp;
      <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/database/oracle_dark.svg"><img src="src/ui/openidea/database/oracle.svg" width="18" height="18" alt=""></picture>&nbsp;Oracle<br>
      <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/database/sqlite_dark.svg"><img src="src/ui/openidea/database/sqlite.svg" width="18" height="18" alt=""></picture>&nbsp;SQLite &emsp;
      <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/database/clickhouse_dark.svg"><img src="src/ui/openidea/database/clickhouse.svg" width="18" height="18" alt=""></picture>&nbsp;ClickHouse &emsp;
      <img src="src/ui/openidea/database/mongodb.svg" width="18" height="18" alt="">&nbsp;MongoDB
    </td>
  </tr>
</table>

- **代码智能** · 补全、导航、重构与检查，覆盖 [60 多种语言](https://openidea.sh/zh/languages/index)，支持程度因语言而异
- **接口索引** · 按 HTTP 方法和路径定位处理函数，从路由生成请求
- **运行与调试** · 断点调试、测试、覆盖率、性能分析
- **数据工具** · SQL 补全、数据编辑、执行计划、ER 图、跨数据源联结
- **工程工具** · Git、GitHub PR、终端、HTTP 客户端、Docker

## 多 Agent 协作

内置 Claude Code、Codex、Gemini CLI、GitHub Copilot、Cursor 等近 20 种 [Agent](https://openidea.sh/zh/guide/agents)，可通过 [ACP](https://agentclientprotocol.com) 接入更多。使用已有账号，不转售模型。

<table>
  <tr>
    <td align="center" width="170"><br><img src="src/ui/openidea/agents/claude.svg" width="36" height="36" alt=""><br><sub><b>Claude Code</b></sub><br><br></td>
    <td align="center" width="170"><br><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/codex_dark.svg"><img src="src/ui/openidea/agents/codex.svg" width="36" height="36" alt=""></picture><br><sub><b>Codex</b></sub><br><br></td>
    <td align="center" width="170"><br><img src="src/ui/openidea/agents/gemini.svg" width="36" height="36" alt=""><br><sub><b>Gemini CLI</b></sub><br><br></td>
    <td align="center" width="170"><br><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/copilot_dark.svg"><img src="src/ui/openidea/agents/copilot.svg" width="36" height="36" alt=""></picture><br><sub><b>GitHub Copilot</b></sub><br><br></td>
    <td align="center" width="170"><br><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/cursor_dark.svg"><img src="src/ui/openidea/agents/cursor.svg" width="36" height="36" alt=""></picture><br><sub><b>Cursor</b></sub><br><br></td>
  </tr>
  <tr>
    <td align="center" width="170"><br><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/agents/antigravity-acp_dark.svg"><img src="src/ui/openidea/agents/antigravity-acp.svg" width="36" height="36" alt=""></picture><br><sub><b>Antigravity</b></sub><br><br></td>
    <td align="center" width="170"><br><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/opencode_dark.svg"><img src="src/ui/openidea/agents/opencode.svg" width="36" height="36" alt=""></picture><br><sub><b>OpenCode</b></sub><br><br></td>
    <td align="center" width="170"><br><img src="src/ui/openidea/agents/qwen.svg" width="36" height="36" alt=""><br><sub><b>Qwen Code</b></sub><br><br></td>
    <td align="center" width="170"><br><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/kimi_dark.svg"><img src="src/ui/openidea/agents/kimi.svg" width="36" height="36" alt=""></picture><br><sub><b>Kimi CLI</b></sub><br><br></td>
    <td align="center" width="170"><br><img src="src/ui/openidea/agents/kiro.svg" width="36" height="36" alt=""><br><sub><b>Kiro</b></sub><br><br></td>
  </tr>
  <tr>
    <td align="center" width="170"><br><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/goose_dark.svg"><img src="src/ui/openidea/agents/goose.svg" width="36" height="36" alt=""></picture><br><sub><b>Goose</b></sub><br><br></td>
    <td align="center" width="170"><br><img src="src/ui/openidea/agents/vibe.svg" width="36" height="36" alt=""><br><sub><b>Mistral Vibe</b></sub><br><br></td>
    <td align="center" width="170"><br><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/qoder_dark.svg"><img src="src/ui/openidea/agents/qoder.svg" width="36" height="36" alt=""></picture><br><sub><b>Qoder</b></sub><br><br></td>
    <td align="center" width="170"><br><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/trae_dark.svg"><img src="src/ui/openidea/agents/trae.svg" width="36" height="36" alt=""></picture><br><sub><b>TRAE</b></sub><br><br></td>
    <td align="center" width="170"><br><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/agents/codebuddy-code_dark.svg"><img src="src/ui/openidea/agents/codebuddy-code.svg" width="36" height="36" alt=""></picture><br><sub><b>CodeBuddy</b></sub><br><br></td>
  </tr>
</table>

### 编排

- **Swarm** · 协调者负责拆分、分派、评审与汇总，最多 8 个成员同时运行
- **混合编队** · 组合不同的 Agent、模型与推理强度，成员可分布在多台 SSH 主机
- **方案对比** · 同一需求最多并行 8 个方案，由评审 Agent 辅助评估
- **自动化** · Cron、单次与循环任务，在本机或远程主机上调度

### 控制

- **隔离** · 任务可使用独立的 Git worktree
- **审查** · 按任务、轮次或代码块查看改动，逐块保留或撤销
- **回滚** · 回到任意一条消息，同时还原 Agent 此后修改的文件
- **接力** · 在同一对话中切换 Agent，并移交上下文

### 管理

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

<table>
  <tr>
    <td align="center" width="220"><img src=".github/assets/readme/perf-window.webp" width="180" alt="0.9 s"><br><sub>显示项目窗口</sub></td>
    <td align="center" width="220"><img src=".github/assets/readme/perf-ready.webp" width="180" alt="1.1 s"><br><sub>项目就绪</sub></td>
    <td align="center" width="220"><img src=".github/assets/readme/perf-memory.webp" width="180" alt="169 MB"><br><sub>内存占用</sub></td>
    <td align="center" width="220"><img src=".github/assets/readme/perf-quit.webp" width="180" alt="0.3 s"><br><sub>退出</sub></td>
  </tr>
</table>

<sub>[freqtrade](https://github.com/freqtrade/freqtrade)，约 770 个文件；缓存已预热，5 次运行的中位数；Windows 11、32 核 AMD、62 GB 内存；内存为所有进程合计。[测试方法](perf/compare)</sub>

## 插件市场

- **扩展** · 语言、框架、工具窗口、编辑器、数据源与主题
- **隔离** · WebAssembly 沙箱，按权限授权，按需加载
- **开发** · Rust SDK 与 `openidea-plugin` CLI，API 为预览版

[浏览插件](https://openidea.sh/plugins) · [开发插件](https://openidea.sh/zh/plugins/quickstart)

## 社区

[Discord](https://discord.gg/AsZqMgxZm) · [X](https://x.com/l0ng_ai) · [Issues](https://github.com/l0ng-ai/openidea/issues) · [贡献指南](CONTRIBUTING.md) · [安全策略](SECURITY.md)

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

**个人赞助** · [支付宝](.github/assets/sponsor-alipay.png) · [微信支付](.github/assets/sponsor-wechat.png)

## 许可证

[Apache 2.0](LICENSE)。第三方资源见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。
