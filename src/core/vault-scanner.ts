import { decode, hash } from "./bytes.ts";
import { basename, coursePrefix, relativePath, rootWikiDirectory, vaultRootId, wikiDirectory } from "./vault-path.ts";
import type { VaultStore } from "./vault-store.ts";
import { normalize, parseMarkdown, type ParsedMarkdown } from "./markdown-parser.ts";
import { resolvePageDependencies, type SourceScopes, type StoredScope } from "./citation-scope.ts";

export const defaultExclusions = ["*assets", "tmp", "output", "Unlinked attachments"];
export const stateName = ".wiki_state.json";
export const removedSourceMarker = "<!-- course-wiki:source-removed -->";
export const roles = ["wiki", "map", "lecture", "quiz", "lab", "revision", "cheatsheet", "other"] as const;
export type Role = typeof roles[number];
export const indexTitle = (course: string) => {
  if (course === vaultRootId) return "00 - Vault Wiki Index";
  const name = basename(course);
  return `00 - ${name.match(/^[A-Z]+\d+\b/i)?.[0] ?? name} Wiki Index`;
};

export function normalizeCourseFolders(folders: string[]) {
  return [...new Set(folders.map(folder => {
    const path = folder.trim().replace(/[/\\]+$/, "");
    return path === vaultRootId ? vaultRootId : relativePath(path);
  }))];
}

export const courseDisplayName = (course: string) => course === vaultRootId ? "Vault root" : basename(course) === course ? course :
  `${basename(course)} (${course.slice(0, course.lastIndexOf("/"))})`;

export const within = (path: string, root: string) => path === root || path.startsWith(root + "/");

export interface VaultChange {
  path: string;
  subtree?: boolean;
  removed?: boolean;
}

async function mapLimited<T, U>(items: T[], map: (item: T) => Promise<U>) {
  const result: U[] = [];
  for (let offset = 0; offset < items.length; offset += 32) {
    result.push(...await Promise.all(items.slice(offset, offset + 32).map(map)));
  }
  return result;
}
export const hasOwn = (object: object, key: string) => Object.hasOwn(object, key);

export interface Note {
  path: string;
  course: string;
  role: Role;
  content_hash: string;
  bytes: number;
  parsed: ParsedMarkdown;
}

export interface StoredSection {
  hash: string;
  sources: Record<string, string>;
  source_scopes?: SourceScopes;
}

export interface StoredPage {
  hash: string;
  sources: Record<string, string>;
  source_scopes?: SourceScopes;
  managed_hash?: string;
  compiled_source?: string;
  compiled_source_hash?: string;
  base_sources?: Record<string, string>;
  sections?: Record<string, StoredSection>;
}

export const validSectionId = (id: string) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(id);

export function pageDependencies(page?: StoredPage) {
  return [page?.base_sources ?? page?.sources ?? {}, ...Object.values(page?.sections ?? {}).map(section => section.sources)]
    .flatMap(sources => Object.entries(sources));
}

export interface WikiState {
  version: 1;
  sources: Record<string, string>;
  pages: Record<string, StoredPage>;
}

export const emptyState = (): WikiState => ({ version: 1, sources: {}, pages: {} });
const sha = /^[a-f0-9]{64}$/;
export interface Course {
  course: string;
  display_name: string;
  notes: Note[];
  state: WikiState;
  state_error?: string;
}

export function classify(path: string, type?: string, course?: string): Role {
  path = relativePath(path);
  const root = path.split("/")[0];
  course ??= root === path || root === rootWikiDirectory ? vaultRootId : root;
  path = path.slice(coursePrefix(course).length);
  const [first] = path.split("/");
  const title = normalize(basename(path).replace(/\.md$/i, ""));
  const parent = normalize(path.split("/").slice(0, -1).join(" ")).replace(/[_-]+/g, " ");
  const declared = normalize(type ?? "");
  if (first === "Wiki" && path.includes("/")) return "wiki";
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
  readonly courseFolders: string[];
  private readonly explicit: Set<string>;
  private groups = new Map<string, Map<string, Note>>();
  private states = new Map<string, Pick<Course, "state" | "state_error">>();

  constructor(store: VaultStore, exclusions: string[] = [], configDir?: string, courseFolders: string[] = []) {
    this.store = store;
    this.configDir = configDir ? relativePath(configDir) : undefined;
    this.courseFolders = normalizeCourseFolders(courseFolders).sort((a, b) => b.length - a.length);
    this.explicit = new Set(this.courseFolders);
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
    return this.parseState(course, await this.readFile(`${wikiDirectory(course)}/${stateName}`));
  }

  parseState(course: string, raw: Uint8Array | null): WikiState {
    const wikiPrefix = `${wikiDirectory(course)}/`;
    if (this.courseRootFor(wikiPrefix + stateName) !== course) throw new Error("Invalid course");
    if (!raw) return emptyState();
    const data = JSON.parse(decode(raw)) as WikiState;
    const validHashes = (record: unknown) => record && typeof record === "object" && !Array.isArray(record) &&
      Object.values(record).every(value => typeof value === "string" && sha.test(value));
    const validScope = (item: unknown): item is StoredScope => {
      if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).length !== 3) return false;
      const scope = item as StoredScope;
      return (scope.kind === "heading" || scope.kind === "table") &&
        typeof scope.anchor_hash === "string" && sha.test(scope.anchor_hash) &&
        typeof scope.range_hash === "string" && sha.test(scope.range_hash);
    };
    const validScopes = (scopes: unknown): scopes is SourceScopes => {
      if (!scopes || typeof scopes !== "object" || Array.isArray(scopes)) return false;
      let total = 0;
      for (const entries of Object.values(scopes as Record<string, unknown>)) {
        if (!Array.isArray(entries) || !entries.length || entries.length > 500) return false;
        const seen = new Set<string>();
        for (const item of entries) {
          if (!validScope(item)) return false;
          const key = `${item.kind}:${item.anchor_hash}`;
          if (seen.has(key)) return false;
          seen.add(key);
          if (++total > 500) return false;
        }
      }
      return true;
    };
    const validSections = (sections: StoredPage["sections"]) => sections && typeof sections === "object" && !Array.isArray(sections) &&
      Object.entries(sections).every(([id, section]) => validSectionId(id) && section && typeof section.hash === "string" &&
        sha.test(section.hash) && validHashes(section.sources) &&
        (section.source_scopes === undefined || validScopes(section.source_scopes)));
    if (data?.version !== 1 || !validHashes(data.sources) || !data.pages || typeof data.pages !== "object" ||
      Array.isArray(data.pages) || !Object.values(data.pages).every(page => page && typeof page.hash === "string" && sha.test(page.hash) && validHashes(page.sources) &&
        (page.source_scopes === undefined || validScopes(page.source_scopes)) &&
        (page.managed_hash === undefined || (typeof page.managed_hash === "string" && sha.test(page.managed_hash))) &&
        (page.compiled_source === undefined || (typeof page.compiled_source === "string" && Boolean(page.compiled_source))) &&
        (page.compiled_source_hash === undefined || (typeof page.compiled_source_hash === "string" && sha.test(page.compiled_source_hash) && page.compiled_source !== undefined)) &&
        (page.sections === undefined ? page.base_sources === undefined : validSections(page.sections) && validHashes(page.base_sources)))) {
      throw new Error(`Invalid Wiki state: ${wikiPrefix}${stateName}`);
    }
    const normalizeKeys = <T>(entries: Record<string, T>, prefix: string, value: (item: T) => T) => {
      const normalized = new Map<string, T>();
      for (const [key, item] of Object.entries(entries)) {
        const path = relativePath(key);
        if (!path.startsWith(prefix) || this.courseRootFor(path) !== course || !/\.md$/i.test(path) || normalized.has(path)) {
          throw new Error(`Invalid Wiki state path: ${path}`);
        }
        normalized.set(path, value(item));
      }
      return Object.fromEntries(normalized);
    };
    const sources = (entries: WikiState["sources"]) => normalizeKeys(entries, coursePrefix(course), value => value);
    const scopes = (entries: SourceScopes, ownerSources: Record<string, string>) => {
      const normalized = normalizeKeys(entries, coursePrefix(course), items => items.map(item => ({ ...item })));
      for (const key of Object.keys(normalized)) {
        if (!hasOwn(ownerSources, key)) throw new Error(`Invalid Wiki state scope source: ${key}`);
      }
      return normalized;
    };
    return {
      version: 1,
      sources: sources(data.sources),
      pages: normalizeKeys(data.pages, wikiPrefix, page => {
        const normalizedSources = sources(page.sources);
        const normalizedBase = page.sections ? sources(page.base_sources!) : normalizedSources;
        const normalizedPageScopes = page.source_scopes ? scopes(page.source_scopes, normalizedBase) : undefined;
        const { source_scopes: _dropPageScopes, ...pageRest } = page;
        return {
          ...pageRest,
          sources: normalizedSources,
          ...(normalizedPageScopes && Object.keys(normalizedPageScopes).length ? { source_scopes: normalizedPageScopes } : {}),
          ...(page.compiled_source ? { compiled_source: Object.keys(sources({ [page.compiled_source]: page.hash }))[0] } : {}),
          ...(page.sections ? {
            base_sources: normalizedBase,
            sections: Object.fromEntries(Object.entries(page.sections).map(([id, section]) => {
              const sectionSources = sources(section.sources);
              const sectionScopes = section.source_scopes ? scopes(section.source_scopes, sectionSources) : undefined;
              const { source_scopes: _drop, ...rest } = section;
              return [id, {
                ...rest,
                sources: sectionSources,
                ...(sectionScopes && Object.keys(sectionScopes).length ? { source_scopes: sectionScopes } : {}),
              }];
            })),
          } : {}),
        };
      }),
    };
  }

  async linkablePaths(directory = "") {
    // Headless bare-name resolution is a fallback after exact, relative and indexed paths.
    const pending = [directory];
    const paths: string[] = [];
    let remaining = 10_000;
    while (remaining > 0 && pending.length) {
      const parent = pending.pop()!;
      for (const entry of (await this.store.list(parent)).slice(0, remaining)) {
        remaining--;
        const path = parent ? `${parent}/${entry.name}` : entry.name;
        if (entry.name.startsWith(".") || path === this.configDir) continue;
        if (entry.kind === "directory") pending.push(path);
        else paths.push(path);
      }
    }
    return paths;
  }

  private courseRootFor(path: string) {
    const separator = path.indexOf("/");
    if ((!this.explicit.size || this.explicit.has(vaultRootId)) &&
        (separator < 0 || path.startsWith(`${rootWikiDirectory}/`))) return vaultRootId;
    if (this.explicit.size) return this.courseFolders.find(root => root !== vaultRootId && path.startsWith(coursePrefix(root)));
    return path.slice(0, separator);
  }

  courseFor(path: string) {
    if (this.configDir && within(path, this.configDir)) return undefined;
    const course = this.courseRootFor(path);
    if (!course || (course !== vaultRootId && (course.split("/").some(part => part.startsWith(".")) ||
      (!this.explicit.size && this.excluded(course))))) return undefined;
    const relative = path.slice(coursePrefix(course).length).split("/");
    return relative.slice(0, -1).some(part => this.excluded(part)) ? undefined : course;
  }

  indexesMarkdown(path: string) {
    return /\.md$/i.test(path) && !this.excluded(basename(path)) ? this.courseFor(path) : undefined;
  }

  private async discover(directory: string, course: string): Promise<string[]> {
    if (this.configDir && within(directory, this.configDir)) return [];
    const entries = await this.store.list(directory);
    const paths = await Promise.all(entries.map(async ({ name, kind }) => {
      const path = directory ? `${directory}/${name}` : name;
      if (kind === "file") return this.indexesMarkdown(path) === course ? [path] : [];
      return this.courseFor(`${path}/note.md`) === course ? this.discover(path, course) : [];
    }));
    return paths.flat();
  }

  private async readNote(path: string, course: string, previous?: Note) {
    const buffer = await this.readFile(path);
    if (!buffer) return null;
    const content_hash = hash(buffer);
    if (previous?.content_hash === content_hash) return previous;
    const parsed = parseMarkdown(decode(buffer));
    return { path, course, content_hash, role: classify(path, parsed.metadata.type, course), bytes: buffer.length, parsed };
  }

  private async loadState(course: string): Promise<Pick<Course, "state" | "state_error">> {
    try {
      return { state: await this.readState(course) };
    } catch (error) {
      return { state: emptyState(), state_error: error instanceof Error ? error.message : String(error) };
    }
  }

  private snapshot(course: string): Course | null {
    const notes = [...(this.groups.get(course)?.values() ?? [])].sort((a, b) => a.path.localeCompare(b.path));
    if (!notes.length && !this.explicit.has(course)) return null;
    return { course, display_name: courseDisplayName(course),
      notes, ...this.states.get(course) ?? { state: emptyState() } };
  }

  async scan() {
    const roots = this.explicit.size ? this.courseFolders : [vaultRootId, ...(await this.store.list("")).filter(entry =>
      entry.kind === "directory" && entry.name !== rootWikiDirectory && entry.name !== this.configDir &&
      !this.excluded(entry.name)).map(entry => entry.name)];
    const paths = (await Promise.all(roots.map(async course =>
      (await this.discover(course === vaultRootId ? "" : course, course)).map(path => ({ course, path }))))).flat();
    const notes = await mapLimited(paths, ({ course, path }) => this.readNote(path, course, this.groups.get(course)?.get(path)));
    const groups = new Map(roots.map(course => [course, new Map<string, Note>()]));
    for (const note of notes) if (note) groups.get(note.course)!.set(note.path, note);
    const active = roots.filter(course => this.explicit.has(course) || groups.get(course)!.size);
    const states = await mapLimited(active, course => this.loadState(course));
    this.groups = groups;
    this.states = new Map(active.map((course, index) => [course, states[index]]));
    return active.map(course => this.snapshot(course)).filter((course): course is Course => course !== null);
  }

  async update(changes: VaultChange[]) {
    const affected = new Set<string>();
    const states = new Set<string>();
    const reads = new Map<string, string>();
    const removals = new Map<string, string>();
    for (const { path: raw, subtree, removed } of changes) {
      const path = relativePath(raw);
      if (subtree) {
        for (const file of reads.keys()) if (within(file, path)) reads.delete(file);
        for (const [course, notes] of this.groups) {
          if (!within(path, wikiDirectory(course)) && !within(path, course) && !within(course, path)) continue;
          for (const file of notes.keys()) if (within(file, path)) removals.set(file, course);
          if (within(wikiDirectory(course), path)) states.add(course);
        }
        if (!removed) {
          const owner = this.courseFor(path + "/note.md");
          const roots = new Set([...this.courseFolders.filter(root => within(root, path)), ...(owner ? [owner] : [])]);
          for (const course of roots) {
            const directory = within(course, path) ? course : path;
            for (const file of await this.discover(directory, course)) reads.set(file, course);
            if (within(wikiDirectory(course), path)) states.add(course);
          }
        }
        continue;
      }
      const course = this.courseFor(path);
      if (!course) continue;
      if (path === `${wikiDirectory(course)}/${stateName}`) states.add(course);
      else if (this.indexesMarkdown(path)) {
        if (removed) {
          reads.delete(path);
          removals.set(path, course);
        } else reads.set(path, course);
      }
    }
    for (const course of reads.values()) if (!this.states.has(course)) states.add(course);
    const results = await mapLimited([...reads], async ([path, course]) => ({
      path, course, note: await this.readNote(path, course, this.groups.get(course)?.get(path)),
    }));
    const stateResults = await mapLimited([...states], async course => [course, await this.loadState(course)] as const);
    const updated: Note[] = [];
    const deleted: string[] = [];
    for (const [path, course] of removals) {
      if (reads.has(path) || !this.groups.get(course)?.delete(path)) continue;
      deleted.push(path);
      affected.add(course);
    }
    for (const { path, course, note } of results) {
      const group = this.groups.get(course) ?? new Map<string, Note>();
      const previous = group.get(path);
      if (note === previous || (!note && !previous)) continue;
      if (note) {
        group.set(path, note);
        updated.push(note);
      } else {
        group.delete(path);
        deleted.push(path);
      }
      this.groups.set(course, group);
      affected.add(course);
    }
    for (const [course, state] of stateResults) {
      this.states.set(course, state);
      affected.add(course);
    }
    return { courses: new Map([...affected].map(course => [course, this.snapshot(course)])), updated, deleted };
  }
}

export const isSource = (note: Note) => note.role !== "map" && note.role !== "wiki";

export function pageChanges(course: Course) {
  const hashes = new Map(course.notes.map(note => [note.path, note.content_hash]));
  const sourceNotes = new Map(course.notes.filter(isSource).map(note => [note.path, note]));
  const source_changed: string[] = [];
  const page_edited: string[] = [];
  for (const [path, page] of Object.entries(course.state.pages)) {
    const current = hashes.get(path);
    if (!current) continue;
    if (current !== page.hash) page_edited.push(path);
    if (resolvePageDependencies(course, page, sourceNotes).some(dep => dep.status !== "current") ||
      Boolean(page.compiled_source && page.compiled_source_hash && sourceNotes.get(page.compiled_source)?.content_hash !== page.compiled_source_hash)) {
      source_changed.push(path);
    }
  }
  return { source_changed: source_changed.sort(), page_edited: page_edited.sort() };
}

export function stalePages(course: Course, { source_changed, page_edited } = pageChanges(course)) {
  return [...new Set([...source_changed, ...page_edited])].sort();
}

export function scanChanges(course: Course) {
  const current = new Map(course.notes.filter(isSource).map(note => [note.path, note.content_hash]));
  const previous = course.state.sources;
  const pages = pageChanges(course);
  return {
    course: course.course,
    added: [...current.keys()].filter(path => !hasOwn(previous, path)),
    modified: [...current].filter(([path, value]) => hasOwn(previous, path) && previous[path] !== value).map(([path]) => path),
    deleted: Object.keys(previous).filter(path => !current.has(path)).sort(),
    unchanged: [...current].filter(([path, value]) => previous[path] === value).map(([path]) => path),
    ...pages,
    stale: stalePages(course, pages),
    ...(course.state_error ? { state_error: course.state_error } : {}),
  };
}
