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
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.az.md">Azərbaycanca</a> · <a href="README.ru.md">Русский</a> · 日本語 · <a href="README.ar.md">العربية</a> · <a href="README.uk.md">Українська</a>
</p>

<p align="center">
  <a href="#ダウンロード"><b>ダウンロード</b></a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh">公式サイト</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/en/introduction">ドキュメント</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/plugins">プラグイン</a>
  &nbsp;·&nbsp;
  <a href="https://discord.gg/AsZqMgxZm">Discord</a>
  &nbsp;·&nbsp;
  <a href="https://x.com/l0ng_ai">X</a>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

## ダウンロード

| プラットフォーム | ダウンロード                                                                                       |
| ---------------- | -------------------------------------------------------------------------------------------------- |
| **macOS**        | [Apple Silicon · Intel][desktop]                                                                   |
| **Windows**      | [EXE · MSI · ポータブル版][desktop]                                                                |
| **Linux**        | [AppImage · DEB · RPM][desktop]                                                                    |
| **iOS / iPadOS** | [TestFlight](https://testflight.apple.com/join/AnGmv4mr) （プレビュー版）                          |
| **Android**      | [ARM64 APK](https://github.com/l0ng-ai/openidea/releases?q=%22OpenIDEA+Mobile%22) （プレビュー版） |

[desktop]: https://github.com/l0ng-ai/openidea/releases/latest

デスクトップ版はすべての OS で x64 と ARM64 に対応しています。

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

[すべてのリリース](https://github.com/l0ng-ai/openidea/releases) · [インストールガイド](https://openidea.sh/en/guide/install) · [設定のインポート](https://openidea.sh/en/guide/migrate)

## 主な機能

OpenIDEA は、コアを Rust で実装した軽量なオープンソースの IDE です。IntelliJ IDEA でおなじみのショートカットやツールウィンドウ、Search Everywhere をそのまま使えます。VS Code、Eclipse、Vim のキーマップも用意しています。

- **60 以上の言語** — Java、Kotlin、Go、Rust、Python、TypeScript、C#、PHP、Swift [など](https://openidea.sh/en/languages/index)。
- **コーディング支援** — コード補完、定義への移動、インスペクション、クイックフィックス、リファクタリング。
- **実行とデバッグ** — ブレークポイント、テストの実行、コードカバレッジの計測、プロファイリング。
- **組み込みツール** — Git、GitHub のプルリクエスト、Docker、ターミナル、HTTP クライアント、データベースクライアント。
- **リモート開発** — SSH や P2P で接続したり、WSL や開発コンテナ内のプロジェクトを開いたりできます。
- **モバイル** — スマートフォンからプロジェクト、ターミナル、エージェントにアクセスできます。
- **プラグイン** — [マーケットプレイス](https://openidea.sh/plugins)から IDE の機能を拡張できます。プラグインは WebAssembly サンドボックス内で動作します。

## コーディングエージェント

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

Claude Code、Codex、Gemini CLI、GitHub Copilot、Cursor、OpenCode をお使いのアカウントで利用できます。[ACP](https://agentclientprotocol.com) に対応したエージェントも追加できます。

- **Swarm** — 目標を伝えると、コーディネーターがタスクを分割し、最大 8 つのエージェントに割り振ります。各ブランチはレビューを経てマージされます。
- **比較** — 同じプロンプトを複数のモデルに送り、それぞれ独立した Git worktree で作業させます。結果を比較して、採用する実装を選べます。
- **レビュー** — タスクごと、または会話のターンごとに差分を確認し、コメントを付けたり、個別の変更を元に戻したりできます。
- **切り替え** — Claude Code で始めた会話をそのまま Codex に引き継げます。
- **スケジュール** — ローカルやリモートマシンでタスクを定期的に実行できます。

[エージェントについて詳しく見る →](https://openidea.sh/en/guide/agents)

## リモート開発

コードをリモートマシンに置き、そこで言語サーバー、ビルド、エージェントを実行できます。ノート PC を閉じても、リモートでの処理は続きます。

別の PC から再接続すると、同じターミナルやエージェントのセッションで作業を再開できます。OpenIDEA Mobile からサーバーに直接接続して、コマンドの承認、質問への回答、新しいタスクの開始もできます。

[SSH](https://openidea.sh/en/guide/remote/ssh) · [開発コンテナ](https://openidea.sh/en/guide/remote/containers) · [P2P](https://openidea.sh/en/guide/remote/p2p) · [モバイル](https://openidea.sh/en/guide/remote/mobile)

## ベンチマーク

約 770 ファイルの Python プロジェクト [freqtrade](https://github.com/freqtrade/freqtrade) を開いたときの測定結果です。

| ウィンドウ表示 | CPU 使用率の安定 | メモリ使用量（USS） |   終了    |
| :------------: | :--------------: | :-----------------: | :-------: |
|   **0.9 s**    |    **1.1 s**     |     **169 MB**      | **0.3 s** |

Windows 11、32 コアの AMD プロセッサ、メモリ 62 GB の環境で、キャッシュがある状態で 5 回測定した中央値です。メモリ使用量にはすべての子プロセスを含みます。

[ベンチマークを実行する →](perf/compare)

## ドキュメント

使い方、言語ごとの対応状況、設定方法は [openidea.sh](https://openidea.sh/en/introduction) をご覧ください。

プラグイン開発は [Rust SDK クイックスタート](https://openidea.sh/en/plugins/quickstart)から始められます。プラグイン API はプレビュー版です。

## 開発への参加

プルリクエストを作成する前に、[コントリビューションガイド](CONTRIBUTING.md)をお読みください。

[開発環境の構築](https://openidea.sh/en/contribute/setup) · [バグを報告](https://github.com/l0ng-ai/openidea/issues) · [セキュリティポリシー](SECURITY.md)

## ライセンス

[Apache 2.0](LICENSE) · [サードパーティライセンス](THIRD_PARTY_LICENSES.md)

---

**コミュニティに参加** · [Discord](https://discord.gg/AsZqMgxZm) · [X](https://x.com/l0ng_ai)
