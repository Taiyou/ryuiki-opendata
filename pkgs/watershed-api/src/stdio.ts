// MCP over stdio for local clients: `pnpm watershed-api mcp:stdio`
// (WATERSHED_PMTILES=<local file or URL> to read another archive).
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadService } from "./load";
import { createMcpServer } from "./mcp";

await createMcpServer(loadService()).connect(new StdioServerTransport());
