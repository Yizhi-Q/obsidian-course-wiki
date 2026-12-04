import { assertPageVersion, pageVersion } from "./page-version.ts";
import { decode, encode, hash } from "./bytes.ts";
import { normalize, normalizeWikiLinkPaths, parseMarkdown, type WikiLink } from "./markdown-parser.ts";
import { basename, relativeLink, relativePath, safeParts, vaultPath, windowsSegment } from "./vault-path.ts";
import { indexTitle, isSource, removedSourceMarker, pageChanges, pageDependencies, stalePages, stateName, validSectionId, within, type VaultChange, type Course, type Note, type VaultScanner } from "./vault-scanner.ts";
import type { StagedWrite } from "./vault-store.ts";

export interface WriteOptions {
  preserveContent?: boolean;
  managedHash?: string;
  compiledSource?: string | null;
  compiledSourceHash?: string | null;
  mergeCitations?: boolean;
  dropCitations?: string[];
  section_id?: string;
  section_title?: string;
}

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

function managedSections(text: string) {
  const sections = new Map<string, { start: number; end: number }>();
  let open: { id: string; start: number } | undefined;
  for (const marker of text.matchAll(/^<!-- course-wiki:section-(start|end) (\S+) -->(?=\r?$)/gm)) {
    const [, kind, id] = marker;
    if (!validSectionId(id)) throw new Error("Invalid managed section marker");
    if (kind === "start" && !open && !sections.has(id)) open = { id, start: marker.index };
    else if (kind === "end" && open?.id === id) {
      sections.set(id, { start: open.start, end: marker.index + marker[0].length });
      open = undefined;
    } else throw new Error("Managed section markers need manual review");
  }
  if (open) throw new Error("Managed section markers need manual review");
  return sections;
}

function sectionBody(id: string, text: string, title?: string) {
  if (/^<!-- course-wiki:(?:section-|start -->|end -->)/m.test(text)) throw new Error("Content contains reserved managed block markers");
  if (title !== undefined && (!title.trim() || title.length > 200 || /[\r\n]/.test(title))) throw new Error("Invalid section_title");
  return [`<!-- course-wiki:section-start ${id} -->`, ...(title ? [`## ${title}`, ""] : []), text, `<!-- course-wiki:section-end ${id} -->`].join("\n");
}

export class WikiManager {
  private readonly scanner: VaultScanner;

  constructor(scanner: VaultScanner) {
    this.scanner = scanner;
  }

  async writePage(course: Course, relativePath: string, content: string, citedSources?: (string | Citation)[], expectedPageHash?: string | null, options?: WriteOptions) {
    relativePath = safeParts(relativePath).join("/");
    const parts = relativePath.split("/");
    if (parts.some(part => part.startsWith(".") || part !== part.trim() || !windowsSegment(part)) || !/\.md$/i.test(relativePath)) {
      throw new Error("Wiki writes require a visible Markdown path relative to Wiki/");
    }
    if (typeof content !== "string" || content.length > 2_000_000) throw new Error("Wiki pages are limited to 2 MB");
    const id = options?.section_id;
    if (id !== undefined && (!validSectionId(id) || expectedPageHash === undefined)) {
      throw new Error("Managed sections require a valid section_id and expected_page_hash (or null for a new page)");
    }
    if (id === undefined && options?.section_title !== undefined) throw new Error("section_title requires section_id");
    const nextContent = options?.preserveContent ? content : normalizeWikiLinkPaths(content);
    const store = this.scanner.store;
    const wiki = `${course.course}/Wiki`;
    const path = `${wiki}/${relativePath}`;
    if (this.scanner.courseFor(path) !== course.course) throw new Error("Wiki path is outside this course");
    const parent = path.slice(0, path.lastIndexOf("/"));
    const statePath = `${wiki}/${stateName}`;
    await store.ensureDirectory(wiki);
    const unlock = await store.lock(wiki);
    const staged: StagedWrite[] = [];
    try {
      if (parent !== wiki) await store.ensureDirectory(parent);
      const previous = await this.scanner.readFile(path);
      const previousHash = pageVersion(previous);
      if (expectedPageHash !== undefined) assertPageVersion(path, previousHash, expectedPageHash || null);
      const previousState = await this.scanner.readFile(statePath);
      const state = this.scanner.parseState(course.course, previousState);
      const stored = previous ? state.pages[path] : undefined;
      const text = previous ? decode(previous) : "";
      const sections = new Map(Object.entries(stored?.sections ?? {}));
      const base = stored?.base_sources ?? stored?.sources ?? {};
      let updated = nextContent;
      let blockHash: string | undefined;
      if (id !== undefined) {
        const range = managedSections(text).get(id);
        if ((range && hash(text.slice(range.start, range.end)) !== sections.get(id)?.hash) || (!range && previous && sections.has(id))) {
          throw new Error(`Manual review required for section ${id}. Its markers or content have changed.`);
        }
        const eol = text.includes("\r\n") ? "\r\n" : "\n";
        const body = sectionBody(id, nextContent, options?.section_title).replace(/\r\n?|\n/g, eol);
        blockHash = hash(body);
        updated = range ? text.slice(0, range.start) + body + text.slice(range.end) :
          text + (text ? text.endsWith(eol) ? eol : eol + eol : "") + body + eol;
      } else if (sections.size) {
        const before = managedSections(text);
        const after = managedSections(updated);
        for (const sectionId of sections.keys()) {
          const oldRange = before.get(sectionId);
          const newRange = after.get(sectionId);
          if (!oldRange || !newRange || text.slice(oldRange.start, oldRange.end) !== updated.slice(newRange.start, newRange.end)) {
            throw new Error(`Write section ${sectionId} with section_id to preserve its dependencies`);
          }
        }
      }
      const bytes = encode(updated);
      if (bytes.byteLength > 2_000_000) throw new Error("Wiki pages are limited to 2 MB");
      const sources = new Map(course.notes.filter(isSource).map(note => [note.path, note]));
      const existingDependencies = id === undefined ? base : sections.get(id)?.sources ?? {};
      const keepExisting = citedSources === undefined || Boolean(options?.mergeCitations);
      const dependencies = new Map<string, string>(keepExisting ? Object.entries(existingDependencies) : []);
      for (const dropped of options?.dropCitations ?? []) dependencies.delete(dropped);
      const verifiedCitations = new Map<string, string>();
      for (const citation of citedSources ?? []) {
        const source = typeof citation === "string" ? { path: citation } : citation;
        const path = safeParts(source.path).join("/");
        if (!sources.has(path)) throw new Error(`Citation must be an indexed source in this course: ${path}`);
        const buffer = await this.scanner.readFile(path);
        if (!buffer) throw new Error(`Citation disappeared: ${path}`);
        const value = hash(buffer);
        if (value !== (source.content_hash ?? sources.get(path)!.content_hash)) throw new Error(`Citation changed. Re-read source: ${path}`);
        dependencies.set(path, value);
        verifiedCitations.set(path, value);
      }
      if (citedSources !== undefined) state.sources = { ...state.sources, ...Object.fromEntries(verifiedCitations) };
      const content_hash = hash(bytes);
      const managed_hash = options?.managedHash ?? stored?.managed_hash;
      const compiled_source = options?.compiledSource === null ? undefined : (options?.compiledSource ?? stored?.compiled_source);
      const compiled_source_hash = options?.compiledSourceHash === null ? undefined : (options?.compiledSourceHash ?? stored?.compiled_source_hash);
      const nextBase = id === undefined ? Object.fromEntries(dependencies) : base;
      if (id !== undefined) sections.set(id, { hash: blockHash!, sources: Object.fromEntries(dependencies) });
      state.pages[path] = {
        hash: content_hash, sources: Object.fromEntries([...Object.entries(nextBase), ...[...sections.values()].flatMap(section => Object.entries(section.sources))]),
        ...(managed_hash ? { managed_hash } : {}),
        ...(compiled_source ? { compiled_source } : {}),
        ...(compiled_source && compiled_source_hash ? { compiled_source_hash } : {}),
        ...(sections.size ? { base_sources: nextBase, sections: Object.fromEntries(sections) } : {}),
      };
      if (relativePath === "Coverage.md") {
        for (const stored of Object.keys(state.pages)) {
          if (stored !== path && stored.startsWith(course.course + "/Wiki/") && !(await this.scanner.existingFile(stored))) delete state.pages[stored];
        }
        // Only a Coverage checkpoint retires deletions whose dependent pages have been repaired.
        for (const deleted of Object.keys(state.sources).filter(source => !sources.has(source))) {
          if (!Object.values(state.pages).some(page => Object.hasOwn(page.sources, deleted))) delete state.sources[deleted];
        }
      }
      const result = { path, content_hash, cited_sources: [...dependencies.keys()], ...(id === undefined ? {} : { section_id: id }) };
      const serialized = JSON.stringify(state, null, 2) + "\n";
      if (previousHash === content_hash && previousState && decode(previousState) === serialized) {
        assertPageVersion(path, pageVersion(await this.scanner.readFile(path)), previousHash);
        return result;
      }
      const pageTemp = await store.stage(path, bytes);
      staged.push(pageTemp);
      const stateTemp = await store.stage(statePath, encode(serialized));
      staged.push(stateTemp);
      for (const [source, expected] of verifiedCitations) {
        if (pageVersion(await this.scanner.readFile(source)) !== expected) throw new Error(`Citation changed. Re-read source: ${source}`);
      }
      assertPageVersion(path, pageVersion(await this.scanner.readFile(path)), previousHash);
      await pageTemp.publish(previousHash);
      try {
        await stateTemp.publish(pageVersion(previousState));
      } catch (error) {
        // Leave concurrent manual edits intact even when the state write fails.
        assertPageVersion(path, pageVersion(await this.scanner.readFile(path)), content_hash);
        if (previous) {
          const restore = await store.stage(path, previous);
          staged.push(restore);
          await restore.publish(content_hash);
        } else {
          await store.removeFile(path, content_hash);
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
    const mapNames = [indexTitle(course.course).replace(" Wiki Index", " Course Map") + ".md", `00 - ${basename(course.course)} Course Map.md`];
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
      await temp.publish(hash(buffer));
    } finally {
      await temp.discard();
    }
    return { path: map.path, changed: true };
  }
}

export class LinkIndex {
  private readonly paths = new Map<string, Note>();
  private readonly names = new Map<string, Note[]>();
  private readonly linked = new Map<string, Promise<ResolvedLink[]>>();
  private readonly watched = new Map<string, Set<string>>();
  private readonly keys = new Map<string, Set<string>>();

  private readonly scanner: VaultScanner;
  private readonly native?: NativeLinks;
  private available?: Promise<Map<string, string[]>>;

  constructor(notes: Note[], scanner: VaultScanner, native?: NativeLinks) {
    this.scanner = scanner;
    this.native = native;
    for (const note of notes) this.add(note);
  }

  private name(path: string) {
    return normalize(basename(path).replace(/\.md$/i, ""));
  }

  private add(note: Note) {
    this.paths.set(normalize(note.path), note);
    const name = this.name(note.path);
    const entries = this.names.get(name) ?? [];
    entries.push(note);
    entries.sort((a, b) => a.path.localeCompare(b.path));
    this.names.set(name, entries);
  }

  private forget(path: string) {
    this.linked.delete(path);
    for (const key of this.keys.get(path) ?? []) {
      const watchers = this.watched.get(key);
      watchers?.delete(path);
      if (!watchers?.size) this.watched.delete(key);
    }
    this.keys.delete(path);
  }

  invalidate(paths: string[]) {
    const invalid = new Set(paths);
    for (const path of paths) {
      for (const watcher of this.watched.get(this.name(path)) ?? []) invalid.add(watcher);
    }
    const affected = new Set<string>();
    for (const path of invalid) {
      this.forget(path);
      const course = this.paths.get(normalize(path))?.course;
      if (course) affected.add(course);
    }
    return affected;
  }

  update(notes: Note[], deleted: string[], changes: VaultChange[]) {
    const paths = [...deleted, ...notes.map(note => note.path)];
    const affected = this.invalidate([...paths, ...changes.filter(change => !change.subtree).map(change => change.path)]);
    for (const path of paths) {
      const normalized = normalize(path);
      this.paths.delete(normalized);
      const name = this.name(path);
      const entries = this.names.get(name)?.filter(note => note.path !== path);
      if (entries?.length) this.names.set(name, entries);
      else this.names.delete(name);
    }
    for (const note of notes) this.add(note);
    if (this.available) {
      const previous = this.available;
      this.available = previous.then(async index => {
        const changed: string[] = [];
        for (const { path, subtree, removed } of changes) {
          if (subtree) {
            for (const [key, files] of index) {
              const remaining = files.filter(file => !within(file, path));
              changed.push(...files.filter(file => within(file, path)));
              if (remaining.length) index.set(key, remaining);
              else index.delete(key);
            }
            if (!removed) {
              for (const file of await this.scanner.linkablePaths(path)) {
                const key = this.name(file);
                index.set(key, [...index.get(key) ?? [], file].sort());
                changed.push(file);
              }
            }
          } else if (!basename(path).startsWith(".")) {
            const key = this.name(path);
            const files = (index.get(key) ?? []).filter(file => file !== path);
            if (!removed) files.push(path);
            if (files.length) index.set(key, files.sort());
            else index.delete(key);
          }
        }
        for (const course of this.invalidate(changed)) affected.add(course);
        return index;
      });
      return this.available.then(() => affected);
    }
    return Promise.resolve(affected);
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
    if (!this.native && !path && target && !target.startsWith(".") && !target.startsWith("/")) {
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

  private outgoing(note: Note) {
    const previous = this.linked.get(note.path);
    if (previous) return previous;
    const key = (link: WikiLink) => JSON.stringify([link.line, link.embed, link.target, link.heading, link.block]);
    const merged = new Map((this.native?.outgoing(note.path) ?? []).map(link => [key(link), link]));
    for (const link of note.parsed.links) merged.set(key(link), link);
    const outgoing = Promise.all([...merged.values()].map(link => this.resolve(link, note))).then(links => {
      if (this.linked.get(note.path) !== outgoing) return links;
      const keys = new Set(links.flatMap(link => [link.target, link.path ?? ""].filter(Boolean).map(path => this.name(path))));
      this.keys.set(note.path, keys);
      for (const key of keys) {
        const paths = this.watched.get(key) ?? new Set();
        paths.add(note.path);
        this.watched.set(key, paths);
      }
      return links;
    });
    this.linked.set(note.path, outgoing);
    void outgoing.catch(() => {
      if (this.linked.get(note.path) === outgoing) this.forget(note.path);
    });
    return outgoing;
  }

  async related(path: string) {
    path = relativePath(path);
    const note = this.paths.get(normalize(path));
    if (note?.path !== path) throw new Error("Indexed note not found");
    const outgoing = await this.outgoing(note);
    const backlinks: ResolvedLink[] = [];
    for (const candidate of this.paths.values()) {
      backlinks.push(...(await this.outgoing(candidate)).filter(link => link.path === path && !link.broken));
    }
    return {
      path,
      outgoing: outgoing.filter(link => !link.embed),
      backlinks,
      embeds: outgoing.filter(link => link.embed),
    };
  }

  async verify(course: Course) {
    const wiki = course.notes.filter(note => note.role === "wiki");
    const outgoing = new Map(await Promise.all(wiki.map(async note => [note.path, await this.outgoing(note)] as const)));
    const prefix = `${course.course}/Wiki/`;
    const coverage = `${prefix}Coverage.md`;
    const index = wiki.find(note => note.path === `${prefix}${indexTitle(course.course)}.md`);
    const concepts = wiki.filter(note => note !== index && note.path !== coverage && !note.parsed.lines.includes(removedSourceMarker));
    const navigable = new Set(concepts.map(note => note.path));
    const reachable = new Set<string>();
    const pending = index ? [index.path] : [];
    while (pending.length) {
      const path = pending.pop()!;
      if (reachable.has(path)) continue;
      reachable.add(path);
      for (const link of outgoing.get(path) ?? []) {
        if (!link.broken && !link.embed && link.path && navigable.has(link.path) && !reachable.has(link.path)) pending.push(link.path);
      }
    }
    const sourceHashes = new Map(course.notes.filter(isSource).map(note => [note.path, note.content_hash]));
    const linked = new Set<string>();
    const verified = new Set<string>();
    const stale = new Set<string>();
    const unreachable = new Set<string>();
    for (const note of index ? [index, ...concepts] : concepts) {
      const accessible = reachable.has(note.path);
      if (accessible) {
        for (const link of outgoing.get(note.path) ?? []) {
          if (link.path && !link.embed && !link.broken && sourceHashes.has(link.path)) linked.add(link.path);
        }
      }
      for (const [path, value] of pageDependencies(course.state.pages[note.path])) {
        if (!sourceHashes.has(path)) continue;
        const status = !accessible ? unreachable : sourceHashes.get(path) === value ? verified : stale;
        status.add(path);
      }
    }
    const covered = { verified_sources: [], stale_sources: [], unreachable_sources: [], linked_only_sources: [], uncovered_sources: [] } as Record<
      "verified_sources" | "stale_sources" | "unreachable_sources" | "linked_only_sources" | "uncovered_sources", string[]>;
    for (const path of [...sourceHashes.keys()].sort()) {
      const status = verified.has(path) ? "verified_sources" : stale.has(path) ? "stale_sources" : unreachable.has(path) ? "unreachable_sources" :
        linked.has(path) ? "linked_only_sources" : "uncovered_sources";
      covered[status].push(path);
    }
    const changes = pageChanges(course);
    return {
      course: course.course,
      display_name: course.display_name,
      notes: course.notes.length,
      wiki_pages: wiki.length,
      concept_pages: concepts.length,
      index_path: index?.path ?? null,
      coverage_path: outgoing.has(coverage) ? coverage : null,
      broken_links: wiki.flatMap(note => (outgoing.get(note.path) ?? []).filter(link => link.broken)),
      orphan_pages: concepts.filter(note => !reachable.has(note.path)).map(note => note.path),
      uncovered_lectures: covered.uncovered_sources.filter(path => this.paths.get(normalize(path))?.role === "lecture"),
      ...covered,
      ...changes,
      stale_pages: stalePages(course, changes),
      ...(course.state_error ? { state_error: course.state_error } : {}),
    };
  }
}
