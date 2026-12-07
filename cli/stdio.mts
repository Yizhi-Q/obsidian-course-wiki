import { CourseWiki } from "../src/core/course-wiki.ts";
import { hash } from "../src/core/bytes.ts";
import { requestHttp, readHeader, readHttpJson } from "./http-client.mts";
import { defaultConfigDir, readLocalSettings } from "./settings.mts";
import { NodeVaultStore } from "./vault-store.mts";
import { bridgeRoot, defaultPort, pathHeader, validPort } from "../src/mcp/config.ts";
import { errorMessage, Protocol, record, rpcError } from "../src/mcp/protocol.ts";

async function loadStdioRuntime() {
  try {
    const readline = await import("node:readline");
    const events = await import("node:events");
    const path = await import("node:path");
    const util = await import("node:util");
    return { readline, events: events.EventEmitter, path, util };
  } catch {
    return null;
  }
}

async function detectBridge(port: number, allowedVaults: Set<string>, token: string) {
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  let vaultHash: string | undefined;
  try {
    const response = await requestHttp(url, { method: "GET", signal: AbortSignal.timeout(500) });
    vaultHash = readHeader(response.headers, pathHeader);
    response.destroy();
    if (!vaultHash || !allowedVaults.has(vaultHash)) return null;
  } catch {
    return null;
  }
  let protocolVersion: string | undefined;
  return async (message: unknown): Promise<unknown> => {
    const initializing = record(message) && message.method === "initialize";
    const response = await requestHttp(url, {
      method: "POST", signal: AbortSignal.timeout(30_000),
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        ...(protocolVersion ? { "MCP-Protocol-Version": protocolVersion } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(message),
    });
    if (readHeader(response.headers, pathHeader) !== vaultHash) {
      response.destroy();
      throw new Error("Obsidian MCP no longer serves this vault. Reconnect the stdio client.");
    }
    if (response.statusCode === 401) {
      response.destroy();
      throw new Error("Obsidian MCP requires COURSE_WIKI_TOKEN in the stdio client's environment");
    }
    if (response.statusCode === 202) {
      response.destroy();
      return undefined;
    }
    const reply = await readHttpJson(response);
    if (initializing && record(reply) && reply.id === message.id && record(reply.result) && typeof reply.result.protocolVersion === "string") {
      protocolVersion = reply.result.protocolVersion;
    }
    return reply;
  };
}

async function run() {
  const runtime = await loadStdioRuntime();
  if (!runtime) throw new Error("Course Wiki stdio MCP requires Node.js");
  const { values } = runtime.util.parseArgs({ options: {
    vault: { type: "string" }, port: { type: "string" }, "standalone": { type: "boolean" },
    "config-dir": { type: "string" }, "allow-write": { type: "boolean" },
    exclude: { type: "string", multiple: true }, course: { type: "string", multiple: true }, help: { type: "boolean" },
  } });
  if (values.help) {
    process.stderr.write("Usage: node course-wiki-mcp.mjs --vault <path> [--config-dir <vault-relative directory>] [--port <port>] [--standalone] [--allow-write] [--exclude <directory glob>] [--course <vault-relative folder>]...\n");
    return;
  }
  if (!values.vault) throw new Error("--vault is required");
  const store = new NodeVaultStore(values.vault);
  const root = await store.canonicalRoot();
  const configDir = values["config-dir"] ?? defaultConfigDir;
  const settings = await readLocalSettings(store, configDir);
  const port = values.port === undefined ? settings.port ?? defaultPort : Number(values.port);
  if (typeof port !== "number" || !validPort(port)) throw new Error("Invalid --port");
  // Obsidian exposes the adapter path. Accept that spelling and the canonical
  // path so the bridge still supports a vault passed through a symlink.
  const vaultHashes = new Set([root, runtime.path.resolve(values.vault)].map(path => hash(bridgeRoot(path, process.platform === "win32"))));
  const bridge = (values.standalone || values.course) ? null : await detectBridge(port, vaultHashes, process.env.COURSE_WIKI_TOKEN ?? "");
  const exclusions = values.exclude ?? settings.exclusions;
  const protocol = bridge ? null : new Protocol(new CourseWiki(store, exclusions, undefined, configDir, values.course ?? settings.courseFolders), () => Boolean(values["allow-write"]));
  let negotiatedVersion: string | undefined;
  const handle = bridge ?? (async (message: unknown) => {
    const reply = await protocol!.handle(message, negotiatedVersion);
    if (record(message) && message.method === "initialize" && record(reply) && "result" in reply && record(reply.result) && typeof reply.result.protocolVersion === "string") {
      negotiatedVersion = reply.result.protocolVersion;
    }
    return reply;
  });
  const input = runtime.readline.createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  for await (const line of input) {
    if (!line.trim()) continue;
    let message: unknown;
    let reply: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      reply = rpcError(null, -32700, "Parse error");
    }
    if (message !== undefined) {
      try {
        reply = await handle(message);
      } catch (error) {
        const id = message && typeof message === "object" && "id" in message ? message.id : undefined;
        if (typeof id === "string" || typeof id === "number") reply = rpcError(id, -32000, errorMessage(error));
      }
    }
    if (reply !== undefined && !process.stdout.write(JSON.stringify(reply) + "\n")) await runtime.events.once(process.stdout, "drain");
  }
}

void run().catch(error => {
  process.stderr.write(`Course Wiki MCP: ${errorMessage(error)}\n`);
  process.exitCode = 1;
});
