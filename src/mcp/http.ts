import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { Protocol, errorMessage, protocolVersions, rpcError } from "./protocol.ts";

import { pathHeader, validPort } from "./config.ts";

interface HttpRuntime {
  timingSafeEqual: typeof import("node:crypto").timingSafeEqual;
  createServer: typeof import("node:http").createServer;
  setTimeout: typeof import("node:timers").setTimeout;
  clearTimeout: typeof import("node:timers").clearTimeout;
}

let cachedRuntime: Promise<HttpRuntime | null> | undefined;

function loadHttpRuntime() {
  return cachedRuntime ??= (async (): Promise<HttpRuntime | null> => {
    if (typeof require === "function") {
      try {
        const crypto = require("node:crypto") as typeof import("node:crypto");
        const http = require("node:http") as typeof import("node:http");
        const timers = require("node:timers") as typeof import("node:timers");
        return {
          timingSafeEqual: crypto.timingSafeEqual,
          createServer: http.createServer,
          setTimeout: timers.setTimeout,
          clearTimeout: timers.clearTimeout,
        };
      } catch {
        // Fall through to dynamic ESM import for Node ESM test runners.
      }
    }
    try {
      const crypto = await import("node:crypto");
      const http = await import("node:http");
      const timers = await import("node:timers");
      return {
        timingSafeEqual: crypto.timingSafeEqual,
        createServer: http.createServer,
        setTimeout: timers.setTimeout,
        clearTimeout: timers.clearTimeout,
      };
    } catch {
      return null;
    }
  })();
}

export class HttpMcp {
  private server?: Server;
  private runtime?: HttpRuntime;
  private endpoint?: string;

  get url() { return this.endpoint; }

  private readonly protocol: Protocol;
  private readonly vaultHash: string;

  constructor(protocol: Protocol, vaultHash: string) {
    this.protocol = protocol;
    this.vaultHash = vaultHash;
  }

  async start(port: number, token = "") {
    if (this.server) return;
    if (port !== 0 && !validPort(port)) throw new Error("MCP port must be between 1 and 65535");
    const runtime = await loadHttpRuntime();
    if (!runtime) throw new Error("Local HTTP MCP server requires desktop Node.js");
    this.runtime = runtime;
    const server = runtime.createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (request, response) => {
      void this.serve(request, response, token, runtime).catch(error => {
        if (response.writableEnded || response.destroyed) return;
        send(response, 500, rpcError(null, -32603, errorMessage(error)));
      });
    });
    this.server = server;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      const address = server.address();
      if (!address || typeof address === "string" || address.address !== "127.0.0.1") throw new Error("MCP could not bind to loopback");
      this.endpoint = `http://127.0.0.1:${address.port}/mcp`;
    } catch (error) {
      this.server = undefined;
      server.close();
      if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
        throw new Error(`MCP port ${port} is already in use. Choose another port in Course Wiki settings.`);
      }
      throw error;
    }
  }

  async stop() {
    const server = this.server;
    const runtime = this.runtime;
    this.endpoint = undefined;
    this.server = undefined;
    if (!server) return;
    await new Promise<void>((resolve, reject) => {
      const deadline = runtime?.setTimeout(() => server.closeAllConnections(), 3000);
      deadline?.unref();
      server.close(error => {
        if (deadline) runtime?.clearTimeout(deadline);
        if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") reject(error);
        else resolve();
      });
      server.closeIdleConnections();
    });
  }

  private async serve(request: IncomingMessage, response: ServerResponse, token: string, runtime: HttpRuntime) {
    const address = request.socket.localPort;
    const hosts = [`127.0.0.1:${address}`, `localhost:${address}`];
    const origins = hosts.map(host => `http://${host}`);
    if (request.socket.remoteAddress !== "127.0.0.1" || !hosts.includes(request.headers.host ?? "") ||
      (request.headers.origin !== undefined && !origins.includes(request.headers.origin))) {
      send(response, 403, rpcError(null, -32000, "Invalid Host or Origin"));
      return;
    }
    if (request.url !== "/mcp") { send(response, 404); return; }
    response.setHeader(pathHeader, this.vaultHash);
    response.setHeader("Cache-Control", "no-store");
    if (token) {
      const provided = Buffer.from(request.headers.authorization ?? "");
      const expected = Buffer.from(`Bearer ${token}`);
      if (provided.length !== expected.length || !runtime.timingSafeEqual(provided, expected)) {
        response.setHeader("WWW-Authenticate", "Bearer");
        send(response, 401, rpcError(null, -32000, "Bearer token required"));
        return;
      }
    }
    const version = request.headers["mcp-protocol-version"];
    if (version !== undefined && (typeof version !== "string" || !protocolVersions.includes(version))) {
      send(response, 400, rpcError(null, -32600, "Unsupported MCP protocol version"));
      return;
    }
    if (request.method !== "POST") {
      response.setHeader("Allow", "POST");
      send(response, 405);
      return;
    }
    const accept = request.headers.accept ?? "";
    const types = accept.split(",").map(value => value.split(";")[0].trim().toLowerCase());
    if (!types.includes("application/json") && !types.includes("*/*") && !types.includes("application/*")) {
      send(response, 406, rpcError(null, -32600, "Accept application/json"));
      return;
    }
    if (request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
      send(response, 415, rpcError(null, -32600, "Use application/json"));
      return;
    }
    const maximum = 5_000_000;
    if (Number(request.headers["content-length"]) > maximum) { send(response, 413); return; }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > maximum) {
        response.setHeader("Connection", "close");
        send(response, 413);
        request.resume();
        return;
      }
      chunks.push(chunk);
    }
    let message: unknown;
    try { message = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { send(response, 400, rpcError(null, -32700, "Parse error")); return; }
    const result = await this.protocol.handle(message);
    send(response, result ? 200 : 202, result);
  }
}

function send(response: ServerResponse, status: number, value?: unknown) {
  response.statusCode = status;
  if (value !== undefined) response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(value === undefined ? undefined : JSON.stringify(value));
}
