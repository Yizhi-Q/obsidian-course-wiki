import { createInterface } from "node:readline";
import { once } from "node:events";
import { parseArgs } from "node:util";
import { CourseWiki } from "../core/course-wiki.ts";
import { decode, hash } from "../core/bytes.ts";
import { bridgeRoot, NodeVaultStore } from "../node/vault-store.ts";
import { defaultPort, pathHeader, validPort } from "./config.ts";
import { errorMessage, Protocol, rpcError } from "./protocol.ts";

interface LocalSettings {
  port?: number;
  exclusions?: unknown;
}

async function detectBridge(port: number, vaultHash: string, token: string) {
  const url = `http://127.0.0.1:${port}/mcp`;
  try {
    const response = await fetch(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(500) });
    void response.body?.cancel();
    if (response.headers.get(pathHeader) !== vaultHash) return null;
  } catch {
    return null;
  }
  return async (message: unknown) => {
    const response = await fetch(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(message),
    });
    if (response.headers.get(pathHeader) !== vaultHash) throw new Error("Obsidian MCP no longer serves this vault. Reconnect the stdio client.");
    if (response.status === 401) {
      void response.body?.cancel();
      throw new Error("Obsidian MCP requires COURSE_WIKI_TOKEN in the stdio client's environment");
    }
    if (response.status === 202) return undefined;
    return response.json();
  };
}

async function run() {
  const { values } = parseArgs({ options: {
    vault: { type: "string" }, port: { type: "string" }, "standalone": { type: "boolean" },
    "allow-write": { type: "boolean" }, exclude: { type: "string", multiple: true }, help: { type: "boolean" },
  } });
  if (values.help) {
    process.stderr.write("Usage: node course-wiki-mcp.mjs --vault <path> [--port <port>] [--standalone] [--allow-write] [--exclude <directory glob>]\n");
    return;
  }
  if (!values.vault) throw new Error("--vault is required");
  const store = new NodeVaultStore(values.vault);
  const root = await store.canonicalRoot();
  const settings: LocalSettings = await store.readFile(".obsidian/plugins/course-wiki/data.json").then(raw => {
    if (!raw) return {};
    try { return JSON.parse(decode(raw)) ?? {}; } catch { return {}; }
  });
  const port = values.port === undefined ? settings.port ?? defaultPort : Number(values.port);
  if (!validPort(port)) throw new Error("Invalid --port");
  const bridge = values.standalone ? null : await detectBridge(port, hash(bridgeRoot(root)), process.env.COURSE_WIKI_TOKEN ?? "");
  const exclusions = values.exclude ?? (Array.isArray(settings.exclusions) ? settings.exclusions.filter(item => typeof item === "string") : []);
  const protocol = bridge ? null : new Protocol(new CourseWiki(store, exclusions), () => Boolean(values["allow-write"]));
  const handle = bridge ?? ((message: unknown) => protocol!.handle(message));
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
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
        const candidate = message as { id?: unknown } | null;
        const id = candidate?.id;
        if (typeof id === "string" || typeof id === "number") reply = rpcError(id, -32000, errorMessage(error));
      }
    }
    if (reply !== undefined && !process.stdout.write(JSON.stringify(reply) + "\n")) await once(process.stdout, "drain");
  }
}

void run().catch(error => {
  process.stderr.write(`Course Wiki MCP: ${errorMessage(error)}\n`);
  process.exitCode = 1;
});
