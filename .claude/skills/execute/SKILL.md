---

name: execute
description: ryuiki-opendata の実装ループを最後まで回す — issue/依頼から受け入れ基準を決め、worktree で実装し、scripts/verify.sh が通るまで直し、セルフレビュー後にコミット・push・PR 作成、そのまま /pr-watch に引き継ぐ。「実装して PR まで」「この issue やって」「execute して」で使う。
---

# /execute — 実装から PR までの一本道

引数: issue 番号（`#123` / `123`）または作業内容の説明。

## 0. 起点を固める

1. issue 番号があれば `gh issue view <n> --comments` で本文とコメントを読む。
2. 関係する計画書（`docs/`）を読む。計画書と依頼が食い違うときは、実装前にユーザーに確かめる。
3. **受け入れ基準（Done の定義）を 3〜7 項目のチェックリストで書き出す。** 「何が見えたら終わりか」を、可能な限り機械的に判定できる形（テスト名・コマンド・出力ファイル・数値の許容範囲）で書く。曖昧なまま実装に入らない。ユーザーにしか決められない論点（ライセンス判断、ID 仕様、閾値など）があればここで 1 回だけまとめて聞く。
4. 作業ディレクトリの確認: main チェックアウトの `main` ブランチ上なら、`EnterWorktree`（または `claude --worktree issue/<n>`）で worktree に移る。worktree は `origin/main` から切られる。

## 1. 実装ループ

- 触るパッケージの `AGENTS.md` を先に読む（ルート AGENTS.md の「Per-package guides」）。
- 小さく作って `scripts/verify.sh` を回す → 失敗を読む → 直す、を繰り返す。テストを消す・弱める・skip する形で通すのは禁止。
- 新しい純粋ロジックにはテストを足す（Node は Vitest、Python は pytest）。ネットワークや大きなラスタに依存するテストは、小さな fixture で置き換える。
- 元データ（J-FlwDir のタイルなど）や大きな成果物はコミットしない（ルート AGENTS.md「Data and licenses」）。
- 長い作業（複数セッションにまたがる）は早めに Draft PR を作り、PR 本文のチェックリストを進捗メモとして更新する。

## 2. 完了判定（全部満たすまで次に進まない）

- [ ] `scripts/verify.sh` が exit 0（Stop hook も同じものを強制する）
- [ ] 受け入れ基準を 1 つずつ確認し、根拠（実行したコマンドと結果、該当テスト）を言える
- [ ] 地図・データの成果物があるなら、実際に生成して中身（件数・面積・地図表示）を確かめた

## 3. セルフレビュー（作った本人と別の目で見る）

1. `/simplify` — 重複・冗長を先に潰す。
2. `reviewer` サブエージェントに **差分と受け入れ基準だけ** を渡してレビューさせる（自分の結論は渡さない）。あわせて `/code-review` を使ってよい。
3. 指摘を直したら `scripts/verify.sh` をもう一度通す。
4. スコープ外の変更（ついでのリファクタ、別タスクの修正）が混じっていたら取り除く。

## 4. コミット → push → PR（確認を挟まずに進める）

1. `gh pr list --head <branch> --state all` で同じブランチの PR が merged / closed になっていないか確かめる。
2. コミットメッセージは `feat(<pkg>): 〜` / `fix(<pkg>): 〜` / `chore: 〜` など、scope 付きの短い日本語。
3. `git push -u origin <branch>`、`gh pr create --base main`。本文は `.github/PULL_REQUEST_TEMPLATE.md` に沿い、次を必ず入れる:
   - 変更の概要と理由、`Resolves #<n>`
   - 受け入れ基準のチェックリスト（確認済みのものに ✅）
   - 実行した検証（`scripts/verify.sh` の PASS 行を貼る）
   - データ・ライセンスへの影響（新しい出典、ライセンス判断、流域 ID の変更、公開物の変更）。無ければ「なし」と書く
   - 地図・画面・図の変更があればスクショ。`pnpm map-preview dev` などを起動し、`google-chrome --headless=new --window-size=1400,900 --virtual-time-budget=20000 --screenshot=<scratchpad>/x.png <URL>` で撮って、`Read` で中身を確かめてから付ける。本文には `![説明](./x.png)` と書き、画像のあるディレクトリで `gh pr create|edit --body-file body.md --attach './x.png#説明'` を実行する（gh 2.99 以上。本文中の参照が GitHub の URL に書き換わる）。画像はリポジトリにコミットしない
4. Lefthook が落ちたら原因を直して新しいコミットを作る。`--no-verify` は使わない。

## 5. PR を見張る

PR 番号を添えて `/pr-watch <n>` を 1 回実行する。CI や reviewer の反応を待つ必要がある場合は `/loop /pr-watch <n>` で自走させる。

## 6. 書き戻す（compound）

この PR の作業中に起きたことのうち、次のどれかがあれば、二度と起きないようにする変更を **同じ PR に** 足す:

- ユーザーに訂正された、言い直された、説明を求められた
- verify / CI / レビューで同じ種類の失敗が 2 回以上出た
- AGENTS.md に書いてあれば避けられた調べもの・試行錯誤をした

反映先は強制力の強い順に考える: hook → `verify.sh` / テスト → スキル / `reviewer` → `AGENTS.md`（1〜2 行で短く）。その人だけの好みはリポジトリに入れず、個人メモリに保存してよいか聞く。何も無ければ何もしない。セッションをまたぐ傾向の分析は `/retro` で行う。

## 最後にユーザーへ報告すること

PR の URL、受け入れ基準ごとの結果、verify の結果、残ったリスクや人が判断・実行すべきこと（ライセンス判断、データ取得の登録、公開）、書き戻した教訓（あれば）。失敗が残っているならそのまま「失敗している」と書く。
