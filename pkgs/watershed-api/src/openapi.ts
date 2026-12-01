/** OpenAPI 3.1 description of `/v0` — the specification of record for the REST API and the MCP tools. */

import {
  ID_VERSION,
  INTERSECT_MAX_TILES,
  MIN_QUERY_ZOOM,
  NEAR_BOUNDARY_M,
  NOTES,
  SEARCH_DEFAULT_LIMIT,
  SEARCH_MAX_LIMIT,
} from "./service";
import { KINDS } from "./watershedIndex";

const envelope = {
  id_version: { type: "string", const: ID_VERSION },
  id_status: { type: "string", examples: ["provisional"] },
  source_version: { type: "string", examples: ["J-FlwDir v1.4"] },
  credit: { type: "string" },
  license: { type: "string", examples: ["CC BY 4.0"] },
};
const envelopeRequired = Object.keys(envelope);

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const jsonResponse = (description: string, schema: object) => ({
  description,
  content: { "application/json": { schema } },
});
const errors = {
  "400": jsonResponse("引数の誤り", ref("Error")),
};

export function openapi(envelope_: Record<string, string>) {
  return {
    openapi: "3.1.0",
    // The same credit fields every response carries.
    ...Object.fromEntries(
      Object.entries(envelope_).map(([k, v]) => [
        `x-${k.replaceAll("_", "-")}`,
        v,
      ]),
    ),
    info: {
      title: "流域の参照 API（v0）",
      version: ID_VERSION,
      description: [
        "流域 ID・流域名・位置から流域を引く読み取り専用の API。認証なし。",
        NOTES.demo,
        NOTES.ids,
        NOTES.urban,
        NOTES.precision,
        "すべての応答（エラーを含む）に id_version・id_status・source_version・credit・license が入る。データは CC BY 4.0。",
        "同じ機能を MCP（Streamable HTTP）で /mcp に出している。",
      ].join("\n\n"),
      license: {
        name: "MPL-2.0 (code); data CC BY 4.0",
        identifier: "MPL-2.0",
      },
    },
    servers: [{ url: `/${ID_VERSION}` }],
    paths: {
      "/meta": {
        get: {
          operationId: "getMeta",
          summary: "ID の版、データの版、クレジット、件数、注記",
          responses: { "200": jsonResponse("メタデータ", ref("Meta")) },
        },
      },
      "/watersheds/{id}": {
        get: {
          operationId: "getWatershed",
          summary: "1 流域の属性・祖先・子",
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": jsonResponse("流域", ref("Watershed")),
            "404": jsonResponse("存在しない ID", ref("Error")),
            "410": jsonResponse(
              "欠番の ID（retired_at、分かれば successor_id）",
              ref("Error"),
            ),
          },
        },
      },
      "/watersheds/{id}/geometry": {
        get: {
          operationId: "getWatershedGeometry",
          summary:
            "流域のポリゴン（GeoJSON Feature）。配布中の PMTiles のタイルをつないだもの",
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
            {
              name: "simplify",
              in: "query",
              description: "単純化の許容幅（メートル）",
              schema: { type: "number", minimum: 0 },
            },
          ],
          responses: {
            "200": jsonResponse("GeoJSON Feature（MultiPolygon）", {
              type: "object",
            }),
            "404": jsonResponse("存在しない ID", ref("Error")),
            "410": jsonResponse("欠番の ID", ref("Error")),
            ...errors,
          },
        },
      },
      "/watersheds": {
        get: {
          operationId: "searchWatersheds",
          summary:
            "名前で探す（完全一致 → 前方一致 → 部分一致、同じ順位は階層の浅い順・面積の大きい順）",
          parameters: [
            {
              name: "q",
              in: "query",
              required: true,
              schema: { type: "string" },
            },
            {
              name: "level",
              in: "query",
              schema: { type: "integer", minimum: 1, maximum: 4 },
            },
            { name: "kind", in: "query", schema: ref("Kind") },
            {
              name: "limit",
              in: "query",
              schema: {
                type: "integer",
                minimum: 1,
                maximum: SEARCH_MAX_LIMIT,
                default: SEARCH_DEFAULT_LIMIT,
              },
            },
          ],
          responses: {
            "200": jsonResponse("候補", ref("SearchResult")),
            ...errors,
          },
        },
      },
      "/locate": {
        get: {
          operationId: "locate",
          summary: "点を含む流域（第1階層から最も深い階層まで）",
          description: `海や流域の外の点では watersheds が空になり、nearest に最も近い第1階層の流域と距離が入る。境界から ${NEAR_BOUNDARY_M} m 以内なら near_boundary: true。`,
          parameters: [
            {
              name: "lat",
              in: "query",
              required: true,
              schema: { type: "number" },
            },
            {
              name: "lon",
              in: "query",
              required: true,
              schema: { type: "number" },
            },
          ],
          responses: {
            "200": jsonResponse("位置の判定", ref("LocateResult")),
            ...errors,
          },
        },
      },
      "/intersect": {
        post: {
          operationId: "intersect",
          summary: "GeoJSON（点・線・面）と重なる流域",
          description: `範囲の外接矩形が z${MIN_QUERY_ZOOM} で ${INTERSECT_MAX_TILES} タイルを超えると 413。`,
          parameters: [
            {
              name: "level",
              in: "query",
              required: true,
              schema: { type: "integer", minimum: 1, maximum: 4 },
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  description: "GeoJSON Geometry・Feature・FeatureCollection",
                },
              },
            },
          },
          responses: {
            "200": jsonResponse("重なる流域", ref("IntersectResult")),
            "413": jsonResponse("範囲が広すぎる", ref("Error")),
            ...errors,
          },
        },
      },
    },
    components: {
      schemas: {
        Kind: { type: "string", enum: [...KINDS] },
        Ref: {
          type: "object",
          properties: {
            id: { type: "string" },
            name: { type: ["string", "null"] },
            level: { type: "integer" },
          },
          required: ["id", "name", "level"],
        },
        Summary: {
          type: "object",
          properties: {
            id: { type: "string" },
            name: { type: ["string", "null"] },
            level: { type: "integer" },
            kind: ref("Kind"),
            pfafstetter: { type: ["string", "null"] },
            parent_id: { type: ["string", "null"] },
            area_km2: { type: "number" },
          },
          required: [
            "id",
            "name",
            "level",
            "kind",
            "pfafstetter",
            "parent_id",
            "area_km2",
          ],
        },
        Point: {
          type: "object",
          properties: { lon: { type: "number" }, lat: { type: "number" } },
          required: ["lon", "lat"],
        },
        Watershed: {
          allOf: [
            ref("Summary"),
            {
              type: "object",
              properties: {
                ancestors: {
                  type: "array",
                  items: ref("Ref"),
                  description: "第1階層から親まで",
                },
                children: { type: "array", items: ref("Summary") },
                catalog_tags: {
                  type: "array",
                  items: { type: "string" },
                  description:
                    "KUKAN の extras に入れる配列（祖先と自分の ID）",
                },
                outlet: ref("Point"),
                generated_at: { type: "string" },
                ...envelope,
              },
              required: [
                "ancestors",
                "children",
                "catalog_tags",
                "outlet",
                ...envelopeRequired,
              ],
            },
          ],
        },
        SearchResult: {
          type: "object",
          properties: {
            query: { type: "object" },
            total: { type: "integer" },
            results: {
              type: "array",
              items: {
                allOf: [
                  ref("Summary"),
                  {
                    type: "object",
                    properties: {
                      match: {
                        type: "string",
                        enum: ["exact", "prefix", "partial"],
                      },
                      ancestors: { type: "array", items: ref("Ref") },
                      outlet: ref("Point"),
                    },
                  },
                ],
              },
            },
            ...envelope,
          },
          required: ["query", "total", "results", ...envelopeRequired],
        },
        LocateResult: {
          type: "object",
          properties: {
            query: {
              type: "object",
              properties: { lat: { type: "number" }, lon: { type: "number" } },
            },
            watersheds: {
              type: "array",
              items: ref("Summary"),
              description: "第1階層から順に",
            },
            catalog_tags: { type: "array", items: { type: "string" } },
            near_boundary: { type: "boolean" },
            boundary_distance_m: { type: ["number", "null"] },
            nearest: {
              oneOf: [
                { type: "null" },
                {
                  type: "object",
                  properties: {
                    watershed: ref("Summary"),
                    distance_m: { type: "number" },
                  },
                },
              ],
            },
            ...envelope,
          },
          required: [
            "query",
            "watersheds",
            "catalog_tags",
            "near_boundary",
            "nearest",
            ...envelopeRequired,
          ],
        },
        IntersectResult: {
          type: "object",
          properties: {
            level: { type: "integer" },
            bbox: { type: "array", items: { type: "number" } },
            zoom: { type: "integer" },
            tolerance_m: { type: "number" },
            watersheds: { type: "array", items: ref("Summary") },
            catalog_tags: { type: "array", items: { type: "string" } },
            ...envelope,
          },
          required: [
            "level",
            "watersheds",
            "catalog_tags",
            ...envelopeRequired,
          ],
        },
        Meta: {
          type: "object",
          properties: {
            source_url: { type: "string" },
            release: { type: "object" },
            counts: { type: "object" },
            notes: { type: "object" },
            ...envelope,
          },
          required: ["release", "counts", "notes", ...envelopeRequired],
        },
        Error: {
          type: "object",
          properties: {
            error: { type: "string" },
            message: { type: "string" },
            id: { type: "string" },
            retired_at: { type: "string" },
            successor_id: { type: "string" },
            ...envelope,
          },
          required: ["error", ...envelopeRequired],
        },
      },
    },
  };
}
