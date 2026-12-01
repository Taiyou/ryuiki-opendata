---

name: kukan-registration
description: 流域のデータを KUKAN（流域オープンデータカタログ）に非公開の下書きとして登録する。流域 ID を名前や位置から引くときにも使う。「このデータを流域カタログに登録して」「相模川の流域 ID は？」「流域で切り出して KUKAN に載せて」で使う。
---

# 流域データを KUKAN に下書き登録する

このプラグインの MCP は2つです。

- `ryuiki-watershed`（流域解決）：流域 ID を ID・名前・位置・図形から引く。読み取りだけで、トークンは要りません
- `ryuiki-factory`（登録ファクトリー）：登録の手引き、正本の流域ポリゴン、KUKAN の下書きへの書き込み

## 進め方

1. **最初に `read_guide` を呼び、手引きを読む。** 何を満たせば登録できるか（extras の項目、出典の書き方、ライセンス、上限）は手引きにだけ書いてあります。ここには写していません。手引きと食い違ったら手引きに従ってください
2. 流域 ID は `search_watersheds`・`find_watershed_by_location`・`get_watershed`・`watersheds_for_geometry` で引く。ID の文字列から親子や水系を推測しない
3. 切り出しには `get_watershed_geometry` が返す正本の流域ポリゴンを、自分の環境で取得して使う。ポリゴンをモデルの入力に貼らない
4. 書き込みは `create_or_update_draft` → `get_upload_url` → （ファイルを署名付き URL に送る）→ `complete_upload` → `tag_watersheds` → `validate_draft` の順。`validate_draft` が通るまで直す
5. 終わったら、下書きの名前と、人が KUKAN の画面で確かめて公開することを利用者に伝える。公開と削除はこのツールではできません

## 気をつけること

- 流域 ID は v0（デモ）です。v1 の ID が出るまで、後に残る場所（本番のカタログ、論文、他のデータの属性）に v0 の ID を書かない
- 書き込みのツールが「トークンがない」と返したら、利用者に KUKAN の API トークンを設定してもらう。Claude Code ならプラグインの設定（`/plugin` → datafactory → 設定）、ほかのクライアントはこのプラグインの README を案内する。トークンを会話に貼ってもらわない
- 流域は地形から計算したものです。都市部では下水道や水路で実際の水の流れと違うことがあります
