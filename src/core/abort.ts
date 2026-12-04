export function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new Error("Operation aborted");
}
