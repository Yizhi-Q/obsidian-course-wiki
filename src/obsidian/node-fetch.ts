import { Worker } from "node:worker_threads";
import type { ChatRequest } from "../core/llm-compiler.ts";

// Use Node's native fetch in Electron so BYOK providers need no browser CORS setup.
export const nodeFetch: ChatRequest = async (url, { signal, ...init }) => {
  signal?.throwIfAborted();
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    void (async () => {
      const response = await fetch(workerData.url, workerData.init);
      const data = response.ok ? await response.text() : null;
      parentPort.postMessage({ ok: response.ok, status: response.status, data });
    })();
  `, { eval: true, workerData: { url, init } });
  const abort = () => { void worker.terminate(); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const response = await new Promise<{ ok: boolean; status: number; data: string | null }>((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", () => {
        const reason: unknown = signal?.reason;
        reject(reason instanceof Error ? reason : new Error("LLM request worker exited"));
      });
      if (signal?.aborted) abort();
    });
    return { ok: response.ok, status: response.status, json: async () => JSON.parse(response.data ?? "null") as unknown };
  } finally {
    signal?.removeEventListener("abort", abort);
    await worker.terminate();
  }
};
