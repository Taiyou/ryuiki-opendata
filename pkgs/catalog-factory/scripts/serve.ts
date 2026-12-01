// Local HTTP server with the same routes as the Vercel deploy:
// `pnpm catalog-factory dev` → http://localhost:5176/mcp, /geometry/<id>.geojson
import http from "node:http";
import { toNodeHandler } from "@ryuiki/watershed-api/src/node";
import { handle } from "../src/http";
import { kukanConfig, loadFactory } from "../src/load";

const port = Number(process.env.PORT ?? 5176);
const factory = loadFactory(undefined, kukanConfig());

http
  .createServer(toNodeHandler((request) => handle(request, factory)))
  .listen(port, () =>
    console.log(
      `http://localhost:${port}/mcp  http://localhost:${port}/geometry/830307.geojson`,
    ),
  );
