/**
 * The contributor's KUKAN API token, taken from the MCP request — never from
 * a tool argument (it would land in the model's input and the transcript).
 *
 * - `Authorization: Bearer <token>`: clients that can set headers (Claude Code, Codex).
 * - `/mcp/<token>`: clients that can only register a URL (Claude Chat on the web).
 *
 * The server keeps nothing: the token lives for one request. Never log the
 * request URL or path — the URL form makes the path a credential.
 */

export const TOKEN_PATH = /^\/mcp\/([^/]+)\/?$/;

/**
 * A plugin's header template whose value the user left empty arrives as
 * `Bearer` or `Bearer ${user_config.kukan_token}` (agent-plugins/datafactory).
 * Both mean "no token", so the read-only tools keep working.
 */
const UNSET_PLACEHOLDER = /^\$\{[^}]*\}$/;

export type TokenResult =
  | { ok: true; token: string | null }
  | { ok: false; error: string };

export function kukanTokenFromRequest(request: Request): TokenResult {
  const url = new URL(request.url);
  const fromPath = TOKEN_PATH.exec(url.pathname)?.[1] ?? null;
  const pathToken = fromPath ? safeDecode(fromPath) : null;

  const auth = request.headers.get("authorization");
  let headerToken: string | null = null;
  if (auth !== null) {
    const m = /^Bearer(?:\s+(\S+))?\s*$/i.exec(auth);
    if (!m)
      return { ok: false, error: "Authorization は Bearer <トークン> の形式" };
    headerToken = m[1] && !UNSET_PLACEHOLDER.test(m[1]) ? m[1] : null;
  }

  if (pathToken !== null && headerToken !== null && pathToken !== headerToken)
    return {
      ok: false,
      error: "URL とヘッダーで違うトークンが渡された。どちらか一方にする",
    };
  return { ok: true, token: headerToken ?? pathToken };
}

export function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
