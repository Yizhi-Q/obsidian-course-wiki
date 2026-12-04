import { decode } from "../src/core/bytes.ts";
import type { VaultStore } from "../src/core/vault-store.ts";

export const defaultConfigDir = "." + "obsidian";

type LocalSettings = { port?: unknown; exclusions?: unknown; courseFolders?: unknown };

export async function readLocalSettings(store: VaultStore, configDir: string) {
  const raw = await store.readFile(`${configDir}/plugins/course-wiki/data.json`);
  let data: LocalSettings | null = null;
  if (raw) {
    try { data = JSON.parse(decode(raw)) as LocalSettings | null; }
    catch { /* Ignore malformed plugin settings. */ }
  }
  const exclusions = Array.isArray(data?.exclusions)
    ? data.exclusions.filter((item): item is string => typeof item === "string")
    : [];
  const courseFolders = Array.isArray(data?.courseFolders)
    ? data.courseFolders.filter((item): item is string => typeof item === "string")
    : [];
  return { port: data?.port, exclusions, courseFolders };
}
