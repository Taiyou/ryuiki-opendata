import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { GUIDE_URI } from "../src/guide";
import { handle } from "../src/http";
import {
  createMcpServer,
  handleMcp,
  MissingTokenError,
  type ServerFactory,
} from "../src/mcp";
import { kukanTokenFromRequest } from "../src/token";
import { fromVercelRewrite } from "../src/vercel/rewrite";
import { fixtureFactory } from "./fixture";

const factory = fixtureFactory();
const BASE = "https://factory.test";

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

/** An MCP client whose HTTP goes straight to `route` (no network). */
async function connect(
  path: string,
  headers: Record<string, string> = {},
  route: (r: Request) => Promise<Response> = (r) => handle(r, factory),
) {
  const client = new Client({ name: "test", version: "0" });
  const transport = new StreamableHTTPClientTransport(new URL(BASE + path), {
    requestInit: { headers },
    fetch: (input, init) => route(new Request(input, init)),
  });
  await client.connect(transport);
  clients.push(client);
  return client;
}

/** A server with one probe tool that reports the token it sees. */
const probe: ServerFactory = (ctx) => {
  const server = createMcpServer(ctx);
  server.registerTool("probe_token", { inputSchema: {} }, async () => {
    try {
      return { content: [{ type: "text", text: `token:${ctx.kukanToken()}` }] };
    } catch (e) {
      return {
        content: [{ type: "text", text: String((e as Error).message) }],
        isError: true,
      };
    }
  });
  return server;
};
const probeRoute = (r: Request) =>
  handleMcp(fromVercelRewrite(r), factory, probe);

async function probeToken(path: string, headers?: Record<string, string>) {
  const c = await connect(path, headers, probeRoute);
  const r = await c.callTool({ name: "probe_token", arguments: {} });
  return (r.content as { text: string }[])[0].text;
}

describe("KUKAN token", () => {
  it("reaches the tools the same way from the header and from the URL", async () => {
    expect(await probeToken("/mcp", { authorization: "Bearer abc123" })).toBe(
      "token:abc123",
    );
    expect(await probeToken("/mcp/abc123")).toBe("token:abc123");
    // Vercel's rewrite (/mcp/<token> → /api/factory?__path=/mcp/<token>).
    expect(await probeToken("/api/factory?__path=/mcp/abc123")).toBe(
      "token:abc123",
    );
    // Both, when they agree.
    expect(
      await probeToken("/mcp/abc123", { authorization: "Bearer abc123" }),
    ).toBe("token:abc123");
  });

  it("tells the agent how to connect when no token was given", async () => {
    const text = await probeToken("/mcp");
    expect(text).toBe(new MissingTokenError().message);
  });

  it("refuses two different tokens and a malformed Authorization header", () => {
    const req = (path: string, auth: string) =>
      new Request(BASE + path, { headers: { authorization: auth } });
    expect(kukanTokenFromRequest(req("/mcp/aaa", "Bearer bbb")).ok).toBe(false);
    expect(kukanTokenFromRequest(req("/mcp", "Basic xyz")).ok).toBe(false);
    expect(kukanTokenFromRequest(new Request(`${BASE}/mcp`))).toEqual({
      ok: true,
      token: null,
    });
  });

  it("reads a plugin's empty or unexpanded token header as no token", async () => {
    for (const auth of [
      "Bearer",
      "Bearer ",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal header Claude Code may send
      "Bearer ${user_config.kukan_token}",
    ])
      expect(await probeToken("/mcp", { authorization: auth })).toBe(
        new MissingTokenError().message,
      );
  });

  it("is never a tool argument", async () => {
    const c = await connect("/mcp");
    const { tools } = await c.listTools();
    for (const t of tools) {
      const props = Object.keys(t.inputSchema.properties ?? {});
      expect(
        props.filter((p) => /token|auth|key|secret/i.test(p)),
        t.name,
      ).toEqual([]);
    }
  });
});

describe("MCP tools and the guide", () => {
  it("serves the guide as a resource and as a tool, with the rules", async () => {
    const c = await connect("/mcp");
    const { resources } = await c.listResources();
    expect(resources.map((r) => r.uri)).toContain(GUIDE_URI);
    const res = await c.readResource({ uri: GUIDE_URI });
    const text = (res.contents[0] as { text: string }).text;
    const tool = await c.callTool({ name: "read_guide", arguments: {} });
    expect((tool.content as { text: string }[])[0].text).toBe(text);
    for (const must of [
      "ws-",
      "CC BY 4.0",
      "処理の記録",
      "100 MB",
      "32 MB",
      "watershed_ids",
      "source_url",
      "clip_geometry",
      "watersheds-japan-v0-2026-12-01/watersheds.parquet",
      "J-FlwDir",
      "GBIF",
      "ODbL",
    ])
      expect(text, must).toContain(must);
    expect(c.getInstructions()).toContain(GUIDE_URI);
  });

  it("get_watershed_geometry points to the GeoJSON of this deployment", async () => {
    const c = await connect("/mcp");
    const r = await c.callTool({
      name: "get_watershed_geometry",
      arguments: { id: "830307" },
    });
    expect(r.isError).toBe(false);
    const body = r.structuredContent as Record<string, unknown>;
    expect(body.name).toBe("相模川");
    expect(body.simplified).toBe(false);
    expect(body.geojson_url).toBe(`${BASE}/geometry/830307.geojson`);
    expect(body.clip_geometry).toBe(
      "watersheds-japan-v0-2026-12-01/watersheds.parquet",
    );
    expect(String(body.clip_credit)).toMatch(/J-FlwDir/);
    expect((body.geoparquet as { url: string }).url).toMatch(
      /releases\/download\/watersheds-japan-v0-2026-12-01\/watersheds\.parquet$/,
    );
    // The URL it gives resolves on the same routes.
    const geo = await handle(new Request(String(body.geojson_url)), factory);
    expect(geo.status).toBe(200);
    const missing = await c.callTool({
      name: "get_watershed_geometry",
      arguments: { id: "999999" },
    });
    expect(missing.isError).toBe(true);
  });

  it("answers GET on /mcp with 405 (stateless)", async () => {
    const res = await handle(new Request(`${BASE}/mcp`), factory);
    expect(res.status).toBe(405);
  });
});
