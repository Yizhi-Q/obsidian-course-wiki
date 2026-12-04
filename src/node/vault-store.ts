import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { safeParts, vaultPath, windowsSegment } from "../core/vault-path.ts";
import type { VaultEntry, VaultStore } from "../core/vault-store.ts";

const missing = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
const exists = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === "EEXIST";
const windows = process.platform === "win32";
const sameFile = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
const unsafe = (path: string) => new Error(`Unsafe vault path: ${path}`);

export class NodeVaultStore implements VaultStore {
  readonly name: string;
  private readonly root: string;
  private canonical?: Promise<string>;

  constructor(root: string, name = basename(resolve(root))) {
    this.root = resolve(root);
    this.name = name;
  }

  canonicalRoot() {
    return this.canonical ??= realpath(this.root);
  }

  private parts(path: string) {
    const parts = safeParts(path);
    if (windows && !parts.every(windowsSegment)) throw unsafe(path);
    return parts;
  }

  private async checked(path: string, kind: VaultEntry["kind"], create = false, exact = false) {
    const parts = this.parts(path);
    const root = await this.canonicalRoot();
    let current = root;
    let actual = root;
    let info: Stats | undefined;
    for (const [index, part] of parts.entries()) {
      const parent = current;
      current = join(parent, part);
      const directory = index < parts.length - 1 || kind === "directory";
      if (create && index > 0) {
        try { await mkdir(current); }
        catch (error) { if (!exists(error)) throw error; }
      }
      try { info = await lstat(current); }
      catch (error) { if (missing(error) && !create) return null; throw error; }
      if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile())) throw unsafe(path);
      // relative() compares Windows drive roots and path casing using win32 semantics.
      const resolved = await realpath(current).catch(error => { if (missing(error)) return null; throw error; });
      if (!resolved) return null;
      actual = resolved;
      if (relative(current, actual) !== "" && current.normalize("NFC") !== actual.normalize("NFC")) throw unsafe(path);
      if (exact && !(await readdir(parent)).some(name => name.normalize("NFC") === part.normalize("NFC"))) {
        throw new Error(`Wiki path name does not match the requested path: ${path}`);
      }
    }
    return { file: current, path: vaultPath(relative(root, actual)), info: info! };
  }

  async list(path: string) {
    const directory = path ? (await this.checked(path, "directory"))?.file : await this.canonicalRoot();
    if (!directory) return [];
    const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
      if (missing(error)) return [];
      throw error;
    });
    return entries.flatMap((entry): VaultEntry[] => {
      if (/[\\:\x00-\x1f]/.test(entry.name) || (windows && !windowsSegment(entry.name))) return [];
      if (entry.isDirectory()) return [{ name: entry.name, kind: "directory" }];
      if (entry.isFile()) return [{ name: entry.name, kind: "file" }];
      return [];
    });
  }

  async existingFile(path: string) {
    return (await this.checked(path, "file"))?.path ?? null;
  }

  async readFile(path: string) {
    const checked = await this.checked(path, "file");
    if (!checked) return null;
    try {
      const flags = constants.O_RDONLY | (windows ? 0 : (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      const handle = await open(checked.file, flags);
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
    const parent = await this.directory(directory);
    const lockPath = join(parent.file, ".course-wiki.lock");
    const lock = await open(lockPath, "wx", 0o600).catch(error => {
      if (exists(error)) throw new Error("Course Wiki is busy or a previous write was interrupted");
      throw error;
    });
    return async () => {
      await lock.close();
      const current = await this.directory(directory);
      if (!sameFile(current.info, parent.info)) throw unsafe(directory);
      await unlink(lockPath);
    };
  }

  async stage(path: string, content: Uint8Array) {
    const parts = this.parts(path);
    const name = parts.pop()!;
    const directory = parts.join("/");
    const parent = await this.directory(directory);
    const temporary = join(parent.file, `.course-wiki-${randomUUID()}.tmp`);
    const file = await open(temporary, "wx", 0o600);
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
      await unlink(temporary).catch(() => {});
      throw error;
    }
    const checkStage = async () => {
      const current = await this.directory(directory);
      if (!sameFile(current.info, parent.info)) throw unsafe(directory);
      const staged = await lstat(temporary).catch(error => {
        if (missing(error)) return null;
        throw error;
      });
      if (staged && (!staged.isFile() || !sameFile(staged, info))) throw unsafe(path);
      return staged;
    };
    return {
      publish: async () => {
        await this.checked(path, "file", false, true);
        if (!(await checkStage())) throw unsafe(path);
        // Node uses a replacement rename on Windows too. An open destination can
        // reject it, in which case the existing file must stay in place.
        await rename(temporary, join(dirname(temporary), name));
      },
      discard: async () => {
        if (await checkStage()) await unlink(temporary);
      },
    };
  }

  async removeFile(path: string) {
    const checked = await this.checked(path, "file", false, true);
    if (checked) await unlink(checked.file);
  }
}

// Both sides of bridge discovery hash the same canonical native root.
export const bridgeRoot = (root: string) => windows ? root.toLowerCase() : root;
