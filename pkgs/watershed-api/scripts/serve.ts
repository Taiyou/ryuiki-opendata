// Local HTTP server with the same routes as the Vercel deploy (/v0/*, /mcp):
// `pnpm watershed-api dev` → http://localhost:5175
import http from "node:http";
import { sharedService } from "../src/load";
import { handleMcp } from "../src/mcp";
import { toNodeHandler } from "../src/node";
import { handleRest } from "../src/rest";

const port = Number(process.env.PORT ?? 5175);

const handler = toNodeHandler(async (request) => {
  const { pathname } = new URL(request.url);
  const service = sharedService();
  if (pathname === "/mcp") return handleMcp(request, service);
  if (pathname === "/v0" || pathname.startsWith("/v0/"))
    return handleRest(request, service);
  return new Response("not found", { status: 404 });
});

http
  .createServer(handler)
  .listen(port, () =>
    console.log(
      `http://localhost:${port}/v0/meta  http://localhost:${port}/mcp`,
    ),
  );
