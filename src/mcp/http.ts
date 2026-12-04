import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Protocol, errorMessage, protocolVersions, rpcError } from "./protocol.ts";

export const defaultPort = 37215;
export const pathHeader = "x-course-wiki-vault";

export function validPort(port: number) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export class HttpMcp {
  private server?: ReturnType<typeof createServer>;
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
    const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (request, response) => {
      void this.serve(request, response, token).catch(error => {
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
    this.endpoint = undefined;
    this.server = undefined;
    if (!server) return;
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => server.closeAllConnections(), 3000);
      deadline.unref();
      server.close(error => {
        clearTimeout(deadline);
        if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") reject(error);
        else resolve();
      });
      server.closeIdleConnections();
    });
  }

  private async serve(request: IncomingMessage, response: ServerResponse, token: string) {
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
      if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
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
    for await (const piece of request.iterator({ destroyOnReturn: false })) {
      const chunk = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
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
