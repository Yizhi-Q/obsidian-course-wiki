import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join, resolve, basename } from "node:path";
import { normalize, parseMarkdown, type ParsedMarkdown } from "./markdown-parser.ts";

export const defaultExclusions = [".obsidian", "*assets", "tmp", "output", "Unlinked attachments"];
export const stateName = ".wiki_state.json";
export const removedSourceMarker = "<!-- course-wiki:source-removed -->";
export const roles = ["wiki", "map", "lecture", "quiz", "lab", "revision", "cheatsheet", "other"] as const;
export type Role = typeof roles[number];
export const hash = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
export const indexTitle = (course: string) => `00 - ${course.match(/^[A-Z]+\d+\b/i)?.[0] ?? course} Wiki Index`;
export const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
export const hasOwn = (object: object, key: string) => Object.hasOwn(object, key);

export interface Note {
  path: string;
  course: string;
  role: Role;
  content_hash: string;
  bytes: number;
  parsed: ParsedMarkdown;
}

export interface WikiState {
  version: 1;
  sources: Record<string, string>;
  pages: Record<string, { hash: string; sources: Record<string, string> }>;
}

export const emptyState = (): WikiState => ({ version: 1, sources: {}, pages: {} });
const sha = /^[a-f0-9]{64}$/;
export interface Course {
  course: string;
  notes: Note[];
  state: WikiState;
  state_error?: string;
}

export function safeParts(path: string): string[] {
  const parts = path.split("/");
  if (/[\\:\x00-\x1f]/.test(path) || parts.some(part => !part || part === "." || part === "..")) {
    throw new Error("Invalid vault-relative path");
  }
  return parts;
}

export function classify(path: string, type?: string): Role {
  const [, first] = path.split("/");
  const title = normalize(basename(path).replace(/\.md$/i, ""));
  const parent = normalize(path.split("/").slice(1, -1).join(" ")).replace(/[_-]+/g, " ");
  const declared = normalize(type ?? "");
  if (first === "Wiki" && path.split("/").length > 2) return "wiki";
  if (/^00\s*-.*\b(?:course|vault) map$/.test(title) || declared === "map") return "map";
  if (/cheat[\s_-]*sheet/.test(title) || declared === "cheatsheet") return "cheatsheet";
  if (/\b(?:revision|review|error log|mock exam|sample exam|retest|final practice)\b/.test(`${title} ${parent}`) || declared === "revision") return "revision";
  if (/\bquiz\b/.test(title) || /\bquiz(?:zes)?\b/.test(parent) || declared === "quiz") return "quiz";
  if (/\b(?:week\s*\d+[ _-]*)?labs?\s*(?:\d+|\b)/.test(title) || /\blabs?\b/.test(parent) || declared === "lab") return "lab";
  if (roles.includes(declared as Role) && !["wiki", "map", "other"].includes(declared)) return declared as Role;
  if (/\b(?:lecture|lec|complete workflow|week\s*\d+)\b/.test(title) ||
    /\bweek\s*\d+\b/.test(parent) || ["concept", "overview"].includes(declared)) return "lecture";
  return "other";
}

export class VaultScanner {
  readonly root: string;
  private readonly exclusions: RegExp[];
  private cache = new Map<string, Note>();
  private canonical?: Promise<string>;

  constructor(root: string, exclusions: string[] = []) {
    this.root = resolve(root);
    this.exclusions = [...defaultExclusions, ...exclusions].map(pattern => {
      const escaped = pattern.trim().split("*").map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
      return new RegExp(`^${escaped}$`, "i");
    });
  }

  private excluded(name: string) {
    return name.startsWith(".") || this.exclusions.some(pattern => pattern.test(name));
  }

  canonicalRoot() {
    return this.canonical ??= realpath(this.root);
  }

  async checkedPath(path: string, optional = false) {
    const parts = safeParts(path);
    let current = await this.canonicalRoot();
    for (const [index, part] of parts.entries()) {
      current = join(current, part);
      let info: Stats;
      try {
        info = await lstat(current);
      } catch (error) {
        if (optional && missing(error)) return null;
        throw error;
      }
      if (info.isSymbolicLink() || (index < parts.length - 1 ? !info.isDirectory() : !info.isFile())) {
        throw new Error(`Unsafe vault file: ${path}`);
      }
    }
    return current;
  }

  async readFile(path: string) {
    const file = await this.checkedPath(path, true);
    if (!file) return null;
    try {
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!(await handle.stat()).isFile()) throw new Error(`Unsafe vault file: ${path}`);
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }

  async readState(course: string): Promise<WikiState> {
    if (safeParts(course).length !== 1) throw new Error("Invalid course");
    const raw = await this.readFile(`${course}/Wiki/${stateName}`);
    if (!raw) return emptyState();
    const data = JSON.parse(raw.toString("utf8")) as WikiState;
    const validHashes = (record: unknown) => record && typeof record === "object" && !Array.isArray(record) &&
      Object.values(record).every(value => typeof value === "string" && sha.test(value));
    if (data?.version !== 1 || !validHashes(data.sources) || !data.pages || typeof data.pages !== "object" ||
      Array.isArray(data.pages) || !Object.values(data.pages).every(page => page && sha.test(page.hash) && validHashes(page.sources))) {
      throw new Error(`Invalid Wiki state: ${course}/Wiki/${stateName}`);
    }
    return data;
  }

  async linkablePaths() {
    const walk = async (directory: string, parent: string): Promise<string[]> => {
      const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
        if (missing(error)) return [];
        throw error;
      });
      const paths = await Promise.all(entries.filter(entry => !entry.name.startsWith(".")).map(entry => {
        const path = parent ? `${parent}/${entry.name}` : entry.name;
        if (entry.isDirectory()) return walk(join(directory, entry.name), path);
        return entry.isFile() ? [path] : [];
      }));
      return paths.flat();
    };
    return walk(await this.canonicalRoot(), "");
  }

  private async discover(relative: string, directory: string): Promise<string[]> {
    const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
      if (missing(error)) return [];
      throw error;
    });
    const paths = await Promise.all(entries.map(async entry => {
      if (this.excluded(entry.name)) return [];
      const path = `${relative}/${entry.name}`;
      if (entry.isDirectory()) return this.discover(path, join(directory, entry.name));
      return entry.isFile() && /\.md$/i.test(entry.name) ? [path] : [];
    }));
    return paths.flat();
  }

  async scan() {
    const root = await this.canonicalRoot();
    const entries = await readdir(root, { withFileTypes: true });
    const next = new Map<string, Note>();
    const groups = await Promise.all(entries.filter(entry => entry.isDirectory() && !this.excluded(entry.name)).map(async ({ name: course }) => {
      const paths = await this.discover(course, join(root, course));
      const notes: Note[] = [];
      // Limit concurrent opens for large courses.
      for (let offset = 0; offset < paths.length; offset += 32) {
        const group = await Promise.all(paths.slice(offset, offset + 32).map(async path => {
          const buffer = await this.readFile(path);
          if (!buffer) return null;
          const content_hash = hash(buffer);
          const previous = this.cache.get(path);
          if (previous?.content_hash === content_hash) return previous;
          const parsed = parseMarkdown(buffer.toString("utf8"));
          return { path, course, role: classify(path, parsed.metadata.type), content_hash, bytes: buffer.length, parsed };
        }));
        for (const note of group) {
          if (!note) continue;
          notes.push(note);
          next.set(note.path, note);
        }
      }
      if (!notes.length) return null;
      notes.sort((a, b) => a.path.localeCompare(b.path));
      try {
        return { course, notes, state: await this.readState(course) } satisfies Course;
      } catch (error) {
        return { course, notes, state: emptyState(), state_error: error instanceof Error ? error.message : String(error) } satisfies Course;
      }
    }));
    this.cache = next;
    return groups.filter((course): course is Course => course !== null).sort((a, b) => a.course.localeCompare(b.course));
  }
}

export const isSource = (note: Note) => note.role !== "map" && note.role !== "wiki";

export function stalePages(course: Course) {
  const hashes = new Map(course.notes.map(note => [note.path, note.content_hash]));
  return Object.entries(course.state.pages).filter(([path, page]) =>
    hashes.has(path) && (hashes.get(path) !== page.hash || Object.entries(page.sources).some(([source, value]) => hashes.get(source) !== value))
  ).map(([path]) => path).sort();
}

export function scanChanges(course: Course) {
  const current = new Map(course.notes.filter(isSource).map(note => [note.path, note.content_hash]));
  const previous = course.state.sources;
  return {
    course: course.course,
    added: [...current.keys()].filter(path => !hasOwn(previous, path)),
    modified: [...current].filter(([path, value]) => hasOwn(previous, path) && previous[path] !== value).map(([path]) => path),
    deleted: Object.keys(previous).filter(path => !current.has(path)).sort(),
    unchanged: [...current].filter(([path, value]) => previous[path] === value).map(([path]) => path),
    stale: stalePages(course),
    ...(course.state_error ? { state_error: course.state_error } : {}),
  };
}
