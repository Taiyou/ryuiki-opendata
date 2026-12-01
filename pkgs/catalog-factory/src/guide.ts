/**
 * The registration guide (登録の手引き): what a draft must satisfy, never how
 * to produce it (docs/catalog-factory-plan.md). Served as the MCP resource
 * `guide://registration` and by the `read_guide` tool. `validate_draft`
 * (issue #33) checks the same rules, so change both together.
 */

export const GUIDE_URI = "guide://registration";

/** Hard limits of KUKAN v0.51.1 that the rules depend on. */
export const LIMITS = {
  fileMb: 100,
  geojsonMapMb: 32,
  nameMaxLength: 100,
} as const;

export const NAME_PATTERN = /^ws-[a-z0-9._-]+$/;

export function guideText(o: { clipVersion: string; clipCredit: string }) {
  return `# 流域オープンデータ 登録の手引き

このサーバーは、流域のデータを KUKAN に**非公開の下書き**として登録するための入口です。人が KUKAN の画面で下書きを確かめて公開します。公開と削除はできません。

この手引きは「登録するものが何を満たすか」だけを書きます。元データの探し方・取得・変換・切り出し・分割は、あなた（エージェント）が中身を見て、自分の環境と道具で決めてください。

## 役割

- **あなた**：元データを探して取得し、中身を見て手順を決め、加工する。題名・説明・列の説明を書く。処理の記録を残す
- **このサーバー**：この手引き、正本の流域ポリゴン（\`get_watershed_geometry\`）、流域タグの計算、決まりごとの検査、KUKAN の下書きへの書き込み
- **流域 ID を名前や位置から引く**：流域解決の MCP（watershed-api）を使う。ID の文字列から親子や水系を推測しない

## 決まりごと

### データセット

- \`name\` は \`ws-\` で始め、英小文字・数字・\`.\` \`_\` \`-\` だけで ${LIMITS.nameMaxLength} 文字まで（\`${NAME_PATTERN.source}\`）。同じものを取り直すときは同じ名前を使う
- **ライセンスはあなたが判断する。** このサーバーのツールは元データのライセンスを確かめない。配布ページの利用条件を読み、出してよいものだけを登録する
  - 私たちが出すデータは CC BY 4.0（\`license_id\` の既定 \`CC-BY-4.0\`）。**CC BY 4.0 で出せない元データは登録しない**（非商用 NC、改変禁止 ND、継承 SA・ODbL など）。記録ごとにライセンスが違うデータは、出せるものだけを残す
  - 利用者がそれでも登録すると決めたとき（身内のデモなど）は、\`license_id\` を実態に合わせ（例 \`other-nc\`）、説明の冒頭にその理由と「公開しない」ことを書く
  - \`source_license\` には元データのライセンスを、配布ページの表示のとおりに書く。公開する人がこれを見て確かめる
- 組織は「流域オープンデータ」で、サーバーが入れる。出典は組織ではなく extras と説明に書く
- 説明（\`notes\`）には、何のデータか、どの流域か、元データと加工の内容、\`credit\` と同じ出典の文を書く

### extras

| キー | 値 | 誰が入れるか |
| --- | --- | --- |
| \`watershed_ids\` | 自分と祖先の流域 ID の配列 | サーバー（\`tag_watersheds\`）。直接書かない |
| \`watershed_id_version\` | 流域 ID の版 | サーバー |
| \`watershed_tagging\` | \`clip\`（流域で切り出した）、\`point\`（点が流域に入る）、\`admin-overlap\`（市町村が流域にかかる）のどれか | あなたが選び、サーバーが記録する |
| \`clip_geometry\` | 切り出しに使った流域ポリゴンの版（\`clip\` のとき）。今の版は \`${o.clipVersion}\` | あなた |
| \`source_url\` | 元データの URL | あなた |
| \`source_license\` | 元データのライセンス | あなた |
| \`credit\` | 出典の表記。元データの出典と、加工したことを書く | あなた |
| \`derived_from\` | 元データのデータセット名や DOI | あなた |
| \`retrieved_at\` | 元データを取得した日時（ISO 8601） | あなた |
| \`factory\` | ファクトリーが作った目印 | サーバー |

\`clip\` のときは、\`credit\` に流域ポリゴンの出典も書く：「${o.clipCredit}」

### リソース（ファイル）

- **処理の記録を 1 つ以上**登録する（必須）。使ったスクリプトか、手順を書いた Markdown。後から誰でも同じ結果を作れるように、元データの取得先・取得日時・道具とその版・切り出しや絞り込みの条件を書く
- 1 ファイル ${LIMITS.fileMb} MB まで。GeoJSON は地図で表示できる ${LIMITS.geojsonMapMb} MB までにし、超えるときは小流域ごとなどに分ける
- 座標は WGS84（経度・緯度）にする
- ファイルは署名付き URL に直接送る。中身をこのサーバーやモデルに通さない（\`get_upload_url\` → PUT → \`complete_upload\`）。処理の記録は \`role: processing_record\`、データは \`role: data\` にする

### 流域タグ

- \`tag_watersheds\` で付ける。\`watershed_ids\` を自分で書くことはできない
- 範囲は、アップロードした GeoJSON のリソースか、小さな GeoJSON で渡す。\`clip\` のときは切り出しに使った流域の ID も渡す
- \`validate_draft\` が \`ok: true\` になるまで直す。\`warnings\` は公開する人が確かめる点。\`validate_draft\` は形（項目・出典の書き方・処理の記録・上限）を確かめるだけで、ライセンスの判断はしない

### 重複

- 公開済みのデータセットに同じ \`source_url\` のものがあれば、\`validate_draft\` が知らせる。公開済みのデータセットは、このサーバーからは変えられない

## 流域ポリゴン

- 切り出しには \`get_watershed_geometry\` が返す正本の流域ポリゴン（簡略化なし）を使う。流域解決の MCP が返すポリゴンは表示用に簡略化されている
- 流域は地形（J-FlwDir、約 30 m の格子）から計算したもの。都市部では下水道や水路で実際の水の流れが違うことがある
- いまの流域 ID は v0（デモ用）。検証用の KUKAN でだけ使う

## KUKAN の制約

- 下書きは検索の索引に入らず、extras で探せない。名前で引く
- 外部 URL のリソースも KUKAN が取得して取り込む。上限は ${LIMITS.fileMb} MB で、取得に失敗するとその取り込みは止まる
- ラスタ（GeoTIFF）は画像として表示されるだけ。NetCDF・GRIB は読めない
- 範囲での検索はない。流域で引くのは \`watershed_ids\` の完全一致だけ

## 出典ごとの注意

判断の材料です。手順ではありません。新しい出典とライセンスは、公開する人が下書きを確かめるときに全件を見ます。

| データ種 | 元データの例 | 注意 |
| --- | --- | --- |
| ダムなどの地物 | 国土数値情報 | 使用許諾条件はデータごとに配布ページに書いてある。「オープンデータ（CC_BY_4.0）」のものは登録できる（同じデータでも年度で条件が違う）。「商用可」「非商用」のものは旧国土情報利用約款が適用され、CC BY 4.0 では出せない。**ダム（W01）は「非商用」**（有償刊行物から作成。2026-12 に配布ページで確認）なので登録しない。\`source_license\` には配布ページの表示（例「国土数値情報 オープンデータ（CC_BY_4.0）」）を書く。出典の書き方：「国土数値情報（○○データ）」（国土交通省）（配布ページの URL）（取得日）をもとに加工して作成 |
| 降水量 | 気象庁のアメダス（観測所と時系列） | 格子の解析雨量は有償の GRIB2 で、KUKAN も読めない |
| 植生 | 環境省の 1/25,000 植生図 | 切り出しても ${LIMITS.geojsonMapMb} MB を超えやすい。ライセンスは要確認 |
| 生物の出現記録 | GBIF（iNaturalist の研究用グレードの記録を含む） | iNaturalist の API は矩形でしか絞れず、ライセンスも記録ごとに違う。GBIF ならポリゴンとライセンスで絞れ、引用用の DOI も付く。CC BY-NC の記録は除く |
| OpenStreetMap の地物 | ― | ODbL には継承の条件があり、CC BY 4.0 の派生データとしては出さない。リンクだけにする |
`;
}
