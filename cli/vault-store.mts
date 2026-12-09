import { assertPageVersion, pageVersion } from "../src/core/page-version.ts";
import type { Stats } from "node:fs";
import { hasControlCharacters, rootWikiDirectory, safeParts, vaultPath, windowsSegment } from "../src/core/vault-path.ts";
import type { VaultEntry, VaultStore } from "../src/core/vault-store.ts";

interface NodeStoreRuntime {
  crypto: typeof import("node:crypto");
  fs: typeof import("node:fs");
  fsp: typeof import("node:fs/promises");
  path: typeof import("node:path");
}

let cachedRuntime: Promise<NodeStoreRuntime | null> | undefined;

function loadNodeStoreRuntime() {
  return cachedRuntime ??= (async (): Promise<NodeStoreRuntime | null> => {
    try {
      const crypto = await import("node:crypto");
      const fs = await import("node:fs");
      const fsp = await import("node:fs/promises");
      const path = await import("node:path");
      return { crypto, fs, fsp, path };
    } catch {
      return null;
    }
  })();
}

async function requireNodeStoreRuntime() {
  const runtime = await loadNodeStoreRuntime();
  if (!runtime) throw new Error("Node.js filesystem APIs are unavailable");
  return runtime;
}

function fallbackVaultName(root: string) {
  const normalized = root.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalized && normalized !== "." && normalized !== "..") {
    const segment = normalized.split("/").pop();
    if (segment && segment !== "." && segment !== "..") return segment;
  }
  const cwd = typeof process !== "undefined" && typeof process.cwd === "function" ? process.cwd() : "";
  const cwdSegment = cwd.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop();
  return cwdSegment || "Vault";
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
const exists = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === "EEXIST";
const windows = typeof process !== "undefined" && process.platform === "win32";
const sameFile = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
const unsafe = (path: string) => new Error(`Unsafe vault path: ${path}`);

export class NodeVaultStore implements VaultStore {
  readonly name: string;
  private readonly rawRoot: string;
  private canonical?: Promise<string>;

  constructor(root: string, name = fallbackVaultName(root)) {
    this.rawRoot = root;
    this.name = name;
  }

  canonicalRoot() {
    return this.canonical ??= (async () => {
      const { fsp, path } = await requireNodeStoreRuntime();
      return fsp.realpath(path.resolve(this.rawRoot));
    })();
  }

  private parts(path: string) {
    const parts = safeParts(path);
    if (windows && !parts.every(windowsSegment)) throw unsafe(path);
    return parts;
  }

  private async checked(path: string, kind: VaultEntry["kind"], create = false, exact = false) {
    const { fsp, path: nodePath } = await requireNodeStoreRuntime();
    const parts = this.parts(path);
    const root = await this.canonicalRoot();
    let current = root;
    let actual = root;
    let info: Stats | undefined;
    for (const [index, part] of parts.entries()) {
      const parent = current;
      current = nodePath.join(parent, part);
      const directory = index < parts.length - 1 || kind === "directory";
      if (create && (index > 0 || part === rootWikiDirectory)) {
        try { await fsp.mkdir(current); }
        catch (error) { if (!exists(error)) throw error; }
      }
      try { info = await fsp.lstat(current); }
      catch (error) { if (missing(error) && !create) return null; throw error; }
      if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile())) throw unsafe(path);
      // relative() compares Windows drive roots and path casing using win32 semantics.
      const resolved = await fsp.realpath(current).catch(error => { if (missing(error)) return null; throw error; });
      if (!resolved) return null;
      actual = resolved;
      if (nodePath.relative(current, actual) !== "" && current.normalize("NFC") !== actual.normalize("NFC")) throw unsafe(path);
      if (exact && !(await fsp.readdir(parent)).some(name => name.normalize("NFC") === part.normalize("NFC"))) {
        throw new Error(`Wiki path name does not match the requested path: ${path}`);
      }
    }
    return { file: current, path: vaultPath(nodePath.relative(root, actual)), info: info! };
  }

  async list(path: string) {
    const { fsp } = await requireNodeStoreRuntime();
    const directory = path ? (await this.checked(path, "directory"))?.file : await this.canonicalRoot();
    if (!directory) return [];
    const entries = await fsp.readdir(directory, { withFileTypes: true }).catch(error => {
      if (missing(error)) return [];
      throw error;
    });
    return entries.flatMap((entry): VaultEntry[] => {
      if (/[\\:]/.test(entry.name) || hasControlCharacters(entry.name) || (windows && !windowsSegment(entry.name))) return [];
      if (entry.isDirectory()) return [{ name: entry.name, kind: "directory" }];
      if (entry.isFile()) return [{ name: entry.name, kind: "file" }];
      return [];
    });
  }

  async existingFile(path: string) {
    return (await this.checked(path, "file"))?.path ?? null;
  }

  async readFile(path: string) {
    const { fs, fsp } = await requireNodeStoreRuntime();
    const checked = await this.checked(path, "file");
    if (!checked) return null;
    try {
      const flags = fs.constants.O_RDONLY | (windows ? 0 : (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      const handle = await fsp.open(checked.file, flags);
      try {
        const opened = await handle.stat();
        const current = await this.checked(path, "file");
        if (!opened.isFile() || !current || !sameFile(opened, checked.info) || !sameFile(opened, current.info)) throw unsafe(path);
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }

  private async directory(path: string, create = false) {
    const checked = await this.checked(path, "directory", create, true);
    if (!checked) throw unsafe(path);
    return checked;
  }

  async ensureDirectory(path: string) {
    await this.directory(path, true);
  }

  async lock(directory: string) {
    const { fsp, path: nodePath } = await requireNodeStoreRuntime();
    const parent = await this.directory(directory);
    const lockPath = nodePath.join(parent.file, ".course-wiki.lock");
    const lock = await fsp.open(lockPath, "wx", 0o600).catch(error => {
      if (exists(error)) throw new Error("Course Wiki is busy or a previous write was interrupted");
      throw error;
    });
    return async () => {
      await lock.close();
      const current = await this.directory(directory);
      if (!sameFile(current.info, parent.info)) throw unsafe(directory);
      await fsp.unlink(lockPath);
    };
  }

  async stage(path: string, content: Uint8Array) {
    const { crypto, fsp, path: nodePath } = await requireNodeStoreRuntime();
    const parts = this.parts(path);
    const name = parts.pop()!;
    const directory = parts.join("/");
    const parent = await this.directory(directory);
    const temporary = nodePath.join(parent.file, `.course-wiki-${crypto.randomUUID()}.tmp`);
    const file = await fsp.open(temporary, "wx", 0o600);
    let info: Stats;
    try {
      try {
        await file.writeFile(content);
        await file.sync();
        info = await file.stat();
      } finally {
        await file.close();
      }
    } catch (error) {
      await fsp.unlink(temporary).catch(() => {});
      throw error;
    }
    const checkStage = async () => {
      const current = await this.directory(directory);
      if (!sameFile(current.info, parent.info)) throw unsafe(directory);
      const staged = await fsp.lstat(temporary).catch(error => {
        if (missing(error)) return null;
        throw error;
      });
      if (staged && (!staged.isFile() || !sameFile(staged, info))) throw unsafe(path);
      return staged;
    };
    return {
      publish: async (expectedHash?: string | null) => {
        await this.checked(path, "file", false, true);
        if (!(await checkStage())) throw unsafe(path);
        const target = nodePath.join(nodePath.dirname(temporary), name);
        if (expectedHash !== undefined) assertPageVersion(path, pageVersion(await this.readFile(path)), expectedHash);
        if (expectedHash === null) {
          try {
            await fsp.link(temporary, target);
          } catch (error) {
            if (exists(error)) assertPageVersion(path, "exists", null);
            throw error;
          }
          return;
        }
        // Node uses a replacement rename on Windows too. An open destination can
        // reject it, in which case the existing file must stay in place.
        await fsp.rename(temporary, target);
      },
      discard: async () => {
        if (await checkStage()) await fsp.unlink(temporary);
      },
    };
  }

  async removeFile(path: string, expectedHash?: string) {
    const { fsp } = await requireNodeStoreRuntime();
    const checked = await this.checked(path, "file", false, true);
    if (expectedHash !== undefined) assertPageVersion(path, pageVersion(await this.readFile(path)), expectedHash);
    if (checked) await fsp.unlink(checked.file);
  }
}
