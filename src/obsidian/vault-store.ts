import { TFile, type DataAdapter, type FileManager, type Vault } from "obsidian";
import { decode, hash } from "../core/bytes.ts";
import { assertPageVersion, pageVersion } from "../core/page-version.ts";
import { dirname, relativePath, rootWikiDirectory, safeParts } from "../core/vault-path.ts";
import type { VaultEntry, VaultStore } from "../core/vault-store.ts";

const locks = new WeakMap<Vault, Set<string>>();

function temporaryName(path: string) {
  const crypto = window.crypto;
  // A random name avoids collisions with other staged files. It is not a credential.
  const suffix = crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `${dirname(path)}/.course-wiki-${suffix}.tmp`;
}

export class ObsidianVaultStore implements VaultStore {
  readonly name: string;
  private readonly adapter: DataAdapter;
  private readonly held: Set<string>;

  constructor(private readonly vault: Vault, private readonly fileManager: FileManager) {
    this.name = vault.getName();
    this.adapter = vault.adapter;
    this.held = locks.get(vault) ?? new Set();
    locks.set(vault, this.held);
  }

  async list(path: string) {
    if (path) {
      path = relativePath(path);
      if ((await this.adapter.stat(path))?.type !== "folder") return [];
    }
    const { files, folders } = await this.adapter.list(path);
    const entry = (kind: VaultEntry["kind"], child: string): VaultEntry[] => {
      try {
        const normalized = relativePath(child);
        if (dirname(normalized) !== path) return [];
        return [{ name: safeParts(normalized).pop()!, kind }];
      } catch { return []; }
    };
    return [...files.flatMap(child => entry("file", child)), ...folders.flatMap(child => entry("directory", child))];
  }

  async existingFile(path: string) {
    path = relativePath(path);
    const stat = await this.adapter.stat(path);
    if (!stat) return null;
    if (stat.type !== "file") throw new Error(`Unsafe vault file: ${path}`);
    return path;
  }

  async readFile(path: string) {
    const file = await this.existingFile(path);
    if (!file) return null;
    try {
      return new Uint8Array(await this.adapter.readBinary(file));
    } catch (error) {
      if (!(await this.adapter.exists(file))) return null;
      throw error;
    }
  }

  private async checkedDirectories(path: string, create = false) {
    const parts = safeParts(path);
    let directory = "";
    for (const [index, part] of parts.entries()) {
      directory = directory ? `${directory}/${part}` : part;
      let stat = await this.adapter.stat(directory);
      if (!stat && create && (index > 0 || part === rootWikiDirectory)) {
        await this.vault.createFolder(directory);
        stat = await this.adapter.stat(directory);
      }
      if (stat?.type !== "folder" || !(await this.adapter.exists(directory, true))) {
        throw new Error(`Unsafe Wiki directory: ${directory}`);
      }
    }
  }

  async ensureDirectory(path: string) {
    await this.checkedDirectories(path, true);
  }

  async lock(directory: string) {
    await this.checkedDirectories(directory);
    if (this.held.has(directory)) throw new Error("Course Wiki is busy");
    this.held.add(directory);
    return async () => { this.held.delete(directory); };
  }

  private async checkedFile(path: string) {
    await this.checkedDirectories(dirname(path));
    const existing = await this.existingFile(path);
    if (existing && !(await this.adapter.exists(path, true))) {
      throw new Error(`Wiki filename does not match the requested path: ${path}`);
    }
    return existing;
  }

  async stage(path: string, content: Uint8Array) {
    path = relativePath(path);
    await this.checkedFile(path);
    const bytes = Uint8Array.from(content).buffer;
    if (/\.md$/i.test(path)) {
      return {
        publish: async (expectedHash?: string | null) => {
          const existing = await this.checkedFile(path);
          if (existing) {
            const file = this.vault.getAbstractFileByPath(path);
            if (!(file instanceof TFile)) throw new Error(`Vault file is not ready: ${path}`);
            if (expectedHash === undefined) await this.vault.modifyBinary(file, bytes);
            else await this.vault.process(file, current => {
              assertPageVersion(path, hash(current), expectedHash);
              return decode(content);
            });
          } else {
            if (expectedHash !== undefined) assertPageVersion(path, null, expectedHash);
            await this.vault.createBinary(path, bytes);
          }
        },
        discard: async () => {},
      };
    }

    // Hidden state is accessed through the adapter. Some mobile adapters refuse
    // rename-over-existing, so keep a backup until the staged state is installed.
    const temporary = temporaryName(path);
    await this.adapter.writeBinary(temporary, bytes);
    return {
      publish: async (expectedHash?: string | null) => {
        const existing = await this.checkedFile(path);
        if (expectedHash !== undefined) assertPageVersion(path, pageVersion(await this.readFile(path)), expectedHash);
        const backup = existing ? temporaryName(path) : undefined;
        if (backup) await this.adapter.rename(path, backup);
        try {
          await this.adapter.rename(temporary, path);
        } catch (error) {
          if (backup) await this.adapter.rename(backup, path);
          throw error;
        }
        if (backup) await this.adapter.remove(backup).catch(() => {});
      },
      discard: async () => {
        if (await this.adapter.exists(temporary)) await this.adapter.remove(temporary);
      },
    };
  }

  async removeFile(path: string, expectedHash?: string) {
    path = relativePath(path);
    if (expectedHash !== undefined) assertPageVersion(path, pageVersion(await this.readFile(path)), expectedHash);
    if (!(await this.checkedFile(path))) return;
    const file = this.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) throw new Error(`Vault file is not ready: ${path}`);
    await this.fileManager.trashFile(file);
  }
}
