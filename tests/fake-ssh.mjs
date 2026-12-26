#!/usr/bin/env node
/**
 * Fake `ssh` executable for deterministic E2E testing of BOTH shared SSH TCP modes:
 *   1. ControlMaster (`-M -S <sock> -N -R ...` master + `-S <sock> -o ControlMaster=no <host> <cmd>` mux client)
 *   2. Single-process (`-T -R ... <host> <cmd>`)
 */
import { spawn } from "node:child_process";
import { unlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";

const args = process.argv.slice(2);
let isMaster = false;
let noCmd = false;
let verbose = false;
let controlPath = null;
let reverseSpec = null;
const positional = [];

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "-M") isMaster = true;
  else if (a === "-N") noCmd = true;
  else if (a === "-v") verbose = true;
  else if (a === "-T") continue;
  else if (a === "-S") {
    controlPath = args[++i];
  } else if (a === "-R") {
    reverseSpec = args[++i];
  } else if (a === "-o" || a === "-p" || a === "-i") {
    i++;
  } else {
    positional.push(a);
  }
}

function startReverseForward(spec) {
  const [rhost, rportStr, lhost, lportStr] = spec.split(":");
  const rport = Number.parseInt(rportStr, 10);
  const lport = Number.parseInt(lportStr, 10);

  return new Promise((resolve, reject) => {
    const server = createServer((clientSock) => {
      const upstream = createConnection({ host: lhost, port: lport });
      clientSock.pipe(upstream);
      upstream.pipe(clientSock);
      clientSock.on("error", () => upstream.destroy());
      upstream.on("error", () => clientSock.destroy());
    });
    server.once("error", reject);
    server.listen(rport, rhost, () => {
      const addr = server.address();
      const actualPort = addr.port;
      if (rport === 0) {
        process.stderr.write(`Allocated port ${actualPort} for remote forward to ${lhost}:${lport}\n`);
      }
      if (verbose) {
        process.stderr.write(
          `debug1: remote forward success for: listen ${rhost}:${actualPort}, connect ${lhost}:${lport}\n`,
        );
      }
      resolve(server);
    });
  });
}

if (isMaster && noCmd && reverseSpec) {
  // ControlMaster mode: bind Unix control socket + reverse TCP forwarder
  const ctlServer = controlPath
    ? createServer((sock) => {
        sock.end("OK\n");
      })
    : null;
  if (ctlServer && controlPath) {
    try {
      unlinkSync(controlPath);
    } catch {
      // ignore
    }
    await new Promise((resolve, reject) => {
      ctlServer.once("error", reject);
      ctlServer.listen(controlPath, resolve);
    });
  }
  const tcpServer = await startReverseForward(reverseSpec);
  const cleanup = () => {
    tcpServer.close();
    ctlServer?.close();
    if (controlPath) {
      try {
        unlinkSync(controlPath);
      } catch {
        // ignore
      }
    }
    process.exit(0);
  };
  process.on("SIGTERM", cleanup);
  process.on("SIGINT", cleanup);
} else if (!isMaster && controlPath && !reverseSpec) {
  // Multiplexed client attaching to ControlMaster's shared socket
  await new Promise((resolve, reject) => {
    const sock = createConnection(controlPath);
    sock.once("connect", () => {
      sock.end();
      resolve();
    });
    sock.once("error", (err) => {
      process.stderr.write(`ControlSocket ${controlPath} error: ${err.message}\n`);
      reject(err);
    });
  });

  const remoteCmd = positional[1];
  if (!remoteCmd) {
    process.stderr.write("fake-ssh: missing remote command\n");
    process.exit(2);
  }
  const child = spawn("sh", ["-c", remoteCmd], { stdio: "inherit" });
  child.on("exit", (code) => process.exit(code ?? 0));
  process.on("SIGTERM", () => child.kill("SIGTERM"));
} else if (reverseSpec && !noCmd) {
  // Single-process shared SSH TCP mode: reverse TCP forwarder + remote command in ONE process
  const tcpServer = await startReverseForward(reverseSpec);
  const remoteCmd = positional[1];
  if (!remoteCmd) {
    process.stderr.write("fake-ssh: missing remote command\n");
    process.exit(2);
  }
  const child = spawn("sh", ["-c", remoteCmd], { stdio: "inherit" });
  child.on("exit", (code) => {
    tcpServer.close();
    process.exit(code ?? 0);
  });
  process.on("SIGTERM", () => {
    child.kill("SIGTERM");
    tcpServer.close();
  });
} else if (!isMaster && !noCmd && !controlPath && !reverseSpec && positional.length >= 2) {
  // Plain remote exec (`ssh -T -o BatchMode=yes <host> <cmd>`)
  const remoteCmd = positional[1];
  const child = spawn("sh", ["-c", remoteCmd], { stdio: "inherit" });
  child.on("exit", (code) => process.exit(code ?? 0));
  process.on("SIGTERM", () => child.kill("SIGTERM"));
} else {
  process.stderr.write(`fake-ssh: unsupported args: ${JSON.stringify(args)}\n`);
  process.exit(2);
}
