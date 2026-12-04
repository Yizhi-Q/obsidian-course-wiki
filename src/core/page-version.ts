import { hash } from "./bytes.ts";

export const pageVersion = (bytes: Uint8Array | null) => bytes === null ? null : hash(bytes);

export function assertPageVersion(path: string, current: string | null, expected: string | null) {
  if (current !== expected) throw new Error(`Wiki page conflict: ${path} changed since it was read. Re-read the page and retry.`);
}
