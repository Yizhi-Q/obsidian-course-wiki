import { requestUrl } from "obsidian";
import { checkAbort } from "../core/abort.ts";
import type { ChatRequest } from "../core/llm-compiler.ts";

export const requestChat: ChatRequest = async (url, { method, headers, body, signal }) => {
  checkAbort(signal ?? undefined);
  if (typeof body !== "string") throw new Error("Expected a JSON request body");
  const authorization = new Headers(headers).get("Authorization") ?? "";
  const request = requestUrl({
    url, method, body, contentType: "application/json", headers: { Authorization: authorization }, throw: false,
  }).then(response => ({
    ok: response.status >= 200 && response.status < 300,
    status: response.status,
    json: () => Promise.resolve<unknown>(JSON.parse(response.text)),
  }));

  // The native request API exposes no AbortSignal. Stop processing its result
  // promptly on timeout or unload, and let the OS finish the in-flight request.
  if (!signal) return request;
  let abort: () => void = () => {};
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(new Error("Request aborted"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([request, cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
};
