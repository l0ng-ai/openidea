<p align="center">
  <a href="https://openidea.sh">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
      <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="80">
    </picture>
  </a>
</p>

<h3 align="center">One IDE. Every Stack. Anywhere.</h3>

<p align="center">あらゆる技術スタックを、どのマシンでも。オープンソースのフルスタック IDE。</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest"><img src="https://img.shields.io/github/v/release/l0ng-ai/openidea?style=flat-square" alt="Release"></a>
  <a href="https://discord.gg/AsZqMgxZm"><img src="https://img.shields.io/badge/Discord-5865F2?style=flat-square&amp;logo=discord&amp;logoColor=white" alt="Discord"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue?style=flat-square" alt="Apache 2.0"></a>
</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest">ダウンロード</a> ·
  <a href="https://openidea.sh/en/introduction">ドキュメント</a> ·
  <a href="https://openidea.sh/plugins">プラグイン</a> ·
  <a href="https://openidea.sh/en/roadmap">ロードマップ</a>
</p>

<p align="center">
  <sub><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · 日本語 · <a href="README.ru.md">Русский</a> · <a href="README.uk.md">Українська</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.az.md">Azərbaycanca</a> · <a href="README.ar.md">العربية</a></sub>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

OpenIDEA は Rust をコアに採用したフルスタック IDE です。フロントエンド、バックエンド、モバイルアプリ、SQL を 1 つのウィンドウで書けます。作業をコーディングエージェントのチームに任せ、プロジェクトをリモートマシンに置き、スマートフォンから進み具合を確認できます。macOS、Windows、Linux に対応しています。

## インストール

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

Windows、Linux、macOS のインストーラーは[最新リリース](https://github.com/l0ng-ai/openidea/releases/latest)からダウンロードできます。すべて x64 と arm64 に対応しています。IntelliJ IDEA、VS Code、Eclipse、Vim のキーマップを内蔵し、[設定のインポート](https://openidea.sh/en/guide/migrate)も可能です。

## フルスタック開発

Search Everywhere に `POST /api/users` と入力すると、それを処理するメソッドが開きます。Spring、FastAPI、Django、Laravel、ASP.NET Core、Express、NestJS、Go に対応しています。ルートからリクエストを生成し、ブレークポイントで止め、書き込まれた行を確認できます。

データベースクライアントはスキーマをもとに SQL を補完し、結果をその場で編集できます。1 つの `SELECT` で PostgreSQL、ClickHouse、SQLite のテーブルを結合できます。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/db-dark.webp">
    <img src=".github/assets/readme/db-light.webp" alt="3 つのデータベースを結合するクエリとその結果" width="100%">
  </picture>
</p>

<table>
  <tr>
    <th align="left">フロントエンド</th>
    <td>TypeScript、React、Vue、Angular、Svelte、Next.js、Astro</td>
  </tr>
  <tr>
    <th align="left">バックエンド</th>
    <td>Java、Kotlin、Go、Python、C#、PHP、Ruby、Rust、C++</td>
  </tr>
  <tr>
    <th align="left">モバイルアプリ</th>
    <td>Android（Compose プレビュー）、Flutter（ホットリロード）、Swift</td>
  </tr>
  <tr>
    <th align="left">データベース</th>
    <td>PostgreSQL、MySQL、SQL Server、Oracle、SQLite、ClickHouse、MongoDB</td>
  </tr>
</table>

リファクタリング、テスト、カバレッジ、プロファイリング、Git、GitHub プルリクエスト、Docker を内蔵しています。60 以上の言語に対応しています。[言語ごとの対応状況](https://openidea.sh/en/languages/index)をご覧ください。

## コーディングエージェント

すでに契約しているエージェントをそのまま使えます。Claude Code、Codex、Gemini CLI、GitHub Copilot、Cursor など 20 種近くに標準で対応し、[ACP](https://agentclientprotocol.com) 対応のエージェントも追加できます。実行にはご自身のアカウントを使います。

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

### 大きなタスクを Swarm に任せる

目標をコーディネーターに伝えると、作業を分割し、最大 8 つのエージェントに同時に割り当て、各ブランチをレビューしてから統合します。メンバーごとに異なるエージェントやモデルを選べ、SSH で別のマシンでも実行できます。[Swarm ガイド](https://openidea.sh/en/guide/agents#swarms)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/swarm-dark.webp">
    <img src=".github/assets/readme/swarm-light.webp" alt="Swarm の作業中タスク、担当、レビュー状況" width="100%">
  </picture>
</p>

### 同じタスクでモデルを比べる

1 つのプロンプトを最大 8 つのモデルに送り、それぞれ専用の Git worktree で実装させます。評価エージェントがテスト、ビルド、lint を含めて結果を比較します。気に入ったものを採用し、あとから取り消すこともできます。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/compare-dark.webp">
    <img src=".github/assets/readme/compare-light.webp" alt="1 つのタスクに対する 3 案の評価" width="100%">
  </picture>
</p>

### 変更を決めるのはあなた

- **タスク、ターン、変更箇所ごとにレビュー。** diff の行にコメントを付けてエージェントに戻せます。
- **どのメッセージにも戻れます。** その後にエージェントが変更したファイルも復元されます。
- **途中でエージェントを交代。** Claude Code で始めて Codex で続けても、会話は引き継がれます。ターミナルで始めたセッションもインポートできます。
- **定型作業をスケジュール。** cron で毎朝プロンプトを実行できます。手元でもリモートホストでも動き、クラウドサービスは不要です。
- **トークンの使い道を確認。** ターンごとの使用量、時間、ツール呼び出しを表示し、OpenTelemetry のトレースとしてエクスポートできます。

## リモート開発

[SSH](https://openidea.sh/en/guide/remote/ssh)、WSL、[開発コンテナー](https://openidea.sh/en/guide/remote/containers)、または VPN 不要の [P2P 接続](https://openidea.sh/en/guide/remote/p2p)でプロジェクトを開けます。インデックス作成、言語サーバー、ビルド、エージェントはコードのあるマシンで動きます。ノート PC を閉じても処理は続き、別のコンピューターから同じターミナルとセッションに再接続できます。

## スマートフォン

コードをスキャンして [iOS / Android アプリ](https://openidea.sh/en/guide/remote/mobile)をコンピューターに接続します。同じプロジェクト、ターミナル、エージェントが表示され、未保存の変更も見られます。コマンドの承認、質問への回答、新しいタスクの開始ができます。コンピューターの電源が切れていても、リモートサーバーに直接接続できます。アプリはプレビュー版です。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/mobile-dark.webp">
    <img src=".github/assets/readme/mobile-light.webp" alt="タスク一覧、コマンドの承認、エージェントからの質問を表示したスマートフォンアプリ" width="88%">
  </picture>
</p>

## パフォーマンス

約 770 ファイルの Python プロジェクト [freqtrade](https://github.com/freqtrade/freqtrade) を開いた場合：

| ウィンドウ表示 | 作業可能  | メモリ（全プロセス） |   終了    |
| :------------: | :-------: | :------------------: | :-------: |
|   **0.9 s**    | **1.1 s** |      **169 MB**      | **0.3 s** |

キャッシュ済み、5 回の中央値。Windows 11、32 コア AMD、RAM 62 GB。[ベンチマークを試す](perf/compare)。

## プラグイン

言語サポート、フレームワーク、ツールウィンドウ、データベース、テーマを[マーケットプレイス](https://openidea.sh/plugins)からインストールできます。プラグインは WebAssembly サンドボックスで動き、許可した機能だけを使えます。開発は [Rust SDK クイックスタート](https://openidea.sh/en/plugins/quickstart)から始められます。プラグイン API はプレビュー版です。

## コミュニティ

質問やフィードバックは [Discord](https://discord.gg/AsZqMgxZm) へ。開発の最新情報は [X](https://x.com/l0ng_ai) で発信しています。

## ライセンス

OpenIDEA は [Apache License 2.0](LICENSE) で公開されています。同梱のサードパーティリソースは [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) をご覧ください。
