# Terafactory

<p align="center">
  <a href="../../README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <b>日本語</b> ·
  <a href="README.ko.md">한국어</a> ·
  <a href="README.de.md">Deutsch</a> ·
  <a href="README.es.md">Español</a> ·
  <a href="README.pt-BR.md">Português (Brasil)</a>
</p>

> このページは英語版 README の要約翻訳です。内容が異なる場合は[英語版](../../README.md)が正となります。

**規制のある開発現場のための自律型ソフトウェアファクトリー。自分のマシンで動かせます。**
コーディングエージェントに自分の答案を採点させてはいけません。

Terafactory はトラッカー（GitHub、Jira、Linear）からチケットを取得し、チケットごとに作業領域を用意して、お使いのコーディングエージェント（Claude Code、Codex、OpenCode）を実行します。変更はプルリクエストとして公開され、証拠に基づいて認証されます。型付きゲート、独立したホールドアウトテスト、署名付き証明書、試行ごとの来歴記録です。

![Terafactory floor](../images/floor-board.png)

## 規制のある開発向け

- 受け入れ基準と、それを確認したチェックやテストを証明書に記載します。
- どのセッションが実装し、どのセッションが検査したかを記録します。実装側はホールドアウトテストを読めません。独立性が確認できない場合は `self-certified` と表示します。
- 適用ポリシーはデフォルトブランチから読み込み、検査対象の変更からは読み込みません。
- 証明書の署名と証拠のハッシュはオフラインで検証できます。
- 役割ごとの承認と、二人の承認が必要なベースライン例外があります。
- 記録はお使いのリポジトリとマシンに保存されます。

**できないこと：** Terafactory はアルファ版です。いかなる規制や規格に対しても検証・認証されておらず、このエディションに規制対応パックは含まれません。使うだけでプロセスが準拠することはありません。`CERTIFIED` は本番リリースの承認ではありません。

## 1分で試す

アカウントも API キーもモデル利用料も不要です。Node 20.6 以上と git が必要です。

```bash
git clone https://github.com/aiagentpro/terafactory && cd terafactory
npm ci && npm run demo
```

デモのエージェントはスクリプトです（わざと入れた誤りも含みます）。ループ、ゲート、署名は本物です。1回目の試行は自分のテストに合格しますが隠しテストで却下され、2回目が合格して認証されます。

![npm run demo](../demo.gif)

## 詳しく

- [クイックスタート](../quickstart.md)
- [FAQ](../faq.md)
- [用語と概念](../concepts.md)
- [セキュリティ](../../SECURITY.md)

オープン版は Apache-2.0 ライセンスです。
