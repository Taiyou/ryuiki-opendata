# datafactory

流域オープンデータカタログのデータファクトリーを、エージェントからすぐ使えるようにするプラグインです。

- MCP `ryuiki-watershed`（流域解決）：流域 ID を ID・名前・位置・図形から引く。読み取りだけで、トークンは要りません
- MCP `ryuiki-factory`（登録ファクトリー）：登録の手引き、正本の流域ポリゴン、KUKAN への非公開の下書きの書き込み。書き込みには、あなた自身の KUKAN API トークンが要ります
- スキル `kukan-registration`：登録の進め方

> [!WARNING]
> 流域 ID は v0（デモ）です。v1 の ID が出るまで、後に残る場所に v0 の ID を書かないでください。factory が書き込むのは検証用の KUKAN だけです。

形式は [Agent Plugins](https://agent-plugins.org/) 1.0.0（`plugin.json`・`mcp.json`・`skills/`）と、Claude Code のプラグイン（`.claude-plugin/plugin.json`）の両方です。

## KUKAN のトークン

書き込みに使うのは、あなたの KUKAN アカウントの API トークンです（KUKAN の画面 → API トークン。期限を付けてください）。アカウントが組織 `ryuiki-opendata` の editor になっている必要があります。メンバーへの追加は管理者に頼んでください。

トークンは人と共有せず、会話にも貼らないでください。プラグインのファイルにも入っていません。各自が自分のクライアントで設定します。トークンがなくても、流域解決と、factory の `read_guide`・`get_watershed_geometry` は使えます。

## 入れ方

### Claude Code

```
/plugin marketplace add yu23ki14/ryuiki-opendata
/plugin install datafactory@ryuiki-opendata
```

有効にするときに KUKAN API トークンを聞かれます。入れた値は OS の安全な保管場所に保存されます。流域を引くだけなら空のままでかまいません。あとから変えるときは `/plugin` → datafactory → 設定。

### Agent Plugins に対応したクライアント

このディレクトリ（`agent-plugins/datafactory/`）をクライアントの手順に従って読み込みます。`mcp.json` にはトークンを書けないので（仕様で秘密情報は禁止）、書き込みを使うときは factory だけ、下の「自分の MCP 設定に書く」でトークン付きの設定を足してください。

## 自分の MCP 設定に書く（別の URL・トークン付き）

プラグインの URL は固定です。別のデプロイやローカルの開発サーバー（`pnpm watershed-api dev` は `http://localhost:5175/mcp`、`pnpm catalog-factory dev` は `http://localhost:5176/mcp`）につなぐときや、プラグインでトークンを渡せないクライアントでは、クライアントの MCP 設定に直接書きます。トークンは環境変数 `KUKAN_TOKEN` に入れておく例です。

**Claude Code**

```
claude mcp add --transport http ryuiki-factory-local http://localhost:5176/mcp --header 'Authorization: Bearer ${KUKAN_TOKEN}'
```

単引用符で囲み、`${KUKAN_TOKEN}` をシェルに展開させずにそのまま登録します（二重引用符だと、トークンそのものが `~/.claude.json` に平文で残ります）。名前はプラグインの `ryuiki-factory` と分けます。

**Codex**（`~/.codex/config.toml`）

```toml
[mcp_servers.ryuiki-factory]
url = "https://ryuiki-catalog-factory.invalid/mcp"
bearer_token_env_var = "KUKAN_TOKEN"
```

**Cursor**（`mcp.json`）

```json
{
  "mcpServers": {
    "ryuiki-factory": {
      "url": "https://ryuiki-catalog-factory.invalid/mcp",
      "headers": { "Authorization": "Bearer ${env:KUKAN_TOKEN}" }
    }
  }
}
```

Cursor は、版によってヘッダーの `${env:…}` が展開されないことがありました。書き込みで「トークンがない」と返るときは、Cursor を更新してください。

**Claude Chat（Web）・Cowork**：設定 → コネクタ → カスタムコネクタを追加。手順は [`pkgs/catalog-factory/AGENTS.md`](../../pkgs/catalog-factory/AGENTS.md) の「Connecting a client」にあります。

## URL について

今の URL（`*.invalid`）は仮の値で、つながりません。本番のデプロイ先が決まったら差し替えます。

## ライセンス

MPL-2.0。流域データのクレジットとライセンスは、各ツールの結果に含まれます。
