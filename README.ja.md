<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
    <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="52">
  </picture>
</h1>

OpenIDEA は、IntelliJ IDEA のキーマップとワークフローに、コーディングエージェントを並行して実行できるワークスペースを組み合わせたオープンソースの IDE です。バックエンドは Rust 製で、macOS、Windows、Linux で動作します。

[ダウンロード](https://github.com/l0ng-ai/openidea/releases/latest) | [ドキュメント](https://openidea.sh/en/introduction) | [プラグイン](https://openidea.sh/plugins) | [ロードマップ](https://openidea.sh/en/roadmap) | [Discord](https://discord.gg/AsZqMgxZm)

[English](README.md) | [简体中文](README.zh-CN.md) | 日本語 | [Русский](README.ru.md) | [Türkçe](README.tr.md) | [Azərbaycanca](README.az.md) | [العربية](README.ar.md)

- **フル機能の IDE。** コードインテリジェンス、デバッガー、テストランナー、Git、データベースクライアント、HTTP クライアントを内蔵しています。
- **60 以上の言語。** Java、Python、TypeScript、Go、Rust、C/C++、C#、PHP などを 1 つのアプリで扱えます。
- **エージェントの並行実行。** Claude Code、Codex、Antigravity などを、それぞれ専用の Git worktree で同時に実行できます。
- **自分のアカウントを使用。** インストールとサインインが済んだエージェント CLI を OpenIDEA が動かします。モデルの再販は行いません。
- **ローカルでもリモートでも。** SSH、WSL、Dev Container で作業できます。切断後も、リモートホスト上のエージェントは動作を続けます。
- **少ないリソース消費。** 770 ファイルの Python プロジェクトを開いた状態でメモリ使用量は 169 MB、IntelliJ IDEA は 2011 MB です（[詳細](#パフォーマンス)）。

## インストール

```bash
# macOS
brew install --cask l0ng-ai/tap/openidea
```

Windows（`.exe`、`.msi`、`.zip`）、Linux（`.deb`、`.rpm`、`.AppImage`）、macOS の `.dmg` は [Releases](https://github.com/l0ng-ai/openidea/releases/latest) から入手できます。いずれも x64 と arm64 に対応しています。

## 対応言語

| 言語                                                                                                                                                                                                                                  | 言語サーバー                       | デバッガー                | テスト                            | カバレッジ | プロファイラー |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------- | --------------------------------- | :--------: | :------------: |
| <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/expui/fileTypes/java_dark.svg"><img src="src/ui/expui/fileTypes/java.svg" width="16" height="16" alt=""></picture>&nbsp;&nbsp;Java                               | java-analyzer、Eclipse JDT LS      | java-analyzer、java-debug | JUnit、TestNG                     |     ✓      |       ✓        |
| <img src="src/ui/brands/kotlin.svg" width="16" height="16" alt="">&nbsp;&nbsp;Kotlin                                                                                                                                                  | Kotlin LSP                         | kotlin-debug-adapter      | JUnit、TestNG                     |     ✓      |       ✓        |
| <img src="src/ui/brands/python.svg" width="16" height="16" alt="">&nbsp;&nbsp;Python                                                                                                                                                  | basedpyright、Pyright、ty、Pyrefly | debugpy                   | pytest、unittest                  |     ✓      |       ✓        |
| <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/expui/fileTypes/typeScript_dark.svg"><img src="src/ui/expui/fileTypes/typeScript.svg" width="16" height="16" alt=""></picture>&nbsp;&nbsp;TypeScript、JavaScript | vtsls、typescript-language-server  | vscode-js-debug           | Jest、Vitest、Playwright、Cypress |     ✓      |       ✓        |
| <img src="src/ui/brands/go.svg" width="16" height="16" alt="">&nbsp;&nbsp;Go                                                                                                                                                          | gopls                              | Delve                     | `go test`、testify                |     ✓      |                |
| <img src="src/ui/brands/rust.svg" width="16" height="16" alt="">&nbsp;&nbsp;Rust                                                                                                                                                      | rust-analyzer                      | CodeLLDB                  | `cargo test`、nextest             |     ✓      |     Linux      |
| <img src="src/ui/brands/cpp.svg" width="16" height="16" alt="">&nbsp;&nbsp;C、C++                                                                                                                                                     | clangd                             | lldb-dap、GDB             | CTest                             |            |     Linux      |
| <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/brands/dotnet_dark.svg"><img src="src/ui/brands/dotnet.svg" width="16" height="16" alt=""></picture>&nbsp;&nbsp;C#                                               | Roslyn、csharp-ls                  | netcoredbg                | xUnit、NUnit、MSTest              |     ✓      |       ✓        |
| <img src="src/ui/brands/php.svg" width="16" height="16" alt="">&nbsp;&nbsp;PHP                                                                                                                                                        | Intelephense、PHPantom、Phpactor   | Xdebug                    | PHPUnit、Pest                     |     ✓      |                |
| <img src="src/ui/brands/ruby.svg" width="16" height="16" alt="">&nbsp;&nbsp;Ruby                                                                                                                                                      | Ruby LSP、Solargraph               | rdbg                      | Minitest、RSpec                   |     ✓      |                |
| <img src="src/ui/brands/swift.svg" width="16" height="16" alt="">&nbsp;&nbsp;Swift                                                                                                                                                    | sourcekit-lsp                      | lldb-dap                  | XCTest、Swift Testing             |     ✓      |                |

Vue、Svelte、Astro、Dart、Scala、Elixir、Zig、Lua、SQL などを含め、全部で 60 以上の言語に対応しています。[全一覧](https://openidea.sh/en/languages/index#support-matrix)を参照してください。

| 分野             | フレームワークとプラットフォーム                             |
| ---------------- | ------------------------------------------------------------ |
| JVM              | Spring、Micronaut、JAX-RS、MyBatis                           |
| Python           | Django、Flask、FastAPI、Jupyter                              |
| Web              | React、Vue、Angular、Svelte、Astro、Express、NestJS、Fastify |
| PHP、Ruby        | Laravel、Symfony、Rails                                      |
| .NET             | ASP.NET Core、Aspire、EF Core                                |
| モバイル、ゲーム | Android（Compose プレビュー対応）、Flutter、Unity、Godot     |

## 内蔵ツール

| ツール            | 主な機能                                                                                                                      |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 検索              | 全体検索（Search Everywhere）、構造検索と置換、パスによる HTTP エンドポイント検索                                             |
| デバッガー        | 条件付きブレークポイント、インラインの変数値、プロセスへのアタッチ。JVM ではクラスの再読み込み、Stream のトレース、ヒープ分析 |
| Git               | 部分コミット、変更リスト、シェルフ、対話的リベース、3-way マージ、ローカル履歴                                                |
| GitHub            | プルリクエストのレビュー、コメント、作成                                                                                      |
| データベース      | PostgreSQL、MySQL、SQL Server、Oracle、SQLite、ClickHouse、Snowflake、DuckDB。実行計画、ER 図、異なるデータベース間の結合     |
| HTTP クライアント | IntelliJ 形式の `.http` ファイルを実行                                                                                        |
| コンテナー        | Docker と Docker Compose                                                                                                      |
| キーマップ        | IntelliJ IDEA、VS Code、Eclipse。`.ideavimrc` を読み込む Vim モード                                                           |
| プラグイン        | [マーケットプレイス](https://openidea.sh/plugins)に 400 近くのプラグイン。WebAssembly のサンドボックスで動作                  |

## コーディングエージェント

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

Hermes Agent、Jcode、OMP のほか、[Agent Client Protocol](https://agentclientprotocol.com) に対応するエージェントも利用できます。設定方法は[セットアップガイド](https://openidea.sh/en/guide/agents#supported-agents)を参照してください。

| 機能                                                            | 説明                                                                                                 |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 並行タスク                                                      | 各タスクを新しい Git worktree、または現在のチェックアウトで実行                                      |
| タスクの状態                                                    | 実行中、入力待ち、レビュー可能なタスクを確認                                                         |
| 差分レビュー                                                    | タスク全体または直前のターンの変更をレビューし、コメントをエージェントに返送                         |
| ロールバック                                                    | 以前のメッセージに戻ると、エージェントが変更したファイルも元に戻る                                   |
| モデル比較                                                      | 1 つのプロンプトを最大 8 つのモデルに送り、結果を並べて比較                                          |
| エージェントの切り替え                                          | 別のエージェントで会話を継続                                                                         |
| セッションのインポート                                          | ターミナルで始めたセッションを継続                                                                   |
| [Swarm](https://openidea.sh/en/guide/agents#swarms)             | コーディネーターがタスクを複数のエージェントに分割。このマシンでも、SSH 経由の別のマシンでも実行可能 |
| [自動化](https://openidea.sh/en/guide/agents#agent-automations) | cron スケジュールでタスクを実行。クラウドサービスは不要                                              |
| [モバイル](https://openidea.sh/en/guide/remote/mobile)          | iOS や Android からタスクを確認し、エージェントに返答（プレビュー版）                                |

## リモート開発

インデックス作成、言語サーバー、ビルド、エージェントは、コードのあるマシンで実行されます。

| 接続方法                                                        | 備考                                                |
| --------------------------------------------------------------- | --------------------------------------------------- |
| [SSH](https://openidea.sh/en/guide/remote/ssh)                  | Linux、macOS、Windows のホスト                      |
| WSL                                                             | SSH を介さず、ディストリビューションを直接開く      |
| [Dev Container](https://openidea.sh/en/guide/remote/containers) | プロジェクトの `devcontainer.json` を使用           |
| [ピアツーピア](https://openidea.sh/en/guide/remote/p2p)         | NAT 配下の Linux と macOS のホストに VPN なしで接続 |
| [ブラウザー](https://openidea.sh/en/guide/web-server)           | 自分のマシンから配信                                |
| [iOS と Android](https://openidea.sh/en/guide/remote/mobile)    | エージェントのタスクを確認し返答（プレビュー版）    |

## パフォーマンス

[freqtrade](https://github.com/freqtrade/freqtrade)（Python、約 770 ファイル）を開いた場合：

|                              | OpenIDEA | IntelliJ IDEA 2026.2.3 |
| ---------------------------- | -------: | ---------------------: |
| プロジェクトウィンドウの表示 |    0.9 s |                  3.1 s |
| 準備完了（CPU が安定）       |    1.1 s |                 13.2 s |
| メモリ（全プロセス）         |   169 MB |                2011 MB |

キャッシュが温まった状態、5 回計測の中央値、デフォルト設定、Windows 11、32 コア AMD、62 GB RAM。IDEA は Python をより深く解析するため、「準備完了」までの作業量は異なります。計測方法とスクリプト：[`perf/compare`](perf/compare)。

## ライセンス

[Apache 2.0](LICENSE)。JetBrains とは関係ありません。IntelliJ IDEA は JetBrains s.r.o. の商標です。
