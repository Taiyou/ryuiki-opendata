# 流域オープンデータカタログ（ryuiki-opendata）

自治体・国・市民がばらばらに公開している自然環境のデータを、**「どの流域のデータか」で引けるようにする**ためのシビックテックプロジェクトです（Code for Japan）。

このリポジトリには、カタログに載せるデータを集める「ファクトリー」と、その基盤になる「オープン流域マップ（流域参照ID）」を置きます。カタログ本体は [KUKAN](https://github.com/kukan-project/kukan) をそのまま使います。

- 企画書：[docs/proposal.md](docs/proposal.md)
- オープン流域マップ 作成計画：[docs/watershed-map-plan.md](docs/watershed-map-plan.md)

## 開発の始め方

必要なもの：Node 24、pnpm 10、[uv](https://docs.astral.sh/uv/)（Python を使うパッケージ用）、jq、gh

```bash
pnpm install
pnpm verify          # = scripts/verify.sh（変更に関係するチェックだけを実行）
```

### Claude Code で開発する

作業は worktree で行います。`main` のチェックアウトを直接編集しようとすると hook が止めます。

```bash
claude --worktree issue-12    # origin/main から worktree を作り、依存を入れて起動
```

セッションの中では、次のスキルで開発のループを回します。

| コマンド                       | 内容                                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------- |
| `/execute <issue番号 or 依頼>` | 受け入れ基準を決め、実装し、`scripts/verify.sh` を通し、セルフレビューして PR を作る    |
| `/pr-watch <PR番号>`           | conflict・CI・レビューコメントを 1 周見て直す。`/loop /pr-watch <n>` で緑になるまで自走 |
| `/retro [日数]`                | 直近のセッションと PR を振り返り、hook・verify・スキル・AGENTS.md への改善を PR にする  |

ルールの詳細は [AGENTS.md](AGENTS.md) にあります。

## ライセンス

- コード：[Mozilla Public License 2.0](LICENSE)
- 生成した流域データ：CC BY 4.0（予定）。クレジット「J-FlwDir（東京大学・京都大学）、国土地理院 基盤地図情報、国土数値情報を加工して作成」
