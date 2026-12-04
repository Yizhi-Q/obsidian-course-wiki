import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders } from "node:http";

interface RequestOptions {
  method: string;
  headers?: OutgoingHttpHeaders;
  body?: string;
  signal?: AbortSignal;
}

let cachedHttp: Promise<typeof import("node:http") | null> | undefined;

function loadHttp() {
  return cachedHttp ??= (async (): Promise<typeof import("node:http") | null> => {
    try {
      return await import("node:http");
    } catch {
      return null;
    }
  })();
}

export async function requestHttp(url: URL, { method, headers, body, signal }: RequestOptions) {
  const http = await loadHttp();
  if (!http) throw new Error("Node.js HTTP client is unavailable");
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = http.request(url, {
      method, signal, agent: false,
      headers: body === undefined ? headers : { ...headers, "Content-Length": Buffer.byteLength(body) },
    }, response => {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        response.destroy();
        reject(new Error("HTTP redirects are disabled"));
        return;
      }
      resolve(response);
    });
    req.on("error", reject);
    req.end(body);
  });
}

export async function readHttpJson(response: IncomingMessage): Promise<unknown> {
  response.setEncoding("utf8");
  let text = "";
  for await (const chunk of response) {
    if (typeof chunk !== "string") throw new Error("Expected a UTF-8 HTTP response");
    text += chunk;
  }
  const result: unknown = JSON.parse(text);
  return result;
}

export function readHeader(headers: IncomingHttpHeaders, name: string) {
  const value = headers[name];
  return typeof value === "string" ? value : undefined;
}
