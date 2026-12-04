import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";
import { normalize, parseMarkdown, type WikiLink } from "./markdown-parser.ts";
import { hash, indexTitle, isSource, missing, removedSourceMarker, safeParts, stalePages, stateName, type Course, type Note, type VaultScanner } from "./vault-scanner.ts";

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

  private async directory(parts: string[], create = false) {
    let path = await this.scanner.canonicalRoot();
    for (const [i, part] of parts.entries()) {
      const parent = path;
      path = join(parent, part);
      if (create && i > 0) {
        await mkdir(path).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        });
      }
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Unsafe Wiki directory");
      // Case-insensitive filesystems can resolve "Wiki" to a differently named source directory.
      if (!(await readdir(parent)).some(name => name.normalize("NFC") === part.normalize("NFC"))) {
        throw new Error("Wiki directory name does not match the requested path");
      }
    }
    return path;
  }

  private async stage(parts: string[], content: string | Buffer) {
    const path = await this.directory(parts);
    const temporary = join(path, `.course-wiki-${randomUUID()}.tmp`);
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(content);
      await file.sync();
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    } finally {
      await file.close();
    }
    return temporary;
  }

  private async publish(temp: string, parts: string[], name: string) {
    const parent = await this.directory(parts);
    if (parent !== dirname(temp)) throw new Error("Wiki directory changed during write");
    const existing = await this.scanner.checkedPath([...parts, name].join("/"), true);
    if (existing && !(await readdir(parent)).some(entry => entry.normalize("NFC") === name.normalize("NFC"))) {
      throw new Error("Wiki filename does not match the requested path");
    }
    await rename(temp, join(parent, name));
  }

  async writeWikiPage(course: Course, relativePath: string, content: string, citedSources?: (string | Citation)[]) {
    const parts = safeParts(relativePath);
    if (parts.some(part => part.startsWith(".") || part !== part.trim()) || !/\.md$/i.test(parts.at(-1)!)) {
      throw new Error("Wiki writes require a visible Markdown path relative to Wiki/");
    }
    if (safeParts(course.course).length !== 1) throw new Error("Invalid course");
    if (typeof content !== "string" || Buffer.byteLength(content) > 2_000_000) throw new Error("Wiki pages are limited to 2 MB");
    const base = [course.course, "Wiki"];
    const pageDirectory = [...base, ...parts.slice(0, -1)];
    const fileName = parts.at(-1)!;
    const path = [...base, ...parts].join("/");
    const wiki = await this.directory(base, true);
    const lockPath = join(wiki, ".course-wiki.lock");
    const lock = await open(lockPath, "wx", 0o600).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Course Wiki is busy or a previous write was interrupted");
      throw error;
    });
    const staged: string[] = [];
    try {
      await this.directory(pageDirectory, true);
      const previous = await this.scanner.readFile(path);
      const state = await this.scanner.readState(course.course);
      const stateBefore = JSON.stringify(state);
      const sources = new Map(course.notes.filter(isSource).map(note => [note.path, note]));
      const dependencies = new Map<string, string>(citedSources === undefined ? Object.entries(state.pages[path]?.sources ?? {}) : []);
      for (const citation of citedSources ?? []) {
        const source = typeof citation === "string" ? { path: citation } : citation;
        if (!sources.has(source.path)) throw new Error(`Citation must be an indexed source in this course: ${source.path}`);
        const buffer = await this.scanner.readFile(source.path);
        if (!buffer) throw new Error(`Citation disappeared: ${source.path}`);
        const value = hash(buffer);
        if (value !== (source.content_hash ?? sources.get(source.path)!.content_hash)) throw new Error(`Citation changed. Re-read source: ${source.path}`);
        dependencies.set(source.path, value);
      }
      if (citedSources !== undefined) state.sources = { ...state.sources, ...Object.fromEntries(dependencies) };
      const content_hash = hash(content);
      state.pages[path] = { hash: content_hash, sources: Object.fromEntries(dependencies) };
      if (relativePath === "Coverage.md") {
        for (const stored of Object.keys(state.pages)) {
          if (stored !== path && stored.startsWith(course.course + "/Wiki/") && !(await this.scanner.checkedPath(stored, true))) delete state.pages[stored];
        }
        // Only a Coverage checkpoint retires deletions whose dependent pages have been repaired.
        for (const deleted of Object.keys(state.sources).filter(source => !sources.has(source))) {
          if (!Object.values(state.pages).some(page => Object.hasOwn(page.sources, deleted))) delete state.sources[deleted];
        }
      }
      const result = { path, content_hash, cited_sources: [...dependencies.keys()] };
      if (previous && hash(previous) === content_hash && JSON.stringify(state) === stateBefore) return result;
      const pageTemp = await this.stage(pageDirectory, content);
      staged.push(pageTemp);
      const stateTemp = await this.stage(base, JSON.stringify(state, null, 2) + "\n");
      staged.push(stateTemp);
      await this.publish(pageTemp, pageDirectory, fileName);
      try {
        await this.publish(stateTemp, base, stateName);
      } catch (error) {
        if (previous) {
          const restore = await this.stage(pageDirectory, previous);
          staged.push(restore);
          await this.publish(restore, pageDirectory, fileName);
        } else {
          const written = await this.scanner.checkedPath(path, true);
          if (written) await unlink(written);
        }
        throw error;
      }
      return result;
    } finally {
      try {
        for (const temp of staged) await unlink(temp).catch(error => { if (!missing(error)) throw error; });
      } finally {
        await lock.close();
        await unlink(lockPath);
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
    const text = buffer.toString("utf8");
    if (parseMarkdown(text).links.some(link => !link.embed && [title, `Wiki/${title}`, target].includes(link.target.replace(/\.md$/i, "")))) {
      return { path: map.path, changed: false };
    }
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const content = `${text}${text.endsWith(eol) ? "" : eol}${eol}- [[${target}|Course Wiki]]${eol}`;
    const parts = [course.course];
    const temp = await this.stage(parts, content);
    try {
      const current = await this.scanner.readFile(map.path);
      if (!current || hash(current) !== hash(buffer)) throw new Error("Course Map changed. Retry explicitly.");
      await this.publish(temp, parts, basename(map.path));
    } finally {
      await unlink(temp).catch(error => { if (!missing(error)) throw error; });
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
    const native = rawTarget && this.native?.destination(link, source.path);
    const withoutExt = target.replace(/\.md$/i, "");
    const suffix = /\.md$/i.test(target) ? target : target + ".md";
    const relative = posix.normalize(posix.join(posix.dirname(source.path), suffix));
    const direct = suffix.replace(/^\/+/, "");
    const candidates = this.names.get(normalize(withoutExt)) ?? [];
    let note = native ? this.paths.get(normalize(native)) : undefined;
    let path: string | undefined = native || undefined;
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
      const possible = new Set([posix.normalize(posix.join(posix.dirname(source.path), target)), target.replace(/^\/+/, ""), relative, direct]);
      for (const candidate of possible) {
        try {
          if (await this.scanner.checkedPath(candidate, true)) { path = candidate; break; }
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
      const matches = (await this.available).get(normalize(posix.basename(withoutExt))) ?? [];
      const filtered = target.includes("/") ? matches.filter(item => normalize(item.replace(/\.md$/i, "")).endsWith("/" + normalize(withoutExt))) : matches;
      path = filtered.find(item => item.startsWith(source.course + "/")) ?? filtered[0];
    }
    let parsed = note?.parsed;
    if (path && !parsed && (link.heading || link.block) && /\.md$/i.test(path)) {
      const raw = await this.scanner.readFile(path).catch(() => null);
      if (raw) parsed = parseMarkdown(raw.toString("utf8"));
    }
    const broken = !path || Boolean(parsed && (
      (link.heading && !parsed.headings.some(heading => normalize(heading.title) === normalize(link.heading!))) ||
      (link.block && !parsed.blocks.has(link.block))
    ));
    return { ...link, source: source.path, path: path ?? null, broken };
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
