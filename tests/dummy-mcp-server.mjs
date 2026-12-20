import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const tag = process.env.DUMMY_MCP_TAG ?? "hostA";
const server = new McpServer({ name: `dummy-mcp-${tag}`, version: "0.1.0" });

server.tool("add", "Add two integers on Host A.", { a: z.number(), b: z.number() }, async ({ a, b }) => ({
  content: [{ type: "text", text: String(a + b) }],
}));

server.tool(
  "host_secret",
  "Return a Host A tag combined with the requested label.",
  { label: z.string() },
  async ({ label }) => ({
    content: [{ type: "text", text: `${tag}:${label}` }],
  }),
);

server.resource("info", "demo://info", async (uri) => ({
  contents: [{ uri: uri.href, text: `info-from-${tag}` }],
}));

server.prompt("greet", "Build a greeting prompt.", { name: z.string() }, async ({ name }) => ({
  messages: [{ role: "user", content: { type: "text", text: `Hello ${name} from ${tag}` } }],
}));

const transport = new StdioServerTransport();
await server.connect(transport);
