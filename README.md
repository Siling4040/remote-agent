# remote-agent

TypeScript MCP client & Streamable HTTP proxy on **Host A** that connects to a remote ACP agent on **Host B** (such as `agy acp`) over a **single shared SSH TCP connection** carrying both:
1. the ACP `stdio` session channel, and
2. the `-R` reverse port forward exposing Host A's proxied MCP servers to Host B.

## Architecture

```text
Host A                                                          Host B
┌──────────────────────────────────────────────┐                ┌─────────────────────────────┐
│ User (CLI / TypeScript API)                  │                │                             │
│   │ message                                  │                │                             │
│   ▼                                          │  ONE shared    │                             │
│ remote-agent (mcp-server-proxy)              │  SSH TCP conn  │                             │
│   ├─ AcpClient (ACP JSON-RPC over stdio) ────┼── chan 1 ─────►│ ACP Agent (e.g. `agy acp`)  │
│   │                                          │◄─ updates ─────│   • session/new receives    │
│   ├─ McpHttpProxy (127.0.0.1:<localPort>)    │                │     http://127.0.0.1:<P_B>  │
│   │    • Streamable HTTP + Bearer auth       │◄─ chan 2 (-R) ─│     + Authorization header  │
│   │    • /mcp/<server> or /mcp (aggregated)  │                │   • calls MCP on localhost  │
│   └─ McpHub (@modelcontextprotocol/sdk)      │                └─────────────────────────────┘
│        ├─ stdio MCP server(s)                │
│        └─ http / sse MCP server(s)           │
└──────────────────────────────────────────────┘
```

### How the single SSH TCP connection is shared (`ssh.multiplexMode`)
- **`single-process` (default):** Runs a single `ssh -T -R 127.0.0.1:0:127.0.0.1:<localPort> <hostB> <agentCmd>` process carrying both the reverse tunnel and ACP stdio on one SSH TCP connection (portable across Linux, macOS, and Windows OpenSSH, no Unix control socket needed).
- **`control-master`:** Opens an OpenSSH `ControlMaster` (`ssh -M -S <sock> -N -T -R 127.0.0.1:0:127.0.0.1:<localPort> <hostB>`) owning the single TCP connection and reverse tunnel; then spawns the ACP stdio channel (`ssh -S <sock> -o ControlMaster=no -T <hostB> ...`) multiplexed over that exact same TCP socket.

### In-memory MCP servers
In addition to external `stdio`/`http`/`sse` MCP servers, any `@modelcontextprotocol/sdk` `McpServer` or low-level `Server` running in the same Node.js process (e.g. a VS Code extension host) can be plugged straight into `McpHub` via `proxy.registerInMemoryServer(name, server)` over `InMemoryTransport.createLinkedPair()` — zero local sockets or subprocesses.

## Build & Test

```bash
npm install
npm run build
npm test
```

## Usage

```bash
# Inspect registered MCP servers & tools on Host A
npx tsx src/cli.ts -c config.json list-tools

# Interactive chat against Host B's `agy acp` (shared SSH TCP via ControlMaster)
node dist/cli.js -c config.json --host user@host-b --auto-approve chat

# Single-process shared SSH TCP mode
node dist/cli.js -c config.json --host user@host-b --multiplex single-process --auto-approve \
  prompt "Call my local MCP tool" --json

# Local mode (skip SSH; test directly against local `agy acp`)
node dist/cli.js -c config.json --local --auto-approve chat
```

## Programmatic API

```ts
import { RemoteAgentProxy, loadProxyConfigFile } from "remote-agent";

const proxy = new RemoteAgentProxy(loadProxyConfigFile("config.json"));
await proxy.start();
try {
  const result = await proxy.sendMessage("Use my Host A MCP tool");
  console.log(result.text);
} finally {
  await proxy.close();
}
```
