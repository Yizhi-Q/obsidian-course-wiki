import { decode, hash } from "./bytes.ts";
import { basename, relativePath, safeParts } from "./vault-path.ts";
import type { VaultStore } from "./vault-store.ts";
import { normalize, parseMarkdown, type ParsedMarkdown } from "./markdown-parser.ts";

export const defaultExclusions = ["*assets", "tmp", "output", "Unlinked attachments"];
export const stateName = ".wiki_state.json";
export const removedSourceMarker = "<!-- course-wiki:source-removed -->";
export const roles = ["wiki", "map", "lecture", "quiz", "lab", "revision", "cheatsheet", "other"] as const;
export type Role = typeof roles[number];
export const indexTitle = (course: string) => `00 - ${course.match(/^[A-Z]+\d+\b/i)?.[0] ?? course} Wiki Index`;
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

export function classify(path: string, type?: string): Role {
  path = relativePath(path);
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
  readonly store: VaultStore;
  private readonly exclusions: RegExp[];
  private readonly configDir?: string;
  private cache = new Map<string, Note>();

  constructor(store: VaultStore, exclusions: string[] = [], configDir?: string) {
    this.store = store;
    this.configDir = configDir ? relativePath(configDir) : undefined;
    this.exclusions = [...defaultExclusions, ...exclusions].map(pattern => {
      const escaped = pattern.trim().split("*").map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
      return new RegExp(`^${escaped}$`, "i");
    });
  }

  private excluded(name: string) {
    return name.startsWith(".") || this.exclusions.some(pattern => pattern.test(name));
  }

  existingFile(path: string) {
    return this.store.existingFile(relativePath(path));
  }

  readFile(path: string) {
    return this.store.readFile(relativePath(path));
  }

  async readState(course: string): Promise<WikiState> {
    if (safeParts(course).length !== 1) throw new Error("Invalid course");
    const raw = await this.readFile(`${course}/Wiki/${stateName}`);
    if (!raw) return emptyState();
    const data = JSON.parse(decode(raw)) as WikiState;
    const validHashes = (record: unknown) => record && typeof record === "object" && !Array.isArray(record) &&
      Object.values(record).every(value => typeof value === "string" && sha.test(value));
    if (data?.version !== 1 || !validHashes(data.sources) || !data.pages || typeof data.pages !== "object" ||
      Array.isArray(data.pages) || !Object.values(data.pages).every(page => page && typeof page.hash === "string" && sha.test(page.hash) && validHashes(page.sources))) {
      throw new Error(`Invalid Wiki state: ${course}/Wiki/${stateName}`);
    }
    const normalizeKeys = <T>(entries: Record<string, T>, prefix: string, value: (item: T) => T) => {
      const normalized = new Map<string, T>();
      for (const [key, item] of Object.entries(entries)) {
        const path = relativePath(key);
        if (!path.startsWith(prefix) || !/\.md$/i.test(path) || normalized.has(path)) {
          throw new Error(`Invalid Wiki state path: ${path}`);
        }
        normalized.set(path, value(item));
      }
      return Object.fromEntries(normalized);
    };
    const sources = (entries: WikiState["sources"]) => normalizeKeys(entries, course + "/", value => value);
    return {
      version: 1,
      sources: sources(data.sources),
      pages: normalizeKeys(data.pages, course + "/Wiki/", page => ({ hash: page.hash, sources: sources(page.sources) })),
    };
  }

  async linkablePaths() {
    const walk = async (parent: string): Promise<string[]> => {
      const entries = await this.store.list(parent);
      const paths = await Promise.all(entries.filter(entry => !entry.name.startsWith(".")).map(async entry => {
        const path = parent ? `${parent}/${entry.name}` : entry.name;
        if (path === this.configDir) return [];
        return entry.kind === "directory" ? walk(path) : [path];
      }));
      return paths.flat();
    };
    return walk("");
  }

  private async discover(relative: string): Promise<string[]> {
    const entries = await this.store.list(relative);
    const paths = await Promise.all(entries.map(async entry => {
      const path = `${relative}/${entry.name}`;
      if (path === this.configDir || this.excluded(entry.name)) return [];
      if (entry.kind === "directory") return this.discover(path);
      return /\.md$/i.test(entry.name) ? [path] : [];
    }));
    return paths.flat();
  }

  async scan() {
    const entries = await this.store.list("");
    const next = new Map<string, Note>();
    const groups = await Promise.all(entries.filter(entry =>
      entry.kind === "directory" && entry.name !== this.configDir && !this.excluded(entry.name),
    ).map(async ({ name: course }) => {
      const paths = await this.discover(course);
      const notes: Note[] = [];
      // Limit concurrent opens for large courses.
      for (let offset = 0; offset < paths.length; offset += 32) {
        const group = await Promise.all(paths.slice(offset, offset + 32).map(async path => {
          const buffer = await this.readFile(path);
          if (!buffer) return null;
          const content_hash = hash(buffer);
          const previous = this.cache.get(path);
          if (previous?.content_hash === content_hash) return previous;
          const parsed = parseMarkdown(decode(buffer));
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
