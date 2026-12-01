/**
 * MCP server: four tools and two resources, each a thin wrapper over the
 * WatershedService method the REST endpoint uses, returning the same body.
 */

import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import {
  ID_VERSION,
  LEVELS,
  NOTES,
  type Result,
  SEARCH_MAX_LIMIT,
  type WatershedService,
} from "./service";
import { KINDS } from "./watershedIndex";

const COMMON = `${NOTES.demo}\n${NOTES.ids}\n${NOTES.urban}`;

const ID_SPEC = `# 流域コード（v0、デモ用）

${NOTES.demo}

- 第1階層（水系など、1 つの河口に集まる範囲）：国の河川コードの水系番号（6 桁）があればそれ。1 つの水系が複数の河口に分かれたら、面積の最も大きい流域がその番号、ほかは枝番 .1、.2…
- 水系番号のない第1階層：都道府県 2 桁＋種類 1 桁（basin=5、coast_group=6、island=7）＋連番 4 桁
- 第2階層以下：第1階層の番号＋"-"＋Pfafstetter 符号（下の階層ほど 1 桁ずつ伸びる）
- 種類（kind）：basin（流域）、coast_group（小さな流域をまとめた沿岸流域群）、island（水系のない島）。coast_group と island は分割しない

${NOTES.ids}
ID の先頭の番号と、その流域が実際に属する水系や符号は食い違うことがある。

${NOTES.urban}
${NOTES.precision}

詳しくは https://github.com/yu23ki14/ryuiki-opendata/blob/main/docs/watershed-map-plan.md の「流域コード」。`;

/** ID_SPEC with the data's credit line. */
function idSpec(service: WatershedService): string {
  const e = service.envelope;
  return `${ID_SPEC}\n\nデータ：${e.credit}（${e.license}、${e.source_version}）。ID の版：${e.id_version}（${e.id_status}）。`;
}

export function toolResult(r: Result) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(r.body) }],
    structuredContent: r.body,
    isError: r.status >= 400,
  };
}

export function createMcpServer(service: WatershedService): McpServer {
  // Same as REST: an upstream failure still answers with the credit fields.
  const run = async (f: () => Result | Promise<Result>) => {
    try {
      return toolResult(await f());
    } catch (e) {
      return toolResult(service.upstreamError(e));
    }
  };
  const server = new McpServer(
    { name: "watershed-reference", version: ID_VERSION },
    {
      instructions: `日本の流域（水系とその入れ子の小流域）の ID を、位置・名前・ID から引く読み取り専用のサービス。データセットを探すのはカタログ（KUKAN）の役目で、ここは流域 ID の解決だけを担う。\n${COMMON}`,
    },
  );

  server.registerTool(
    "find_watershed_by_location",
    {
      title: "位置から流域を引く",
      description: `緯度経度の点を含む流域を、第1階層から最も深い階層まで返す。catalog_tags はデータセットの流域タグにそのまま使える。海や流域の外では watersheds が空で、nearest に最も近い流域と距離が入る。境界近く（30 m 以内）は near_boundary: true。\n${COMMON}`,
      inputSchema: {
        lat: z.number().describe("緯度（WGS84）"),
        lon: z.number().describe("経度（WGS84）"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ lat, lon }) => run(() => service.locate(lat, lon)),
  );

  server.registerTool(
    "get_watershed",
    {
      title: "ID から流域を引く",
      description: `流域 ID の属性・祖先・子・catalog_tags を返す。存在しない ID は not_found、欠番は retired。include_geometry で GeoJSON のポリゴンも付ける（大きい）。\n${COMMON}`,
      inputSchema: {
        id: z.string().describe("流域 ID（v0）"),
        include_geometry: z
          .boolean()
          .optional()
          .describe("ポリゴン（GeoJSON）を付けるか。既定 false"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ id, include_geometry }) =>
      run(async () => {
        const r = service.get(id);
        if (!include_geometry || r.status !== 200) return r;
        const g = await service.geometry(id);
        if (g.status !== 200) return g;
        return {
          status: 200,
          body: { ...r.body, bbox: g.body.bbox, geometry: g.body.geometry },
        };
      }),
  );

  server.registerTool(
    "search_watersheds",
    {
      title: "名前で流域を探す",
      description: `流域名（川の名前）で探す。同じ名前の川は全国にたくさんあるので、ancestors（第1階層の水系など）と outlet（河口の位置）と面積で見分ける。\n${COMMON}`,
      inputSchema: {
        name: z.string().describe("流域名（例：境川）"),
        level: z
          .number()
          .int()
          .min(LEVELS[0])
          .max(LEVELS[LEVELS.length - 1])
          .optional()
          .describe("階層（1＝水系）"),
        kind: z.enum(KINDS).optional(),
        limit: z
          .number()
          .int()
          .min(1)
          .max(SEARCH_MAX_LIMIT)
          .optional()
          .describe("最大件数。既定 20"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ name, level, kind, limit }) =>
      run(() => service.search({ q: name, level, kind, limit })),
  );

  server.registerTool(
    "watersheds_for_geometry",
    {
      title: "形と重なる流域",
      description: `GeoJSON（点・線・面。Geometry・Feature・FeatureCollection）と重なる、指定した階層の流域を返す。データセットに流域タグを付けるためのもの。範囲が広すぎるとエラー（too_large）。たくさんのデータには配布中の GeoParquet を直接使う。\n${COMMON}`,
      inputSchema: {
        geojson: z
          .record(z.string(), z.unknown())
          .describe("GeoJSON オブジェクト"),
        level: z
          .number()
          .int()
          .min(LEVELS[0])
          .max(LEVELS[LEVELS.length - 1])
          .describe("階層（1＝水系）"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ geojson, level }) => run(() => service.intersect(geojson, level)),
  );

  server.registerResource(
    "watershed",
    new ResourceTemplate("watershed://{id}", { list: undefined }),
    {
      title: "流域",
      description: "流域 ID の属性・祖先・子（get_watershed と同じ）",
      mimeType: "application/json",
    },
    async (uri, { id }) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(service.get(String(id)).body),
        },
      ],
    }),
  );

  server.registerResource(
    "id-spec",
    "info://watershed-id-spec",
    { title: "流域コードの仕様（v0）", mimeType: "text/markdown" },
    async (uri) => ({
      contents: [
        { uri: uri.href, mimeType: "text/markdown", text: idSpec(service) },
      ],
    }),
  );

  return server;
}

/** One stateless Streamable HTTP exchange (a fresh server + transport per request, as serverless needs). */
export async function handleMcp(
  request: Request,
  service: WatershedService,
): Promise<Response> {
  // Stateless: no standalone SSE stream (GET) and no sessions to delete.
  if (request.method !== "POST")
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed." },
        id: null,
      }),
      {
        status: 405,
        headers: { "content-type": "application/json", allow: "POST" },
      },
    );
  const server = createMcpServer(service);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    // JSON responses are complete when handleRequest resolves.
    void server.close();
  }
}
