<p align="center">
  <a href="https://openidea.sh"><img src=".github/assets/readme/banner.webp" alt="OpenIDEA — One IDE. Every Stack. Anywhere." width="100%"></a>
</p>

<h3 align="center">Rust をコアに採用したオープンソースのフルスタック IDE。macOS、Windows、Linux に対応。</h3>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest"><img src="https://img.shields.io/github/v/release/l0ng-ai/openidea?style=flat-square&amp;labelColor=1B1A1A&amp;color=D9582C" alt="Release"></a>
  <a href="https://github.com/l0ng-ai/openidea/stargazers"><img src="https://img.shields.io/github/stars/l0ng-ai/openidea?style=flat-square&amp;labelColor=1B1A1A&amp;color=D9582C" alt="Stars"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-D9582C?style=flat-square&amp;labelColor=1B1A1A" alt="License"></a>
  <a href="https://discord.gg/AsZqMgxZm"><img src="https://img.shields.io/badge/Discord-join-D9582C?style=flat-square&amp;labelColor=1B1A1A&amp;logo=discord&amp;logoColor=white" alt="Discord"></a>
  <a href="https://x.com/l0ng_ai"><img src="https://img.shields.io/badge/@l0ng__ai-D9582C?style=flat-square&amp;labelColor=1B1A1A&amp;logo=x&amp;logoColor=white" alt="X"></a>
</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest"><b>ダウンロード</b></a> &nbsp;·&nbsp;
  <a href="https://openidea.sh/en/introduction"><b>ドキュメント</b></a> &nbsp;·&nbsp;
  <a href="https://openidea.sh/plugins"><b>プラグイン</b></a> &nbsp;·&nbsp;
  <a href="https://openidea.sh/en/roadmap"><b>ロードマップ</b></a>
</p>

<p align="center">
  <sub><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · 日本語 · <a href="README.ru.md">Русский</a> · <a href="README.uk.md">Українська</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.az.md">Azərbaycanca</a> · <a href="README.ar.md">العربية</a></sub>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

## インストール

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

Windows、Linux、macOS 用インストーラー：[GitHub Releases](https://github.com/l0ng-ai/openidea/releases/latest)。x64 と arm64 に対応。

## フルスタック開発

<table>
  <tr>
    <td nowrap><strong>フロントエンド</strong></td>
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
    <td nowrap><strong>バックエンド</strong></td>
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
    <td nowrap><strong>モバイルアプリ</strong></td>
    <td>
      <img src="src/ui/brands/android.svg" width="18" height="18" alt="">&nbsp;Android &emsp;
      <img src="src/ui/brands/flutter.svg" width="18" height="18" alt="">&nbsp;Flutter &emsp;
      <img src="src/ui/brands/swift.svg" width="18" height="18" alt="">&nbsp;Swift
    </td>
  </tr>
  <tr>
    <td nowrap><strong>データベース</strong></td>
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

- **コードインテリジェンス** · 補完、ナビゲーション、リファクタリング、インスペクション。[60 以上の言語](https://openidea.sh/en/languages/index)に対応（対応範囲は言語により異なる）
- **エンドポイント索引** · HTTP メソッドとパスからハンドラーを検索し、ルートからリクエストを生成
- **実行とデバッグ** · ブレークポイント、テスト、カバレッジ、プロファイリング
- **データツール** · SQL 補完、データ編集、実行計画、ER 図、データソースをまたぐ結合
- **開発ツール** · Git、GitHub プルリクエスト、ターミナル、HTTP クライアント、Docker

## マルチエージェント

Claude Code、Codex、Gemini CLI、GitHub Copilot、Cursor など 20 種近くの[エージェント](https://openidea.sh/en/guide/agents)を内蔵し、[ACP](https://agentclientprotocol.com) でさらに追加可能。既存のアカウントを使用し、モデルの再販は行わない。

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

### 編成

- **Swarm** · コーディネーターが作業の分割、割り当て、レビュー、統合を担当。最大 8 メンバーが同時に稼働
- **混成チーム** · エージェント、モデル、推論レベルを組み合わせ、複数の SSH ホストに配置可能
- **比較** · 1 つのタスクに最大 8 案を並列実行し、評価エージェントが比較を補助
- **自動化** · Cron、単発、繰り返しタスクをローカルまたはリモートホストでスケジュール

### 制御

- **分離** · タスクごとに独立した Git worktree を使用可能
- **レビュー** · タスク、ターン、変更箇所の単位で確認し、個別に保持または取り消し
- **ロールバック** · 任意のメッセージに戻り、それ以降にエージェントが変更したファイルも復元
- **引き継ぎ** · 同じ会話の中でエージェントを切り替え、コンテキストを引き継ぐ

### 管理

- **リソース** · スキル、メモリ、プラグイン、モデルプロバイダーを一元管理
- **可観測性** · トークン、所要時間、ツール呼び出しを記録し、OpenTelemetry 形式でエクスポート

## リモート開発

インデックス作成、言語サーバー、ビルド、デバッグ、エージェントは、プロジェクトのあるホストで動作。

- **接続** · [SSH](https://openidea.sh/en/guide/remote/ssh)、WSL、[開発コンテナー](https://openidea.sh/en/guide/remote/containers)、[P2P](https://openidea.sh/en/guide/remote/p2p)
- **永続セッション** · 切断後も、ターミナル、実行中のタスク、エージェントは既定で継続
- **作業の再開** · 別のコンピューターから同じプロジェクトとセッションに再接続

## モバイル

[iOS / Android クライアント](https://openidea.sh/en/guide/remote/mobile)（プレビュー版）。

- **同期** · デスクトップのプロジェクト、ターミナル、エージェントタスク、未保存の変更にアクセス
- **対応** · 進捗の確認、権限リクエストへの回答、新しいタスクの作成
- **直接接続** · P2P または SSH でリモートホストに接続。デスクトップの起動は不要

## パフォーマンス

<table>
  <tr>
    <td align="center" width="220"><img src=".github/assets/readme/perf-window.webp" width="180" alt="0.9 s"><br><sub>ウィンドウ表示</sub></td>
    <td align="center" width="220"><img src=".github/assets/readme/perf-ready.webp" width="180" alt="1.1 s"><br><sub>準備完了</sub></td>
    <td align="center" width="220"><img src=".github/assets/readme/perf-memory.webp" width="180" alt="169 MB"><br><sub>メモリ</sub></td>
    <td align="center" width="220"><img src=".github/assets/readme/perf-quit.webp" width="180" alt="0.3 s"><br><sub>終了</sub></td>
  </tr>
</table>

<sub>[freqtrade](https://github.com/freqtrade/freqtrade)、約 770 ファイル。キャッシュ済み、5 回の中央値。Windows 11、32 コア AMD、RAM 62 GB。メモリは全プロセスの合計。[測定方法](perf/compare)</sub>

## プラグイン

- **拡張** · 言語、フレームワーク、ツールウィンドウ、エディター、データソース、テーマ
- **隔離** · WebAssembly サンドボックス、明示的な権限、オンデマンド読み込み
- **開発** · Rust SDK と `openidea-plugin` CLI。API はプレビュー版

[プラグインを探す](https://openidea.sh/plugins) · [プラグインを作る](https://openidea.sh/en/plugins/quickstart)

## コミュニティ

[Discord](https://discord.gg/AsZqMgxZm) · [X](https://x.com/l0ng_ai)

## ライセンス

[Apache 2.0](LICENSE)。サードパーティのリソースは [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) を参照。
