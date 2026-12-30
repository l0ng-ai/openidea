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
  English · <a href="README.zh-CN.md">简体中文</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.az.md">Azərbaycanca</a> · <a href="README.ru.md">Русский</a> · <a href="README.ja.md">日本語</a> · <a href="README.ar.md">العربية</a> · <a href="README.uk.md">Українська</a>
</p>

<p align="center">
  <a href="#download"><b>Download</b></a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh">Website</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/en/introduction">Documentation</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/plugins">Plugins</a>
  &nbsp;·&nbsp;
  <a href="https://discord.gg/AsZqMgxZm">Discord</a>
  &nbsp;·&nbsp;
  <a href="https://x.com/l0ng_ai">X</a>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

## Download

| Platform         | Download                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------- |
| **macOS**        | [Apple Silicon · Intel][desktop]                                                            |
| **Windows**      | [EXE · MSI · Portable][desktop]                                                             |
| **Linux**        | [AppImage · DEB · RPM][desktop]                                                             |
| **iOS / iPadOS** | [TestFlight](https://testflight.apple.com/join/AnGmv4mr) (preview)                          |
| **Android**      | [ARM64 APK](https://github.com/l0ng-ai/openidea/releases?q=%22OpenIDEA+Mobile%22) (preview) |

[desktop]: https://github.com/l0ng-ai/openidea/releases/latest

All desktop builds are available for x64 and ARM64.

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

[All releases](https://github.com/l0ng-ai/openidea/releases) · [Installation guide](https://openidea.sh/en/guide/install) · [Import your settings](https://openidea.sh/en/guide/migrate)

## Features

OpenIDEA is a lightweight, open-source IDE with a Rust core. If you've used IntelliJ IDEA, you'll recognize the shortcuts, tool windows and Search Everywhere. Keymaps for VS Code, Eclipse and Vim are also included.

- **60+ languages** — Java, Kotlin, Go, Rust, Python, TypeScript, C#, PHP, Swift and [more](https://openidea.sh/en/languages/index).
- **Code intelligence** — Completion, navigation, inspections, quick fixes and refactoring.
- **Run and debug** — Breakpoints, test runners, code coverage and profiling.
- **Built-in tools** — Git, GitHub pull requests, Docker, a terminal, an HTTP client and a database client.
- **Remote development** — Open projects over SSH, in WSL or dev containers, or through a peer-to-peer connection.
- **Mobile** — Access your projects, terminals and agents from your phone.
- **Plugins** — Extend the IDE with sandboxed WebAssembly plugins from the [marketplace](https://openidea.sh/plugins).

## Coding Agents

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

Use your existing accounts with Claude Code, Codex, Gemini CLI, GitHub Copilot, Cursor and OpenCode. You can also add any agent that speaks [ACP](https://agentclientprotocol.com).

- **Swarm** — Give a coordinator a goal. It splits the work among up to eight agents and gets their branches reviewed before merging them.
- **Compare** — Send one prompt to multiple models, each in its own Git worktree. Compare the results and choose the implementation you like best.
- **Review** — Inspect changes by task or turn, comment on diffs and roll back individual changes.
- **Switch** — Start with Claude Code, continue with Codex and keep the conversation.
- **Schedule** — Run recurring tasks locally or on a remote machine.

[Learn more about agents →](https://openidea.sh/en/guide/agents)

## Remote Development

Keep your code, language servers, builds and agents on a remote machine. Close your laptop and let them keep working.

Reconnect from another computer to the same terminals and agent sessions. With OpenIDEA Mobile, you can connect directly to the server to approve commands, answer questions and start new tasks.

[SSH](https://openidea.sh/en/guide/remote/ssh) · [Dev Containers](https://openidea.sh/en/guide/remote/containers) · [P2P](https://openidea.sh/en/guide/remote/p2p) · [Mobile](https://openidea.sh/en/guide/remote/mobile)

## Benchmark

Opening [freqtrade](https://github.com/freqtrade/freqtrade), a Python project with about 770 files.

| Window appears | CPU settles | Memory (USS) |   Quit    |
| :------------: | :---------: | :----------: | :-------: |
|   **0.9 s**    |  **1.1 s**  |  **169 MB**  | **0.3 s** |

Median of five runs with warm caches on Windows 11, a 32-core AMD processor and 62 GB of RAM. Memory includes all child processes.

[Run the benchmark yourself →](perf/compare)

## Documentation

Visit [openidea.sh](https://openidea.sh/en/introduction) for guides, language support and configuration.

Building a plugin? Start with the [Rust SDK quickstart](https://openidea.sh/en/plugins/quickstart). The plugin API is in preview.

## Contributing

Please read the [contributing guide](CONTRIBUTING.md) before opening a pull request.

[Development setup](https://openidea.sh/en/contribute/setup) · [Report a bug](https://github.com/l0ng-ai/openidea/issues) · [Security policy](SECURITY.md)

## Sponsors

<table>
  <tr>
    <td width="180" align="center"><a href="https://openidea.hualong-ai.com/"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/hualong-dark.png"><img src=".github/assets/hualong.png" alt="HuaLongAI" width="120"></picture></a></td>
    <td>Thanks to <strong>HuaLongAI</strong> for sponsoring this project!<br>HuaLongAI is a stable, efficient API relay service for Codex, DeepSeek and Claude models, with 100% direct access to official sources, undiluted models and an average SLA above 99.2%. It offers transparent, token-level billing you can verify line by line, plus enterprise contracts and invoices. <a href="https://openidea.hualong-ai.com/">Sign up through OpenIDEA to get $2 in free credit.</a></td>
  </tr>
</table>

## License

[Apache 2.0](LICENSE) · [Third-party licenses](THIRD_PARTY_LICENSES.md)

---

**Join our community** · [Discord](https://discord.gg/AsZqMgxZm) · [X](https://x.com/l0ng_ai)

<table>
  <tr>
    <td align="center" width="200"><img src=".github/assets/qq-group-qr.png" alt="QQ group QR code" width="150"><br><sub>QQ group 959996167</sub></td>
    <td align="center" width="200"><img src=".github/assets/wechat-contact.png" alt="WeChat contact QR code" width="150"><br><sub>WeChat: add as a contact for a group invite</sub></td>
  </tr>
</table>
