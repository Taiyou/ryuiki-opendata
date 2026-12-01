import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleMcp } from "../src/mcp";
import { handleRest } from "../src/rest";
import { fromVercelRewrite } from "../src/vercel/rewrite";
import { fixtureService, rect } from "./fixture";

const service = fixtureService();
const ENVELOPE = {
  id_version: "v0",
  id_status: "provisional",
  license: "CC BY 4.0",
};

async function rest(path: string, init?: RequestInit) {
  const res = await handleRest(
    new Request(`https://api.test${path}`, init),
    service,
  );
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
    res,
  };
}

const LINE = {
  type: "LineString",
  coordinates: [
    [139.2, 35.6],
    [139.48, 35.35],
  ],
};

describe("REST /v0", () => {
  it("routes every endpoint, and every response carries the envelope", async () => {
    const cases: [string, number, RequestInit?][] = [
      ["/v0/meta", 200],
      ["/v0", 200],
      ["/v0/watersheds/830307", 200],
      ["/v0/watersheds/999999", 404],
      ["/v0/watersheds/0000001", 410],
      ["/v0/watersheds/830307-5/geometry?simplify=10", 200],
      ["/v0/watersheds?q=%E5%A2%83%E5%B7%9D&level=1", 200],
      ["/v0/watersheds?q=x&level=abc", 400],
      ["/v0/locate?lat=35.61&lon=139.19", 200],
      ["/v0/locate?lat=&lon=139.19", 400],
      [
        "/v0/intersect?level=1",
        200,
        { method: "POST", body: JSON.stringify(LINE) },
      ],
      ["/v0/intersect?level=1", 400, { method: "POST", body: "not json" }],
      ["/v0/intersect", 400, { method: "POST", body: JSON.stringify(LINE) }],
      ["/v0/intersect?level=1", 405],
      ["/v0/nope", 404],
    ];
    for (const [path, status, init] of cases) {
      const r = await rest(path, init);
      expect(r.status, path).toBe(status);
      expect(r.body, path).toMatchObject(ENVELOPE);
      expect(r.body.credit, path).toContain("J-FlwDir");
      expect(r.body.source_version, path).toBe("J-FlwDir v1.4");
      expect(r.res.headers.get("access-control-allow-origin")).toBe("*");
    }
  });

  it("restores the public URL from the Vercel rewrite", async () => {
    const req = fromVercelRewrite(
      new Request("https://api.test/api/v0?__path=watersheds/830307-25&x=1"),
    );
    expect(req.url).toBe("https://api.test/v0/watersheds/830307-25?x=1");
    const r = await handleRest(
      fromVercelRewrite(
        new Request(
          "https://api.test/api/v0?__path=locate&lat=35.61&lon=139.19",
        ),
      ),
      service,
    );
    expect(
      ((await r.json()) as { watersheds: { id: string }[] }).watersheds[0].id,
    ).toBe("830307");
    const meta = fromVercelRewrite(
      new Request("https://api.test/api/v0?__path="),
    );
    expect(new URL(meta.url).pathname).toBe("/v0/");
  });

  it("400 on a malformed percent-encoded id", async () => {
    expect((await rest("/v0/watersheds/%E0%A4%A")).status).toBe(400);
  });

  it("meta says the IDs are a demo and carries the release", async () => {
    const { body } = await rest("/v0/meta");
    const notes = body.notes as Record<string, string>;
    expect(notes.demo).toContain("v1 の ID の公開で /v0 ごと廃止");
    expect(notes.urban).toContain("下水道");
    expect(body.release).toMatchObject({ tag: "fixture" });
    expect((body.counts as { total: number }).total).toBe(
      service.index.rows.length,
    );
  });

  it("serves OpenAPI 3.1 with every path", async () => {
    const { status, body } = await rest("/v0/openapi.json");
    expect(status).toBe(200);
    expect(body.openapi).toBe("3.1.0");
    expect(Object.keys(body.paths as object).sort()).toEqual(
      [
        "/intersect",
        "/locate",
        "/meta",
        "/watersheds",
        "/watersheds/{id}",
        "/watersheds/{id}/geometry",
      ].sort(),
    );
  });
});

describe("MCP /mcp", () => {
  let client: Client;
  beforeAll(async () => {
    client = new Client({ name: "test", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("https://api.test/mcp"), {
        fetch: (url, init) => handleMcp(new Request(url, init), service),
      }),
    );
  });
  afterAll(() => client.close());

  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as {
      content: { type: string; text: string }[];
      isError?: boolean;
    };
    return {
      body: JSON.parse(r.content[0].text) as Record<string, unknown>,
      isError: !!r.isError,
    };
  };

  it("lists the four tools, each saying the IDs are a demo and must not be parsed", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "find_watershed_by_location",
        "get_watershed",
        "search_watersheds",
        "watersheds_for_geometry",
      ].sort(),
    );
    for (const t of tools) {
      expect(t.description).toContain("デモ用");
      expect(t.description).toContain("ID の文字列から");
      expect(t.description).toContain("下水道");
    }
  });

  it("returns the same bodies as REST", async () => {
    const pairs: [Promise<{ body: unknown }>, Promise<{ body: unknown }>][] = [
      [
        call("find_watershed_by_location", { lat: 35.61, lon: 139.19 }),
        rest("/v0/locate?lat=35.61&lon=139.19"),
      ],
      [
        call("find_watershed_by_location", { lat: 35.25, lon: 139.4 }),
        rest("/v0/locate?lat=35.25&lon=139.4"),
      ],
      [call("get_watershed", { id: "830307" }), rest("/v0/watersheds/830307")],
      [call("get_watershed", { id: "999999" }), rest("/v0/watersheds/999999")],
      [
        call("get_watershed", { id: "0000001" }),
        rest("/v0/watersheds/0000001"),
      ],
      [
        call("search_watersheds", { name: "境川" }),
        rest("/v0/watersheds?q=%E5%A2%83%E5%B7%9D"),
      ],
      [
        call("search_watersheds", { name: "境川", level: 2, limit: 3 }),
        rest("/v0/watersheds?q=%E5%A2%83%E5%B7%9D&level=2&limit=3"),
      ],
      [
        call("watersheds_for_geometry", { geojson: LINE, level: 1 }),
        rest("/v0/intersect?level=1", {
          method: "POST",
          body: JSON.stringify(LINE),
        }),
      ],
    ];
    for (const [mcp, r] of pairs)
      expect((await mcp).body).toEqual((await r).body);
  });

  it("marks errors and adds geometry on request", async () => {
    expect((await call("get_watershed", { id: "999999" })).isError).toBe(true);
    const { body } = await call("get_watershed", {
      id: "830307-5",
      include_geometry: true,
    });
    expect((body.geometry as { type: string }).type).toBe("MultiPolygon");
    expect(body.catalog_tags).toEqual(["830307", "830307-5"]);
    const poly = { type: "Polygon", coordinates: [rect(130, 31, 142, 43)] };
    const big = await call("watersheds_for_geometry", {
      geojson: poly,
      level: 1,
    });
    expect(big.isError).toBe(true);
    expect(big.body.error).toBe("too_large");
  });

  it("include_geometry returns the REST geometry", async () => {
    const { body } = await call("get_watershed", {
      id: "830307-5",
      include_geometry: true,
    });
    const r = await rest("/v0/watersheds/830307-5/geometry");
    expect(body.geometry).toEqual(r.body.geometry);
    expect(body.bbox).toEqual(r.body.bbox);
  });

  it("answers GET with 405 (stateless: no SSE stream)", async () => {
    const res = await handleMcp(new Request("https://api.test/mcp"), service);
    expect(res.status).toBe(405);
  });

  it("answers an upstream failure with the credit fields", async () => {
    const broken = fixtureService();
    broken.tiles.features = () =>
      Promise.reject(new Error("range read failed"));
    const r = await handleRest(
      new Request("https://api.test/v0/locate?lat=35.61&lon=139.19"),
      broken,
    );
    expect(r.status).toBe(502);
    expect(await r.json()).toMatchObject({
      error: "upstream_error",
      ...ENVELOPE,
    });
  });

  it("serves the watershed resource and the ID spec", async () => {
    const w = await client.readResource({ uri: "watershed://830307-25" });
    expect(JSON.parse((w.contents[0] as { text: string }).text)).toEqual(
      service.get("830307-25").body,
    );
    const spec = await client.readResource({ uri: "info://watershed-id-spec" });
    expect((spec.contents[0] as { text: string }).text).toContain(
      "Pfafstetter",
    );
  });
});
