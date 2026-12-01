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
import { NOTES } from "@ryuiki/watershed-api/src/service";
import { z } from "zod";
import { type Factory, SERVER_NAME, SERVER_VERSION } from "./factory";
import { GUIDE_URI } from "./guide";
import { kukanTokenFromRequest } from "./token";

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

  return server;
};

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
