/** Node `http` (req, res) ↔ Web Request/Response, for the local server and the Vercel functions. */

import type { IncomingMessage, ServerResponse } from "node:http";

type WebHandler = (request: Request) => Promise<Response>;

export function toNodeHandler(handler: WebHandler) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const proto = req.headers["x-forwarded-proto"] ?? "http";
      const url = new URL(
        req.url ?? "/",
        `${proto}://${req.headers.host ?? "localhost"}`,
      );
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
        else if (Array.isArray(v)) for (const x of v) headers.append(k, x);
      }
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const response = await handler(
        new Request(url, {
          method: req.method,
          headers,
          body: hasBody && chunks.length ? Buffer.concat(chunks) : undefined,
        }),
      );
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (e) {
      console.error(e);
      if (!res.headersSent)
        res.writeHead(500, { "content-type": "text/plain" });
      res.end(String(e));
    }
  };
}
