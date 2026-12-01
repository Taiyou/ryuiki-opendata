/**
 * The remote MCP server: the factory's only entry point (Streamable HTTP,
 * stateless — a fresh server per request, as serverless needs).
 *
 * Tools never take the KUKAN token as an argument; it arrives with the
 * request (src/token.ts) and is handed to the tools through `RequestContext`.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { toolResult } from "@ryuiki/watershed-api/src/mcp";
import { NOTES, type Result } from "@ryuiki/watershed-api/src/service";
import { z } from "zod";
import { type Factory, SERVER_NAME, SERVER_VERSION } from "./factory";
import { GUIDE_URI } from "./guide";
import { ROLES, TAGGINGS } from "./rules";
import { kukanTokenFromRequest } from "./token";
import { Writer } from "./writer";

export class MissingTokenError extends Error {
  constructor() {
    super(
      "KUKAN のトークンがありません。コネクタに Authorization: Bearer <KUKAN のトークン> のヘッダーを設定するか、URL を …/mcp/<KUKAN のトークン> にしてください。",
    );
  }
}

/** Per-request state the tools may use. The token never leaves this object. */
export type RequestContext = {
  factory: Factory;
  /** Origin of this deployment (for URLs the agent fetches). */
  origin: string;
  /** The caller's KUKAN token, or MissingTokenError. */
  kukanToken(): string;
};

export type ServerFactory = (ctx: RequestContext) => McpServer;

const INSTRUCTIONS = `流域のデータを KUKAN に非公開の下書きとして登録するためのファクトリー。最初に登録の手引き（リソース ${GUIDE_URI}、または read_guide）を読むこと。手引きは満たすべき決まりごとだけを書いている。元データの取得・加工の手順は自分で決め、自分の環境で行う。流域 ID を名前や位置から引くには流域解決の MCP（watershed-api）を使う。
${NOTES.demo}
${NOTES.ids}`;

export const createMcpServer: ServerFactory = (ctx) => {
  const { factory } = ctx;
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: INSTRUCTIONS },
  );

  server.registerResource(
    "registration-guide",
    GUIDE_URI,
    {
      title: "登録の手引き",
      description: "登録する下書きが満たすべき決まりごと",
      mimeType: "text/markdown",
    },
    async (uri) => ({
      contents: [
        { uri: uri.href, mimeType: "text/markdown", text: factory.guide() },
      ],
    }),
  );

  server.registerTool(
    "read_guide",
    {
      title: "登録の手引きを読む",
      description: `登録の手引き（${GUIDE_URI} と同じ Markdown）を返す。下書きを作る前に読む。extras の項目、出典の表記、ライセンス、名前の規則、処理の記録、ファイルの上限、出典ごとの注意が書いてある。`,
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => ({ content: [{ type: "text", text: factory.guide() }] }),
  );

  server.registerTool(
    "get_watershed_geometry",
    {
      title: "切り出しに使う流域ポリゴン",
      description: `流域 ID から、切り出しに使う正本の流域ポリゴン（簡略化なし）の取得先を返す。geojson_url を GET すると GeoJSON の Feature（EPSG:4326）が返る。ポリゴンそのものは返さない（大きいので、自分の環境で取得して使う）。extras の clip_geometry には clip_geometry の値を、credit には clip_credit を入れる。\n${NOTES.ids}\n${NOTES.urban}`,
      inputSchema: { id: z.string().describe("流域 ID（v0）") },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ id }) => toolResult(factory.geometryInfo(id, ctx.origin)),
  );

  registerWriteTools(server, ctx);
  return server;
};

const NAME = z
  .string()
  .describe(
    "データセットの name（ws- で始まる。同じものを取り直すときは同じ名前）",
  );

/** Tools that write KUKAN drafts with the caller's token. */
function registerWriteTools(server: McpServer, ctx: RequestContext) {
  const write = async (f: (w: Writer) => Promise<Result>) => {
    const kukan = ctx.factory.kukan;
    if (!kukan)
      return toolResult({
        status: 503,
        body: {
          error: "no_kukan",
          message: "このサーバーには書き込み先の KUKAN が設定されていない",
        },
      });
    let token: string;
    try {
      token = ctx.kukanToken();
    } catch (e) {
      return toolResult({
        status: 401,
        body: { error: "no_token", message: (e as Error).message },
      });
    }
    return toolResult(await f(new Writer(ctx.factory, kukan, token)));
  };
  const writes = {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: true,
  };

  server.registerTool(
    "create_or_update_draft",
    {
      title: "下書きを作る・更新する",
      description:
        "KUKAN に非公開の下書きを作るか、ファクトリーが作った下書きのメタデータを更新する。組織と目印の extras（factory）はサーバーが入れる。データセットのライセンスは license_id で渡す（既定は CC-BY-4.0。KUKAN のライセンス ID）。extras は渡したキーだけを上書きする。watershed_ids などの流域タグは書けない（tag_watersheds で付ける）。公開済みのデータセットや、ファクトリーが作っていない下書きは断る。",
      inputSchema: {
        name: NAME,
        title: z.string().min(1).describe("題名"),
        notes: z
          .string()
          .min(1)
          .describe("説明。credit と同じ出典の文を含める"),
        license_id: z
          .string()
          .optional()
          .describe(
            "データセットのライセンス（KUKAN のライセンス ID。既定 CC-BY-4.0）",
          ),
        extras: z
          .record(z.string(), z.unknown())
          .describe(
            "source_url・source_license・credit・derived_from・retrieved_at、clip のときは clip_geometry",
          ),
      },
      annotations: writes,
    },
    (input) => write((w) => w.createOrUpdateDraft(input)),
  );

  server.registerTool(
    "get_upload_url",
    {
      title: "ファイルの送り先を受け取る",
      description:
        "下書きにリソースを作り（resource_id を渡せば既存のリソースに入れ直す）、ファイルを直接 PUT する署名付き URL（15 分）を返す。ファイルの中身はこのサーバーにもモデルにも通さず、自分の環境から PUT する。送ったら complete_upload を呼ぶ。処理の記録は role を processing_record にする。",
      inputSchema: {
        name: NAME,
        filename: z
          .string()
          .min(1)
          .describe("ファイル名（例 dams.geojson）。形式の判定にも使われる"),
        content_type: z
          .string()
          .min(1)
          .describe(
            "PUT で送る Content-Type（例 application/geo+json、text/markdown）",
          ),
        role: z
          .enum(ROLES)
          .describe("data（データ）か processing_record（処理の記録）"),
        title: z
          .string()
          .optional()
          .describe("リソースの名前（既定はファイル名）"),
        description: z
          .string()
          .optional()
          .describe("リソースの説明（列の説明など）"),
        resource_id: z.string().optional().describe("入れ直す既存のリソース"),
      },
      annotations: writes,
    },
    (input) => write((w) => w.getUploadUrl(input)),
  );

  server.registerTool(
    "complete_upload",
    {
      title: "アップロードを終える",
      description:
        "署名付き URL に PUT したあとに呼ぶ。KUKAN が取り込み（地図・表の準備）を始める。呼ぶまでファイルは反映されない。",
      inputSchema: { name: NAME, resource_id: z.string() },
      annotations: writes,
    },
    (input) => write((w) => w.completeUpload(input)),
  );

  server.registerTool(
    "tag_watersheds",
    {
      title: "流域タグを付ける",
      description: `データの範囲から流域タグ（watershed_ids：自分と祖先、watershed_id_version、watershed_tagging）を計算して下書きに書く。範囲は、アップロード済みの GeoJSON リソース（resource_id、サーバーが KUKAN から読む）か、小さな GeoJSON（geojson）で渡す。clip のときは切り出しに使った流域の watershed_id も渡す。\n${NOTES.ids}`,
      inputSchema: {
        name: NAME,
        tagging: z
          .enum(TAGGINGS)
          .describe(
            "clip（流域で切り出した）・point（点が流域に入る）・admin-overlap（市町村が流域にかかる）",
          ),
        resource_id: z
          .string()
          .optional()
          .describe("範囲に使う GeoJSON のリソース"),
        geojson: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("範囲を表す小さな GeoJSON（200 KB まで）"),
        watershed_id: z
          .string()
          .optional()
          .describe("clip のとき、切り出しに使った流域 ID"),
      },
      annotations: writes,
    },
    (input) => write((w) => w.tagWatersheds(input)),
  );

  server.registerTool(
    "validate_draft",
    {
      title: "決まりごとを確かめる",
      description:
        "下書きが手引きの決まりごとを満たすかを確かめ、足りない点（errors）と人が確かめる点（warnings）を返す。ok: true になるまで直す。公開は人が KUKAN の画面で行う。",
      inputSchema: { name: NAME },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (input) => write((w) => w.validateDraft(input)),
  );
}

function jsonRpcError(status: number, message: string): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32000, message },
      id: null,
    }),
    { status, headers: { "content-type": "application/json" } },
  );
}

/** One stateless Streamable HTTP exchange at `/mcp` or `/mcp/<token>`. */
export async function handleMcp(
  request: Request,
  factory: Factory,
  makeServer: ServerFactory = createMcpServer,
): Promise<Response> {
  // Stateless: no standalone SSE stream (GET) and no sessions to delete.
  if (request.method !== "POST") {
    const r = jsonRpcError(405, "Method not allowed.");
    r.headers.set("allow", "POST");
    return r;
  }
  const token = kukanTokenFromRequest(request);
  if (!token.ok) return jsonRpcError(400, token.error);
  const url = new URL(request.url);
  const server = makeServer({
    factory,
    origin: url.origin,
    kukanToken: () => {
      if (token.token === null) throw new MissingTokenError();
      return token.token;
    },
  });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    // The SDK may look at the URL; give it one without the token.
    const clean = new Request(`${url.origin}/mcp`, request);
    return await transport.handleRequest(clean);
  } finally {
    void server.close();
  }
}
