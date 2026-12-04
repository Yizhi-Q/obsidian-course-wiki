export interface VaultEntry {
  name: string;
  kind: "file" | "directory";
}

export interface StagedWrite {
  publish(expectedHash?: string | null): Promise<void>;
  discard(): Promise<void>;
}

// Paths are relative to the vault and use "/" (the root listing uses "").
export interface VaultStore {
  readonly name: string;
  list(path: string): Promise<VaultEntry[]>;
  existingFile(path: string): Promise<string | null>;
  readFile(path: string): Promise<Uint8Array | null>;
  ensureDirectory(path: string): Promise<void>;
  lock(directory: string): Promise<() => Promise<void>>;
  stage(path: string, content: Uint8Array): Promise<StagedWrite>;
  removeFile(path: string, expectedHash?: string): Promise<void>;
}
