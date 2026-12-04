export function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new Error("Operation aborted");
}

export function abortAfter(controller: AbortController, delay: number) {
  const abort = () => controller.abort();
  if (typeof window === "undefined") {
    const deadline = AbortSignal.timeout(delay);
    deadline.addEventListener("abort", abort, { once: true });
    return () => deadline.removeEventListener("abort", abort);
  }
  const timer = window.setTimeout(abort, delay);
  return () => window.clearTimeout(timer);
}
