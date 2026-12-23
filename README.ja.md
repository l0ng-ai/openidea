<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
    <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="56">
  </picture>
</p>

<p align="center">
  使い慣れた IDE を、Rust で再構築。
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.az.md">Azərbaycanca</a> · <a href="README.ru.md">Русский</a> · 日本語 · <a href="README.ar.md">العربية</a>
</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest"><b>ダウンロード</b></a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh">公式サイト</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/en/introduction">ドキュメント</a>
  &nbsp;·&nbsp;
  <a href="#ベンチマーク">ベンチマーク</a>
  &nbsp;·&nbsp;
  <a href="#プラグイン">プラグイン</a>
  &nbsp;·&nbsp;
  <a href="#コミュニティ">コミュニティ</a>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

OpenIDEA は、キーマップ、ツールウィンドウ、すべてを検索する操作感など、IntelliJ IDEA
のワークフローを Rust コアのネイティブアプリとして実現します。

エディター、コードインサイト、デバッガー、Git、ターミナル、データベースおよび HTTP クライアントを備え、
60 以上の言語に対応。macOS、Windows、Linux 向けビルドを提供しています。

macOS では Homebrew を使ってインストールすることもできます：

```bash
brew install --cask l0ng-ai/tap/openidea
```

## スポンサー

<table>
  <tr>
    <td width="180" align="center"><a href="https://openidea.hualong-ai.com/"><img src=".github/assets/hualong.png" alt="HuaLongAI" width="150"></a></td>
    <td><strong>HuaLongAI</strong> による本プロジェクトへのスポンサーシップに感謝します！<br>HuaLongAI は Codex、DeepSeek、Claude モデル向けの安定した高効率 API リレーサービスで、公式ソースへの 100% 直接アクセス、劣化のないモデル、99.2% 以上の平均 SLA を提供しています。1 行単位で確認可能な透明性の高いトークン従量課金に加え、法人契約や請求書発行にも対応しています。<a href="https://openidea.hualong-ai.com/">OpenIDEA 経由で登録すると $2 分の無料クレジットを獲得できます。</a></td>
  </tr>
</table>

## ベンチマーク

キャッシュが温まった状態で [freqtrade](https://github.com/freqtrade/freqtrade)（Python、約 770 ファイル）を
開いた際の 5 回計測の中央値：

|                                | OpenIDEA             | IntelliJ IDEA 2026.2.3 |
| ------------------------------ | -------------------- | ---------------------- |
| プロジェクトのウィンドウ表示   | **0.9 s**            | 3.1 s                  |
| 準備完了（CPU が安定した状態） | **1.1 s**            | 13.2 s                 |
| メモリ（USS、全プロセス）      | **169 MB**           | 2011 MB                |
| 準備完了までの CPU 時間        | **2.4 s**            | 47.9 s                 |
| アイドル時 CPU                 | 1 コアあたり **4 %** | 1 コアあたり 7 %       |
| 終了                           | **0.3 s**            | 5.9 s                  |

`main` ブランチの OpenIDEA リリースビルドと、デフォルト設定およびプラグインの IDEA を使用し、
Windows 11、32 コア AMD、62 GB RAM 環境で計測しました。
IDEA は Python をより深く解析するため、双方の「準備完了」は同じ作業量を意味するものではありません。
どちらも外部から同じ方法で計測しています。ご自身のマシンやプロジェクトで実行するには [`perf/compare`](perf/compare) を参照してください。

## プラグイン

プラグインにより、アクション、補完、クイックフィックス、ツールウィンドウ、カスタムエディター、
テーマ、ファイルアイコン、言語サポートを追加できます。プラグインはサンドボックス化された WebAssembly
コンポーネントとして動作し、テーマ、アイコンテーマ、言語サポートはコード不要で作成できます。

「Settings › Plugins」からインストールするか、`openidea-plugin new` で独自のプラグインを作成できます。
詳細は [Writing OpenIDEA plugins](https://openidea.sh/en/plugins) を参照してください。
プラグイン API は現在プレビュー版です。

## コミュニティ

- [Discord](https://discord.gg/AsZqMgxZm) — 質問、フィードバック、リリース情報。
- QQ グループ（ID `959996167`）— スキャンして参加：

  <img src=".github/assets/qq-group-qr.png" alt="OpenIDEA QQ グループ QR コード" width="200">

- WeChat グループ — スキャンして参加：

  <img src=".github/assets/wechat-group-9.png" alt="WeChat グループ QR コード" width="200">

- コントリビュート：[CONTRIBUTING.md](CONTRIBUTING.md) と[コントリビューター向けドキュメント](https://openidea.sh/en/contribute/setup)を参照してください。

## ライセンス

[Apache 2.0](LICENSE)。同梱されているサードパーティ製アセットは [`THIRD_PARTY_LICENSES.md`](THIRD_PARTY_LICENSES.md) に記載されています。

<sub>JetBrains とは関係ありません。IntelliJ IDEA は JetBrains s.r.o. の商標です。</sub>
