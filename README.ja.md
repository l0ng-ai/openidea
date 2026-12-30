# OpenIDEA

**One IDE. Every Stack. Anywhere.**

Rust をコアに採用したオープンソースのフルスタック IDE。macOS、Windows、Linux に対応。

`フルスタック` `マルチエージェント` `リモート開発` `モバイル` `軽量` `プラグイン`

[ダウンロード](https://github.com/l0ng-ai/openidea/releases/latest) · [ドキュメント](https://openidea.sh/en/introduction) · [プラグイン](https://openidea.sh/plugins) · [ロードマップ](https://openidea.sh/en/roadmap) · [Discord](https://discord.gg/AsZqMgxZm) · [X](https://x.com/l0ng_ai)

[English](README.md) · [简体中文](README.zh-CN.md) · 日本語 · [Русский](README.ru.md) · [Українська](README.uk.md) · [Türkçe](README.tr.md) · [Azərbaycanca](README.az.md) · [العربية](README.ar.md)

## インストール

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

Windows、Linux、macOS 用インストーラー：[GitHub Releases](https://github.com/l0ng-ai/openidea/releases/latest)。x64 と arm64 に対応。

## フルスタック開発

| 領域               | 技術スタック                                                       |
| ------------------ | ------------------------------------------------------------------ |
| **フロントエンド** | JavaScript、TypeScript、React、Vue、Angular、Svelte                |
| **バックエンド**   | Java、Kotlin、Go、Python、C#、PHP、Ruby、Rust                      |
| **モバイルアプリ** | Android、Jetpack Compose、Flutter、Swift                           |
| **データベース**   | PostgreSQL、MySQL、SQL Server、Oracle、SQLite、ClickHouse、MongoDB |

- **コードインテリジェンス** · 補完、ナビゲーション、リファクタリング、インスペクション。[60 以上の言語](https://openidea.sh/en/languages/index)に対応（対応範囲は言語により異なる）
- **エンドポイント索引** · HTTP メソッドとパスからハンドラーを検索し、ルートからリクエストを生成
- **実行とデバッグ** · ブレークポイント、テスト、カバレッジ、プロファイリング
- **データツール** · SQL 補完、データ編集、実行計画、ER 図、データソースをまたぐ結合
- **開発ツール** · Git、GitHub プルリクエスト、ターミナル、HTTP クライアント、Docker

## マルチエージェント

Claude Code、Codex、Gemini CLI、GitHub Copilot、Cursor など 20 種近くの[エージェント](https://openidea.sh/en/guide/agents)を内蔵し、[ACP](https://agentclientprotocol.com) でさらに追加可能。既存のアカウントを使用し、モデルの再販は行わない。

**編成**

- **Swarm** · コーディネーターが作業の分割、割り当て、レビュー、統合を担当。最大 8 メンバーが同時に稼働
- **混成チーム** · エージェント、モデル、推論レベルを組み合わせ、複数の SSH ホストに配置可能
- **比較** · 1 つのタスクに最大 8 案を並列実行し、評価エージェントが比較を補助
- **自動化** · Cron、単発、繰り返しタスクをローカルまたはリモートホストでスケジュール

**制御**

- **分離** · タスクごとに独立した Git worktree を使用可能
- **レビュー** · タスク、ターン、変更箇所の単位で確認し、個別に保持または取り消し
- **ロールバック** · 任意のメッセージに戻り、それ以降にエージェントが変更したファイルも復元
- **引き継ぎ** · 同じ会話の中でエージェントを切り替え、コンテキストを引き継ぐ

**管理**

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

| ウィンドウ表示 | 準備完了 | メモリ |  終了 |
| -------------: | -------: | -----: | ----: |
|          0.9 s |    1.1 s | 169 MB | 0.3 s |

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
