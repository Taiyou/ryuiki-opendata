import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020";
import { describe, expect, it } from "vitest";

/**
 * Checks every plugin under agent-plugins/ (one directory each) and the
 * repository's Claude Code marketplace. No network: the Agent Plugins
 * schemas are vendored under schemas/.
 */

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = resolve(PKG, "..");
const SPEC = "agent-plugins-1.0.0";

const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));

const PLUGINS = readdirSync(PKG).filter((d) =>
  existsSync(join(PKG, d, "plugin.json")),
);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

const ajv = new Ajv2020({ strict: false, allErrors: true });
const validators = {
  plugin: ajv.compile(
    readJson(join(PKG, "schemas", SPEC, "plugin.schema.json")),
  ),
  mcp: ajv.compile(readJson(join(PKG, "schemas", SPEC, "mcp.schema.json"))),
};

/** Tool names each MCP server registers, read from its source. */
const SERVER_SOURCES: Record<string, string> = {
  "ryuiki-watershed": "pkgs/watershed-api/src/mcp.ts",
  "ryuiki-factory": "pkgs/catalog-factory/src/mcp.ts",
};
function toolNames(src: string): string[] {
  const text = readFileSync(join(REPO, src), "utf8");
  return [...text.matchAll(/registerTool\(\s*"([a-z_]+)"/g)].map((m) => m[1]);
}

/**
 * Something that looks like a real credential: a value after `Bearer`, in an
 * `/mcp/<token>` URL, assigned to a *token/secret/api_key name (quoted or
 * not, env/YAML/JSON style), or a bare JWT (KUKAN tokens are JWTs).
 */
const SECRETISH = new RegExp(
  [
    String.raw`Bearer\s+(?!\$\{)[A-Za-z0-9._~+/-]{8,}`,
    String.raw`/mcp/[A-Za-z0-9._~-]{8,}`,
    String.raw`(api[_-]?key|token|secret)["']?\s*[:=]\s*["']?(?![<$])[A-Za-z0-9._~+/-]{12,}`,
    String.raw`eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`,
  ].join("|"),
  "i",
);

type Server = { type: string; url: string; headers?: Record<string, string> };

describe.each(PLUGINS)("plugin %s", (name) => {
  const dir = join(PKG, name);
  const manifest = readJson(join(dir, "plugin.json"));
  const mcp = readJson(join(dir, "mcp.json"));
  const claude = readJson(join(dir, ".claude-plugin", "plugin.json"));
  const servers = mcp.mcpServers as Record<string, Server>;
  const claudeServers = claude.mcpServers as Record<string, Server>;

  it("plugin.json and mcp.json follow the Agent Plugins 1.0.0 schemas", () => {
    expect(
      validators.plugin(manifest),
      ajv.errorsText(validators.plugin.errors),
    ).toBe(true);
    expect(validators.mcp(mcp), ajv.errorsText(validators.mcp.errors)).toBe(
      true,
    );
    expect(manifest.name).toBe(name);
  });

  it("remote servers use https (http only for loopback)", () => {
    for (const s of Object.values(servers)) {
      const u = new URL(s.url);
      const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
      expect(
        u.protocol === "https:" || (u.protocol === "http:" && loopback),
        s.url,
      ).toBe(true);
    }
  });

  it("the Claude Code manifest says the same as the Agent Plugins one", () => {
    for (const k of [
      "name",
      "version",
      "description",
      "license",
      "homepage",
      "repository",
    ])
      expect(claude[k], k).toEqual(manifest[k]);
    expect(Object.keys(claudeServers).sort()).toEqual(
      Object.keys(servers).sort(),
    );
    for (const [k, s] of Object.entries(servers)) {
      expect(claudeServers[k].type).toBe("http");
      expect(claudeServers[k].url).toBe(s.url);
    }
  });

  it("Claude Code header templates only use declared, sensitive userConfig", () => {
    const declared = claude.userConfig ?? {};
    for (const s of Object.values(claudeServers))
      for (const v of Object.values(s.headers ?? {}))
        for (const [, key] of v.matchAll(
          /\$\{user_config\.([A-Za-z_][A-Za-z0-9_]*)\}/g,
        )) {
          expect(declared[key], key).toBeDefined();
          expect(declared[key].sensitive, key).toBe(true);
        }
  });

  it("ships no secrets: no fixed credentials in headers, no token in a URL", () => {
    // The Agent Plugins spec forbids secrets in mcp.json, so its servers carry no auth header.
    for (const s of Object.values(servers))
      expect(
        Object.keys(s.headers ?? {}).map((h) => h.toLowerCase()),
      ).not.toContain("authorization");
    for (const s of [
      ...Object.values(servers),
      ...Object.values(claudeServers),
    ]) {
      expect(new URL(s.url).pathname, s.url).toMatch(/^\/mcp\/?$/);
      for (const [h, v] of Object.entries(s.headers ?? {}))
        expect(v.replace(/\$\{user_config\.[A-Za-z0-9_]+\}/g, ""), h).toMatch(
          /^(Bearer\s*)?$/,
        );
    }
    for (const f of files(dir))
      expect(readFileSync(f, "utf8"), relative(REPO, f)).not.toMatch(SECRETISH);
  });

  it("skills are discoverable and name only tools the servers really have", () => {
    const skillsDir = join(dir, "skills");
    const skills = readdirSync(skillsDir);
    expect(skills.length).toBeGreaterThan(0);
    const known = new Set(
      Object.keys(servers).flatMap((k) => {
        expect(
          SERVER_SOURCES[k],
          `no source registered for server ${k}`,
        ).toBeDefined();
        return toolNames(SERVER_SOURCES[k]);
      }),
    );
    expect(known.size).toBeGreaterThan(0);
    for (const s of skills) {
      const text = readFileSync(join(skillsDir, s, "SKILL.md"), "utf8");
      const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
      expect(front, s).toMatch(new RegExp(`^name: ${s}$`, "m"));
      expect(front, s).toMatch(/^description: \S/m);
      for (const [, tool] of text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g))
        if (!tool.startsWith("user_config") && !tool.includes("kukan_token"))
          expect(known.has(tool), `${s} names unknown tool ${tool}`).toBe(true);
    }
  });
});

describe("Claude Code marketplace (.claude-plugin/marketplace.json)", () => {
  const market = readJson(join(REPO, ".claude-plugin", "marketplace.json"));

  it("ships no secrets", () => {
    expect(JSON.stringify(market)).not.toMatch(SECRETISH);
  });

  it("finds what it is meant to find", () => {
    for (const leak of [
      "Authorization: Bearer abcd1234efgh",
      "https://x.example/mcp/kk_9f8e7d6c5b",
      "export KUKAN_TOKEN=abcdefghijklmnop",
      "KUKAN_TOKEN: abcdefghijklmnop",
      '"kukan_token": "abcdefghijklmnop"',
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig",
    ])
      expect(leak).toMatch(SECRETISH);
    for (const ok of [
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal config templates
      "Bearer ${KUKAN_TOKEN}",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal config templates
      "Bearer ${user_config.kukan_token}",
      "Bearer <KUKAN token>",
      "/mcp/<KUKAN token>",
      'bearer_token_env_var = "KUKAN_TOKEN"',
      '"kukan_token": {',
    ])
      expect(ok).not.toMatch(SECRETISH);
  });

  it("lists every plugin, each pointing at its directory", () => {
    const entries = market.plugins as { name: string; source: string }[];
    expect(entries.map((p) => p.name).sort()).toEqual([...PLUGINS].sort());
    for (const p of entries) {
      expect(p.source).toBe(`./agent-plugins/${p.name}`);
      expect(
        existsSync(join(REPO, p.source, ".claude-plugin", "plugin.json")),
      ).toBe(true);
    }
  });
});
