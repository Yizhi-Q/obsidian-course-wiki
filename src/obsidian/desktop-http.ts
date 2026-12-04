import { Platform } from "obsidian";
import type { HttpRuntime } from "../mcp/http.ts";

export async function loadHttpRuntime(): Promise<HttpRuntime> {
  if (Platform.isDesktop) {
    const { timingSafeEqual } = await import("node:crypto");
    const { createServer } = await import("node:http");
    const { setTimeout, clearTimeout } = await import("node:timers");
    return {
      timingSafeEqual,
      createServer,
      scheduleTimeout(callback, delay) {
        const timer = setTimeout(callback, delay);
        timer.unref();
        return () => clearTimeout(timer);
      },
    };
  }
  throw new Error("Local HTTP MCP server requires desktop Node.js");
}
