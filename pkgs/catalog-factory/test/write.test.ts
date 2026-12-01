import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { releaseInfo } from "@ryuiki/watershed-api/src/load";
import { fixtureService } from "@ryuiki/watershed-api/test/fixture";
import { asyncBufferFromFile } from "hyparquet";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Factory } from "../src/factory";
import { GeometryReader } from "../src/geometry";
import { handle } from "../src/http";
import { LICENSE_ID, licenseVerdict } from "../src/rules";
import { BASE, FakeKukan, ORG } from "./fakeKukan";
import { FIXTURE_PARQUET } from "./fixture";

const ALICE = "kukan_alice";
const BOB = "kukan_bob";

let kukan: FakeKukan;
let factory: Factory;
const clients: Client[] = [];

beforeEach(() => {
  kukan = new FakeKukan({
    [ALICE]: { id: "user-alice", editorOf: [ORG.id] },
    [BOB]: { id: "user-bob", editorOf: [] },
  });
  factory = new Factory(
    fixtureService(),
    new GeometryReader(() => asyncBufferFromFile(FIXTURE_PARQUET)),
    releaseInfo("watersheds.parquet"),
    { baseUrl: BASE, org: ORG.name, fetch: kukan.fetch },
  );
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

async function connect(token: string | null) {
  const client = new Client({ name: "test", version: "0" });
  const headers: Record<string, string> = token
    ? { authorization: `Bearer ${token}` }
    : {};
  const transport = new StreamableHTTPClientTransport(
    new URL("https://factory.test/mcp"),
    {
      requestInit: { headers },
      fetch: (input, init) => handle(new Request(input, init), factory),
    },
  );
  await client.connect(transport);
  clients.push(client);
  return async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    return {
      isError: r.isError,
      body: r.structuredContent as Record<string, unknown>,
    };
  };
}

/** 相模ダム (相模湖) — inside 830307 ⊃ 830307-5 ⊃ 830307-52 in the PMTiles fixture. */
const DAMS = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      properties: { name: "相模ダム" },
      geometry: { type: "Point", coordinates: [139.19, 35.61] },
    },
  ],
};

const CREDIT =
  "「〇〇データ」（〇〇省）をもとに流域オープンデータが加工して作成。流域ポリゴン：J-FlwDir を加工して作成";

function draftInput(name: string, sourceLicense = "CC BY 4.0") {
  return {
    name,
    title: "相模川のダム",
    notes: `相模川の流域にあるダム。\n\n出典：${CREDIT}`,
    extras: {
      source_url: "https://example.jp/dams",
      source_license: sourceLicense,
      credit: CREDIT,
      derived_from: "〇〇データ 2024",
      retrieved_at: "2026-12-01T09:00:00+09:00",
    },
  };
}

async function upload(
  call: Awaited<ReturnType<typeof connect>>,
  name: string,
  role: string,
  filename: string,
  content: string,
) {
  const u = await call("get_upload_url", {
    name,
    filename,
    content_type: filename.endsWith(".md")
      ? "text/markdown"
      : "application/geo+json",
    role,
  });
  expect(u.isError, JSON.stringify(u.body)).toBe(false);
  const id = String(u.body.resource_id);
  expect(String(u.body.upload_url)).toMatch(/^https:\/\/s3\.test\//);
  kukan.put(id, content); // the agent's own PUT, outside the MCP server
  const c = await call("complete_upload", { name, resource_id: id });
  expect(c.isError, JSON.stringify(c.body)).toBe(false);
  return id;
}

describe("registering a draft", () => {
  it("creates the draft as the caller, uploads, tags with ancestors and validates", async () => {
    const call = await connect(ALICE);
    const created = await call(
      "create_or_update_draft",
      draftInput("ws-sagami-dams"),
    );
    expect(created.isError, JSON.stringify(created.body)).toBe(false);
    expect(created.body.created).toBe(true);

    const pkg = kukan.packages.find((p) => p.name === "ws-sagami-dams");
    expect(pkg?.state).toBe("draft");
    expect(pkg?.creatorUserId).toBe("user-alice");
    expect(pkg?.licenseId).toBe(LICENSE_ID);
    expect(pkg?.ownerOrg).toBe(ORG.id);
    expect(pkg?.extras?.factory).toMatch(/^ryuiki-catalog-factory@/);

    const data = await upload(
      call,
      "ws-sagami-dams",
      "data",
      "dams.geojson",
      JSON.stringify(DAMS),
    );
    await upload(
      call,
      "ws-sagami-dams",
      "processing_record",
      "process.md",
      "# 処理の記録\n",
    );

    const before = await call("validate_draft", { name: "ws-sagami-dams" });
    expect(before.body.ok).toBe(false);
    expect(JSON.stringify(before.body.errors)).toContain("tag_watersheds");

    const tagged = await call("tag_watersheds", {
      name: "ws-sagami-dams",
      tagging: "point",
      resource_id: data,
    });
    expect(tagged.isError, JSON.stringify(tagged.body)).toBe(false);
    expect(tagged.body.watershed_ids).toEqual([
      "830307",
      "830307-5",
      "830307-52",
    ]);
    expect(pkg?.extras?.watershed_ids).toEqual([
      "830307",
      "830307-5",
      "830307-52",
    ]);
    expect(pkg?.extras?.watershed_id_version).toBe("v0");
    expect(pkg?.extras?.watershed_tagging).toBe("point");
    // Tagging kept the agent's extras.
    expect(pkg?.extras?.source_url).toBe("https://example.jp/dams");

    const v = await call("validate_draft", { name: "ws-sagami-dams" });
    expect(v.body.errors).toEqual([]);
    expect(v.body.ok).toBe(true);

    // Updating metadata keeps the server-written tags.
    const again = await call(
      "create_or_update_draft",
      draftInput("ws-sagami-dams"),
    );
    expect(again.body.created).toBe(false);
    expect(pkg?.extras?.watershed_ids).toEqual([
      "830307",
      "830307-5",
      "830307-52",
    ]);

    expect(
      kukan.calls.filter(
        (c) => /publish|purge|restore/.test(c.path) || c.method === "DELETE",
      ),
    ).toEqual([]);
  });

  it("clip: tags the clip watershed and its ancestors, and refuses data outside it", async () => {
    const call = await connect(ALICE);
    await call("create_or_update_draft", draftInput("ws-clip"));
    const ok = await call("tag_watersheds", {
      name: "ws-clip",
      tagging: "clip",
      geojson: DAMS,
      watershed_id: "830307-5",
    });
    expect(ok.body.watershed_ids).toEqual(["830307", "830307-5"]);
    const outside = await call("tag_watersheds", {
      name: "ws-clip",
      tagging: "clip",
      geojson: DAMS,
      watershed_id: "140013",
    });
    expect(outside.isError).toBe(true);
    expect(outside.body.error).toBe("outside_watershed");
    const noId = await call("tag_watersheds", {
      name: "ws-clip",
      tagging: "clip",
      geojson: DAMS,
    });
    expect(noId.isError).toBe(true);
    // Right system, wrong sub-basin: the dam is in 830307-5, not 830307-4.
    const wrongSub = await call("tag_watersheds", {
      name: "ws-clip",
      tagging: "clip",
      geojson: DAMS,
      watershed_id: "830307-4",
    });
    expect(wrongSub.body.error).toBe("outside_watershed");
    // Only clip names its watershed; point/admin-overlap are computed.
    const pointWithId = await call("tag_watersheds", {
      name: "ws-clip",
      tagging: "point",
      geojson: DAMS,
      watershed_id: "830307-4",
    });
    expect(pointWithId.body.error).toBe("bad_request");
  });

  it("clip: validate_draft wants the watershed polygon's full credit", async () => {
    const call = await connect(ALICE);
    await call("create_or_update_draft", draftInput("ws-clip-credit"));
    await upload(
      call,
      "ws-clip-credit",
      "data",
      "d.geojson",
      JSON.stringify(DAMS),
    );
    await upload(
      call,
      "ws-clip-credit",
      "processing_record",
      "p.md",
      "# 記録\n",
    );
    await call("tag_watersheds", {
      name: "ws-clip-credit",
      tagging: "clip",
      geojson: DAMS,
      watershed_id: "830307",
    });
    const pkg = kukan.packages.find((p) => p.name === "ws-clip-credit");
    if (pkg?.extras) pkg.extras.clip_geometry = factory.clipVersion;
    const v = await call("validate_draft", { name: "ws-clip-credit" });
    expect(JSON.stringify(v.body.errors)).toContain("extras.credit");
    const fixed = draftInput("ws-clip-credit");
    const credit = `${fixed.extras.credit}。${factory.watersheds.envelope.credit}`;
    await call("create_or_update_draft", {
      ...fixed,
      notes: `${fixed.notes}\n${credit}`,
      extras: { ...fixed.extras, credit, clip_geometry: factory.clipVersion },
    });
    const ok = await call("validate_draft", { name: "ws-clip-credit" });
    expect(ok.body.errors).toEqual([]);
  });

  it("validate_draft refuses a non-commercial source (国土数値情報 W01 「非商用」)", async () => {
    const call = await connect(ALICE);
    await call(
      "create_or_update_draft",
      draftInput("ws-w01", "国土数値情報 非商用（旧国土情報利用約款）"),
    );
    const v = await call("validate_draft", { name: "ws-w01" });
    expect(v.body.ok).toBe(false);
    expect(JSON.stringify(v.body.errors)).toContain("CC BY 4.0 で出せない");
  });

  it("warns when a published dataset has the same source_url", async () => {
    kukan.addPackage({
      name: "sagami-dams-old",
      state: "active",
      extras: { source_url: "https://example.jp/dams" },
    });
    const call = await connect(ALICE);
    await call("create_or_update_draft", draftInput("ws-dup"));
    const v = await call("validate_draft", { name: "ws-dup" });
    expect(JSON.stringify(v.body.warnings)).toContain("sagami-dams-old");
  });
});

describe("refusals", () => {
  it("never writes to a published dataset", async () => {
    kukan.addPackage({
      name: "ws-published",
      state: "active",
      ownerOrg: ORG.id,
    });
    const call = await connect(ALICE);
    const r = await call("create_or_update_draft", draftInput("ws-published"));
    expect(r.isError).toBe(true);
    expect(r.body.error).toBe("published");
    for (const [tool, args] of [
      ["validate_draft", {}],
      [
        "get_upload_url",
        {
          filename: "a.geojson",
          content_type: "application/geo+json",
          role: "data",
        },
      ],
      ["complete_upload", { resource_id: "res-x" }],
      ["tag_watersheds", { tagging: "point", geojson: DAMS }],
    ] as const) {
      const x = await call(tool, { name: "ws-published", ...args });
      expect(x.body.error, tool).toBe("published");
    }
    expect(kukan.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("does not overwrite a draft that a human publishes during tag_watersheds", async () => {
    const call = await connect(ALICE);
    await call("create_or_update_draft", draftInput("ws-race"));
    const data = await upload(
      call,
      "ws-race",
      "data",
      "d.geojson",
      JSON.stringify(DAMS),
    );
    const pkg = kukan.packages.find((p) => p.name === "ws-race");
    // Published in the KUKAN UI while the server reads the resource.
    kukan.beforeRequest = (method, path) => {
      if (pkg && method === "GET" && path.endsWith("/json"))
        pkg.state = "active";
    };
    const r = await call("tag_watersheds", {
      name: "ws-race",
      tagging: "point",
      resource_id: data,
    });
    expect(r.body.error).toBe("published");
    expect(kukan.puts.filter((p) => p.state === "active")).toEqual([]);
    expect(pkg?.title).toBe("相模川のダム");
  });

  it("refuses resources of another draft and a role change on re-upload", async () => {
    const call = await connect(ALICE);
    await call("create_or_update_draft", draftInput("ws-a"));
    await call("create_or_update_draft", draftInput("ws-b"));
    const other = await upload(
      call,
      "ws-b",
      "data",
      "d.geojson",
      JSON.stringify(DAMS),
    );
    for (const [tool, args] of [
      ["complete_upload", {}],
      ["tag_watersheds", { tagging: "point" }],
      [
        "get_upload_url",
        {
          filename: "d.geojson",
          content_type: "application/geo+json",
          role: "data",
        },
      ],
    ] as const) {
      const x = await call(tool, { name: "ws-a", resource_id: other, ...args });
      expect(x.body.error, tool).toBe("not_in_draft");
    }
    const asRecord = await call("get_upload_url", {
      name: "ws-b",
      resource_id: other,
      filename: "p.md",
      content_type: "text/markdown",
      role: "processing_record",
    });
    expect(asRecord.body.error).toBe("role_mismatch");
  });

  it("never writes to a draft the factory did not make", async () => {
    kukan.addPackage({
      name: "ws-handmade",
      state: "draft",
      ownerOrg: ORG.id,
      creatorUserId: "user-alice",
      extras: { note: "made in the KUKAN UI" },
    });
    const call = await connect(ALICE);
    const r = await call("create_or_update_draft", draftInput("ws-handmade"));
    expect(r.body.error).toBe("not_factory_draft");
    const t = await call("tag_watersheds", {
      name: "ws-handmade",
      tagging: "point",
      geojson: DAMS,
    });
    expect(t.body.error).toBe("not_factory_draft");
    expect(kukan.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("refuses names outside ws- and server-owned extras", async () => {
    const call = await connect(ALICE);
    const bad = await call("create_or_update_draft", draftInput("sagami-dams"));
    expect(bad.body.error).toBe("bad_name");
    const input = draftInput("ws-x");
    const sneaky = await call("create_or_update_draft", {
      ...input,
      extras: { ...input.extras, watershed_ids: ["830307"] },
    });
    expect(sneaky.body.error).toBe("server_extras");
    expect(kukan.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("passes KUKAN's own refusals through (caller not an editor of the org)", async () => {
    const call = await connect(BOB);
    const r = await call("create_or_update_draft", draftInput("ws-bob"));
    expect(r.isError).toBe(true);
    expect(r.body.kukan_status).toBe(403);
  });

  it("asks for a token instead of writing anonymously", async () => {
    const call = await connect(null);
    const r = await call("create_or_update_draft", draftInput("ws-anon"));
    expect(r.body.error).toBe("no_token");
    expect(kukan.calls).toEqual([]);
  });
});

describe("licenseVerdict", () => {
  it("sorts source licences", () => {
    expect(licenseVerdict("CC BY 4.0")).toBe("compatible");
    expect(licenseVerdict("CC0 1.0")).toBe("compatible");
    expect(licenseVerdict("公共データ利用規約（第1.0版）")).toBe("compatible");
    expect(licenseVerdict("CC BY-NC 4.0")).toBe("incompatible");
    expect(licenseVerdict("CC BY-SA 4.0")).toBe("incompatible");
    expect(licenseVerdict("ODbL 1.0")).toBe("incompatible");
    expect(licenseVerdict("非商用")).toBe("incompatible");
    expect(licenseVerdict("独自の利用規約")).toBe("unknown");
    // 国土数値情報's own labels (found by the end-to-end run with P29 / W01).
    expect(licenseVerdict("国土数値情報 オープンデータ（CC_BY_4.0）")).toBe(
      "compatible",
    );
    expect(licenseVerdict("CC_BY_NC_4.0")).toBe("incompatible");
    expect(licenseVerdict("国土数値情報 商用可（旧国土情報利用約款）")).toBe(
      "incompatible",
    );
  });
});
