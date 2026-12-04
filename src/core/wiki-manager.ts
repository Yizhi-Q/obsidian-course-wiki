import { decode, encode, hash } from "./bytes.ts";
import { normalize, normalizeWikiLinkPaths, parseMarkdown, type WikiLink } from "./markdown-parser.ts";
import { basename, relativeLink, relativePath, safeParts, vaultPath, windowsSegment } from "./vault-path.ts";
import { indexTitle, isSource, removedSourceMarker, stalePages, stateName, type Course, type Note, type VaultScanner } from "./vault-scanner.ts";
import type { StagedWrite } from "./vault-store.ts";

export interface Citation {
  path: string;
  content_hash?: string;
}

export interface ResolvedLink extends WikiLink {
  source: string;
  path: string | null;
  broken: boolean;
}

export interface NativeLinks {
  destination: (link: WikiLink, source: string) => string | undefined;
  outgoing: (source: string) => WikiLink[];
}

export class WikiManager {
  private readonly scanner: VaultScanner;

  constructor(scanner: VaultScanner) {
    this.scanner = scanner;
  }

  async writeWikiPage(course: Course, relativePath: string, content: string, citedSources?: (string | Citation)[]) {
    relativePath = safeParts(relativePath).join("/");
    const parts = relativePath.split("/");
    if (parts.some(part => part.startsWith(".") || part !== part.trim() || !windowsSegment(part)) || !/\.md$/i.test(relativePath)) {
      throw new Error("Wiki writes require a visible Markdown path relative to Wiki/");
    }
    if (safeParts(course.course).length !== 1) throw new Error("Invalid course");
    if (typeof content !== "string" || content.length > 2_000_000) throw new Error("Wiki pages are limited to 2 MB");
    const bytes = encode(normalizeWikiLinkPaths(content));
    if (bytes.byteLength > 2_000_000) throw new Error("Wiki pages are limited to 2 MB");
    const store = this.scanner.store;
    const wiki = `${course.course}/Wiki`;
    const path = `${wiki}/${relativePath}`;
    const parent = path.slice(0, path.lastIndexOf("/"));
    const statePath = `${wiki}/${stateName}`;
    await store.ensureDirectory(wiki);
    const unlock = await store.lock(wiki);
    const staged: StagedWrite[] = [];
    try {
      if (parent !== wiki) await store.ensureDirectory(parent);
      const previous = await this.scanner.readFile(path);
      const state = await this.scanner.readState(course.course);
      const previousState = await this.scanner.readFile(statePath);
      const sources = new Map(course.notes.filter(isSource).map(note => [note.path, note]));
      const dependencies = new Map<string, string>(citedSources === undefined ? Object.entries(state.pages[path]?.sources ?? {}) : []);
      for (const citation of citedSources ?? []) {
        const source = typeof citation === "string" ? { path: citation } : citation;
        const path = safeParts(source.path).join("/");
        if (!sources.has(path)) throw new Error(`Citation must be an indexed source in this course: ${path}`);
        const buffer = await this.scanner.readFile(path);
        if (!buffer) throw new Error(`Citation disappeared: ${path}`);
        const value = hash(buffer);
        if (value !== (source.content_hash ?? sources.get(path)!.content_hash)) throw new Error(`Citation changed. Re-read source: ${path}`);
        dependencies.set(path, value);
      }
      if (citedSources !== undefined) state.sources = { ...state.sources, ...Object.fromEntries(dependencies) };
      const content_hash = hash(bytes);
      state.pages[path] = { hash: content_hash, sources: Object.fromEntries(dependencies) };
      if (relativePath === "Coverage.md") {
        for (const stored of Object.keys(state.pages)) {
          if (stored !== path && stored.startsWith(course.course + "/Wiki/") && !(await this.scanner.existingFile(stored))) delete state.pages[stored];
        }
        // Only a Coverage checkpoint retires deletions whose dependent pages have been repaired.
        for (const deleted of Object.keys(state.sources).filter(source => !sources.has(source))) {
          if (!Object.values(state.pages).some(page => Object.hasOwn(page.sources, deleted))) delete state.sources[deleted];
        }
      }
      const result = { path, content_hash, cited_sources: [...dependencies.keys()] };
      const serialized = JSON.stringify(state, null, 2) + "\n";
      if (previous && hash(previous) === content_hash && previousState && decode(previousState) === serialized) return result;
      const pageTemp = await store.stage(path, bytes);
      staged.push(pageTemp);
      const stateTemp = await store.stage(statePath, encode(serialized));
      staged.push(stateTemp);
      await pageTemp.publish();
      try {
        await stateTemp.publish();
      } catch (error) {
        if (previous) {
          const restore = await store.stage(path, previous);
          staged.push(restore);
          await restore.publish();
        } else {
          await store.removeFile(path);
        }
        throw error;
      }
      return result;
    } finally {
      try {
        await Promise.all(staged.map(file => file.discard()));
      } finally {
        await unlock();
      }
    }
  }

  async ensureCourseMapLink(course: Course) {
    const mapNames = [indexTitle(course.course).replace(" Wiki Index", " Course Map") + ".md", `00 - ${course.course} Course Map.md`];
    const map = course.notes.find(note => mapNames.some(name => note.path === `${course.course}/${name}`));
    if (!map) throw new Error("Existing Course Map not found");
    const title = indexTitle(course.course);
    const target = `${course.course}/Wiki/${title}`;
    const buffer = await this.scanner.readFile(map.path);
    if (!buffer) throw new Error("Course Map disappeared");
    const text = decode(buffer);
    if (parseMarkdown(text).links.some(link => !link.embed && [title, `Wiki/${title}`, target].includes(link.target.replace(/\.md$/i, "")))) {
      return { path: map.path, changed: false };
    }
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const content = `${text}${text.endsWith(eol) ? "" : eol}${eol}- [[${target}|Course Wiki]]${eol}`;
    const temp = await this.scanner.store.stage(map.path, encode(content));
    try {
      const current = await this.scanner.readFile(map.path);
      if (!current || hash(current) !== hash(buffer)) throw new Error("Course Map changed. Retry explicitly.");
      await temp.publish();
    } finally {
      await temp.discard();
    }
    return { path: map.path, changed: true };
  }
}

export class LinkIndex {
  private readonly paths = new Map<string, Note>();
  private readonly names = new Map<string, Note[]>();
  private readonly linked = new Map<string, ResolvedLink[]>();
  private readonly inbound = new Map<string, ResolvedLink[]>();

  private readonly scanner: VaultScanner;
  private readonly native?: NativeLinks;
  private available?: Promise<Map<string, string[]>>;

  constructor(notes: Note[], scanner: VaultScanner, native?: NativeLinks) {
    this.scanner = scanner;
    this.native = native;
    for (const note of notes) {
      this.paths.set(normalize(note.path), note);
      const name = normalize(basename(note.path).replace(/\.md$/i, ""));
      const entries = this.names.get(name) ?? [];
      entries.push(note);
      this.names.set(name, entries);
    }
  }

  private async resolve(link: WikiLink, source: Note): Promise<ResolvedLink> {
    const rawTarget = link.target;
    let target = rawTarget;
    try { target = decodeURIComponent(target); } catch { /* A literal percent is valid in a filename. */ }
    target = vaultPath(target);
    const native = rawTarget && this.native?.destination(link, source.path);
    const withoutExt = target.replace(/\.md$/i, "");
    const suffix = /\.md$/i.test(target) ? target : target + ".md";
    const relative = relativeLink(source.path, suffix);
    const direct = suffix.replace(/^\/+/, "");
    const candidates = this.names.get(normalize(withoutExt)) ?? [];
    let note = native ? this.paths.get(normalize(native)) : undefined;
    let path: string | undefined = native ? relativePath(native) : undefined;
    if (!path) {
      note = !target ? source : this.paths.get(normalize(relative)) ?? this.paths.get(normalize(direct));
      if (!note && !withoutExt.includes("/")) {
        note = candidates.find(item => item.course === source.course) ?? candidates[0];
      }
      if (!note && withoutExt.includes("/") && !withoutExt.startsWith(".")) {
        note = [...this.paths.values()].find(item => normalize(item.path).endsWith("/" + normalize(direct)));
      }
      path = note?.path;
    }
    if (!path && target) {
      const possible = new Set([relativeLink(source.path, target), target.replace(/^\/+/, ""), relative, direct]);
      for (const candidate of possible) {
        try {
          path = (await this.scanner.existingFile(candidate)) ?? undefined;
          if (path) break;
        } catch { /* A symlink or unsafe path is not a valid target. */ }
      }
    }
    if (!path && target && !target.startsWith(".") && !target.startsWith("/")) {
      this.available ??= this.scanner.linkablePaths().then(paths => {
        const byName = new Map<string, string[]>();
        for (const file of paths.sort()) {
          const key = normalize(basename(file).replace(/\.md$/i, ""));
          const candidates = byName.get(key) ?? [];
          candidates.push(file);
          byName.set(key, candidates);
        }
        return byName;
      });
      const matches = (await this.available).get(normalize(basename(withoutExt))) ?? [];
      const filtered = target.includes("/") ? matches.filter(item => normalize(item.replace(/\.md$/i, "")).endsWith("/" + normalize(withoutExt))) : matches;
      path = filtered.find(item => item.startsWith(source.course + "/")) ?? filtered[0];
    }
    let parsed = note?.parsed;
    if (path && !parsed && (link.heading || link.block) && /\.md$/i.test(path)) {
      const raw = await this.scanner.readFile(path).catch(() => null);
      if (raw) parsed = parseMarkdown(decode(raw));
    }
    const broken = !path || Boolean(parsed && (
      (link.heading && !parsed.headings.some(heading => normalize(heading.title) === normalize(link.heading!))) ||
      (link.block && !parsed.blocks.has(link.block))
    ));
    return { ...link, target: vaultPath(rawTarget), source: source.path, path: path ?? null, broken };
  }

  async initialize() {
    for (const note of this.paths.values()) {
      const key = (link: WikiLink) => JSON.stringify([link.line, link.embed, link.target, link.heading, link.block]);
      const merged = new Map((this.native?.outgoing(note.path) ?? []).map(link => [key(link), link]));
      for (const link of note.parsed.links) merged.set(key(link), link);
      const outgoing = await Promise.all([...merged.values()].map(link => this.resolve(link, note)));
      this.linked.set(note.path, outgoing);
      for (const link of outgoing) {
        if (!link.path || link.broken) continue;
        const existing = this.inbound.get(link.path) ?? [];
        existing.push(link);
        this.inbound.set(link.path, existing);
      }
    }
    return this;
  }

  related(path: string) {
    path = relativePath(path);
    if (!this.linked.has(path)) throw new Error("Indexed note not found");
    const outgoing = this.linked.get(path)!;
    return {
      path,
      outgoing: outgoing.filter(link => !link.embed),
      backlinks: this.inbound.get(path) ?? [],
      embeds: outgoing.filter(link => link.embed),
    };
  }

  verify(course: Course) {
    const wiki = course.notes.filter(note => note.role === "wiki");
    const prefix = `${course.course}/Wiki/`;
    const index = wiki.find(note => note.path === `${prefix}${indexTitle(course.course)}.md`);
    const reachable = new Set<string>();
    const pending = index ? [index.path] : [];
    while (pending.length) {
      const path = pending.pop()!;
      if (reachable.has(path)) continue;
      reachable.add(path);
      for (const link of this.linked.get(path) ?? []) {
        if (!link.broken && link.path?.startsWith(prefix) && !reachable.has(link.path)) pending.push(link.path);
      }
    }
    const concepts = wiki.filter(note => note !== index && note.path !== `${prefix}Coverage.md` && !note.parsed.lines.includes(removedSourceMarker));
    const covered = new Set<string>();
    for (const note of concepts) {
      for (const link of this.linked.get(note.path) ?? []) {
        if (link.path && !link.broken) covered.add(link.path);
      }
      for (const [path, value] of Object.entries(course.state.pages[note.path]?.sources ?? {})) {
        if (this.paths.get(normalize(path))?.content_hash === value) covered.add(path);
      }
    }
    return {
      course: course.course,
      notes: course.notes.length,
      wiki_pages: wiki.length,
      concept_pages: concepts.length,
      index_path: index?.path ?? null,
      broken_links: wiki.flatMap(note => (this.linked.get(note.path) ?? []).filter(link => link.broken)),
      orphan_pages: concepts.filter(note => !reachable.has(note.path)).map(note => note.path),
      uncovered_lectures: course.notes.filter(note => note.role === "lecture" && !covered.has(note.path)).map(note => note.path),
      uncovered_sources: course.notes.filter(note => isSource(note) && !covered.has(note.path)).map(note => note.path),
      stale_pages: stalePages(course),
      ...(course.state_error ? { state_error: course.state_error } : {}),
    };
  }
}
