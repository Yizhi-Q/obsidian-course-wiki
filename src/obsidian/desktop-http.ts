import { Platform } from "obsidian";
import { encode } from "../core/bytes.ts";
import type { HttpRuntime } from "../mcp/http.ts";
import { pathHeader } from "../mcp/config.ts";
import type { ProbeRequest } from "../mcp/self-test.ts";

interface DesktopHttpRuntime extends HttpRuntime {
  probeRequest(endpoint: string, token: string): ProbeRequest;
}

export async function loadHttpRuntime(): Promise<DesktopHttpRuntime> {
  if (Platform.isDesktop) {
    const { timingSafeEqual } = await import("node:crypto");
    const { createServer, request } = await import("node:http");
    const { setTimeout, clearTimeout } = await import("node:timers");
    return {
      timingSafeEqual,
      createServer,
      scheduleTimeout(callback, delay) {
        const timer = setTimeout(callback, delay);
        timer.unref();
        return () => clearTimeout(timer);
      },
      probeRequest(endpoint, token) {
        return (message, version) => new Promise((resolve, reject) => {
          const body = JSON.stringify(message);
          const req = request(endpoint, {
            method: "POST", agent: false, signal: AbortSignal.timeout(5000),
            headers: {
              Accept: "application/json", "Content-Type": "application/json", "Content-Length": encode(body).byteLength,
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
              ...(version ? { "MCP-Protocol-Version": version } : {}),
            },
          }, response => {
            response.on("error", reject);
            if (response.statusCode !== 200) {
              response.resume();
              reject(new Error(`MCP endpoint returned HTTP ${response.statusCode ?? "unknown"}`));
              return;
            }
            let data = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => {
              data += chunk;
              if (data.length > 2_000_000) req.destroy(new Error("MCP self-test response exceeded its size limit"));
            });
            response.on("end", () => {
              try {
                const vaultHash = response.headers[pathHeader];
                resolve({ body: JSON.parse(data) as unknown, vaultHash: typeof vaultHash === "string" ? vaultHash : undefined });
              } catch (error) { reject(error instanceof Error ? error : new Error(String(error))); }
            });
          });
          req.on("error", reject);
          req.end(body);
        });
      },
    };
  }
  throw new Error("Local HTTP MCP server requires desktop Node.js");
}
