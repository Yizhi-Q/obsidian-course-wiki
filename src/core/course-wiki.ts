import type { VaultStore } from "./vault-store.ts";
import { queryCitationReview, type CitationReviewFilter, type CitationReviewItem, type CitationReviewSummary } from "./citation-review.ts";
import { resolvePageDependencies, resolveScope, type StoredScope } from "./citation-scope.ts";
import { EvidenceReader } from "./evidence-reader.ts";
import { SearchEngine, tagKey, type CitationLocation, type CitedSource, type SearchInput } from "./search-engine.ts";
import { isSource, scanChanges, stalePages, stateName, VaultScanner, type Course, type Note, type VaultChange } from "./vault-scanner.ts";
import { LinkIndex, WikiManager, type Citation, type NativeLinks, type WriteOptions } from "./wiki-manager.ts";
import { normalize } from "./markdown-parser.ts";
import { basename, relativeLink, wikiDirectory } from "./vault-path.ts";

export interface CitationReviewEntry extends CitationReviewItem {
  location?: CitationLocation;
}

export interface CitationReviewResult {
  course: string;
  state_error?: string;
  items: CitationReviewEntry[];
  summary: CitationReviewSummary;
}

export class CourseWiki {
  readonly scanner: VaultScanner;
  readonly reader: EvidenceReader;
  readonly writer: WikiManager;
  private readonly engine: SearchEngine;
  private courses = new Map<string, Course>();
  private notes = new Map<string, Note>();
  private stale = new Set<string>();
  private staleByCourse = new Map<string, string[]>();
  private links?: LinkIndex;
  private readonly citationScopes = new WeakMap<CitedSource, StoredScope>();
  private lastScan = 0;
  private queue = Promise.resolve();

  private readonly native?: NativeLinks;

  constructor(store: VaultStore, exclusions: string[] = [], native?: NativeLinks, configDir?: string, courseFolders: string[] = []) {
    this.native = native;
    this.scanner = new VaultScanner(store, exclusions, configDir, courseFolders);
    this.engine = new SearchEngine(store.name);
    this.reader = new EvidenceReader(this.scanner, path => this.notes.get(path), path => this.stale.has(path));
    this.writer = new WikiManager(this.scanner);
  }

  private enqueue<T>(operation: () => Promise<T>) {
    const result = this.queue.then(operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async scan() {
    const courses = await this.scanner.scan();
    const notes = courses.flatMap(course => course.notes);
    this.engine.update(notes);
    this.courses = new Map(courses.map(course => [course.course, course]));
    this.notes = new Map(notes.map(note => [note.path, note]));
    this.staleByCourse = new Map(courses.map(course => [course.course, stalePages(course)]));
    this.stale = new Set([...this.staleByCourse.values()].flat());
    this.links = undefined;
    this.lastScan = Date.now();
  }

  refresh(force = true) {
    return this.enqueue(async () => {
      if (!this.lastScan || force || (!this.native && Date.now() - this.lastScan > 1000)) await this.scan();
    });
  }

  private async update(changes: VaultChange[]) {
    if (!this.lastScan) await this.scan();
    const { courses, updated, deleted } = await this.scanner.update(changes);
    for (const path of deleted) this.notes.delete(path);
    for (const note of updated) this.notes.set(note.path, note);
    this.engine.updatePaths(updated, deleted);
    for (const [path, course] of courses) {
      for (const previous of this.staleByCourse.get(path) ?? []) this.stale.delete(previous);
      if (course) {
        this.courses.set(path, course);
        const stale = stalePages(course);
        this.staleByCourse.set(path, stale);
        for (const page of stale) this.stale.add(page);
      } else {
        this.courses.delete(path);
        this.staleByCourse.delete(path);
      }
    }
    const affected = new Set(courses.keys());
    for (const course of await this.links?.update(updated, deleted, changes) ?? []) affected.add(course);
    return affected;
  }

  async refreshExternal(course?: string) {
    if (this.native) await this.refreshCitationState(course);
    else await this.refresh();
  }

  refreshCitationState(course?: string) {
    const courses = course ? this.courseIds().filter(id => id === course) : this.courseIds();
    return this.refreshPaths(courses.map(id => ({ path: `${wikiDirectory(id)}/${stateName}` })));
  }

  refreshPaths(changes: VaultChange[]) {
    return this.enqueue(() => this.update(changes));
  }

  refreshLinks(paths: string[]) {
    const affected = new Set(this.links?.invalidate(paths) ?? []);
    for (const path of paths) {
      const course = this.activeCourse(path);
      if (course) affected.add(course);
    }
    return affected;
  }

  courseIds() {
    return this.orderedCourses().map(item => item.course);
  }

  activeCourse(path: string) {
    const course = this.scanner.indexesMarkdown(path);
    return course && this.courses.has(course) ? course : undefined;
  }

  private orderedCourses() {
    return [...this.courses.values()].sort((a, b) => a.course.localeCompare(b.course));
  }

  findCourse(course: string) {
    const match = this.courses.get(course);
    if (!match) throw new Error(`Unknown course: ${course}`);
    return match;
  }

  list() {
    return this.orderedCourses().map(course => ({
      course: course.course,
      display_name: course.display_name,
      notes: course.notes.length,
      markdown_bytes: course.notes.reduce((sum, note) => sum + note.bytes, 0),
      wiki_pages: course.notes.filter(note => note.role === "wiki").length,
      table_count: course.notes.reduce((sum, note) => sum + note.parsed.tables.length, 0),
      changes: scanChanges(course),
    }));
  }

  changes(course: string): ReturnType<typeof scanChanges>;
  changes(course?: undefined): ReturnType<typeof scanChanges>[];
  changes(course?: string) {
    return course ? scanChanges(this.findCourse(course)) : this.orderedCourses().map(scanChanges);
  }

  search(input: SearchInput) {
    return this.engine.search(input, this.stale).map(hit =>
      hit.role === "wiki" ? { ...hit, cited_sources: this.citedSources(this.notes.get(hit.path)!) } : hit);
  }

  tags(course?: string) {
    const notes = course ? this.findCourse(course).notes : this.notes.values();
    return [...new Set([...notes].flatMap(note => note.parsed.metadata.tags.map(tagKey)).filter(Boolean))].sort();
  }

  sourceLocation(path: string, heading?: string | null, block?: string) {
    const note = this.notes.get(path);
    if (!note) return undefined;
    const line = block ? note.parsed.blocks.get(block) : undefined;
    if (line) return { ...this.engine.location(note, line, line), block };
    const target = heading ? note.parsed.headings.find(item => normalize(item.title) === normalize(heading)) : undefined;
    const start = target?.line_start ?? note.parsed.headings[0]?.line_start ?? Math.min(note.parsed.frontmatter_end + 1, note.parsed.lines.length);
    return this.engine.location(note, start, target?.line_end ?? start);
  }

  hasDuplicateHeading(path: string, heading: string) {
    const note = this.notes.get(path);
    if (!note) return false;
    const target = normalize(heading);
    return note.parsed.headings.filter(item => normalize(item.title) === target).length > 1;
  }

  scopeForCitation(citation: CitedSource) {
    return this.citationScopes.get(citation);
  }

  resolveScopedLocation(path: string, scope: StoredScope) {
    const note = this.notes.get(path);
    if (!note || !isSource(note)) return { status: "missing" as const, reason: "source_missing" as const, location: undefined };
    const resolution = resolveScope(note, scope);
    const location = resolution.line_start !== undefined && resolution.line_end !== undefined
      ? this.engine.location(note, resolution.line_start, resolution.line_end, resolution.table_index)
      : undefined;
    return { ...resolution, location };
  }

  private wholeFileLocation(course: Course, page: Note | undefined, sourcePath: string) {
    const anchor = page?.parsed.links.find(link => {
      if (!(link.heading || link.block) || !link.target) return false;
      const resolved = this.native?.destination(link, page.path);
      if (resolved) return resolved === sourcePath;
      const target = /\.md$/i.test(link.target) ? link.target : link.target + ".md";
      if (target.replace(/^\/+/, "") === sourcePath || relativeLink(page.path, target) === sourcePath) return true;
      return target === basename(sourcePath) && !course.notes.some(other => other.path !== sourcePath && basename(other.path) === target);
    });
    return this.sourceLocation(sourcePath, anchor?.heading, anchor?.block);
  }

  private reviewLocation(course: Course, item: CitationReviewItem): CitationLocation | undefined {
    if (item.status === "missing") return undefined;
    const note = this.notes.get(item.source);
    if (!note || !isSource(note)) return undefined;
    if (item.scope) {
      return item.line_start !== undefined && item.line_end !== undefined
        ? this.engine.location(note, item.line_start, item.line_end, item.table_index)
        : undefined;
    }
    return this.wholeFileLocation(course, this.notes.get(item.page), item.source);
  }

  citationReview(course: string, filter?: CitationReviewFilter): CitationReviewResult {
    const current = this.findCourse(course);
    const result = queryCitationReview(current, filter);
    return {
      ...result,
      items: result.items.map(item => {
        const location = this.reviewLocation(current, item);
        return location ? { ...item, location } : { ...item };
      }),
    };
  }

  noteContext(path: string) {
    const note = this.notes.get(path);
    if (!note) return undefined;
    const tables = note.parsed.tables.map(table => ({
      index: table.table_index,
      title: table.headers.join(" · ").slice(0, 100) || table.heading || "Table",
      location: this.engine.location(note, table.line_start, table.line_end, table.table_index),
    }));
    const review = note.role === "wiki"
      ? this.citationReview(note.course, { page: path })
      : this.citationReview(note.course, { source: path });
    const citingReferences = note.role === "wiki" ? [] : review.items;
    const citingPages = [...new Set(citingReferences.map(entry => entry.page))].sort();
    return {
      path, course: note.course, role: note.role, tables, citingPages, stateError: review.state_error,
      sources: note.role === "wiki" ? this.citedSources(note) : [],
      citingReferences,
      pageReferences: note.role === "wiki" ? review.items : [],
      reviewSummary: review.summary,
    };
  }

  private citedSources(page: Note): CitedSource[] {
    const course = this.findCourse(page.course);
    const sourceNotes = new Map(course.notes.filter(isSource).map(note => [note.path, note]));
    const seen = new Set<string>();
    const results: CitedSource[] = [];
    for (const dep of resolvePageDependencies(course, course.state.pages[page.path], sourceNotes)) {
      const key = JSON.stringify([
        dep.path,
        dep.section_id ?? null,
        dep.scope?.kind ?? null,
        dep.scope?.anchor_hash ?? null,
        dep.scope?.range_hash ?? null,
        dep.cited_hash,
      ]);
      if (seen.has(key)) continue;
      seen.add(key);
      const base = {
        path: dep.path,
        cited_hash: dep.cited_hash,
        ...(dep.scope ? { scope: dep.scope.kind } : {}),
        ...(dep.section_id ? { section_id: dep.section_id } : {}),
      };
      if (dep.status === "missing") {
        const item: CitedSource = { ...base, status: "missing", ...(dep.scope ? { reason: "source_missing" } : {}) };
        if (dep.scope) this.citationScopes.set(item, dep.scope);
        results.push(item);
        continue;
      }
      const note = sourceNotes.get(dep.path)!;
      if (dep.scope) {
        const location = dep.line_start !== undefined && dep.line_end !== undefined
          ? this.engine.location(note, dep.line_start, dep.line_end, dep.table_index)
          : undefined;
        const item: CitedSource = dep.status === "current"
          ? { ...base, status: "current", location }
          : {
            ...base,
            status: "stale",
            ...(dep.reason ? { reason: dep.reason } : {}),
            ...(location ? { latest: location } : {}),
          };
        this.citationScopes.set(item, dep.scope);
        results.push(item);
        continue;
      }
      const location = this.wholeFileLocation(course, page, dep.path)!;
      results.push(dep.status === "current"
        ? { ...base, status: "current", location }
        : { ...base, status: "stale", latest: location });
    }
    return results;
  }

  private linkIndex() {
    return this.links ??= new LinkIndex([...this.notes.values()], this.scanner, this.native);
  }

  async related(path: string) {
    return this.linkIndex().related(path);
  }

  async verify(course: string) {
    const current = this.findCourse(course);
    return this.linkIndex().verify(current);
  }

  async verifyWithGraph(course: string) {
    const current = this.findCourse(course);
    return this.linkIndex().verifyWithGraph(current);
  }

  writePage(course: string, relativePath: string, content: string, citations?: (string | Citation)[], expectedPageHash?: string | null, options?: WriteOptions) {
    return this.enqueue(async () => {
      if (!this.lastScan) await this.scan();
      const result = await this.writer.writePage(this.findCourse(course), relativePath, content, citations, expectedPageHash, options);
      await this.update([{ path: result.path }, { path: `${wikiDirectory(course)}/${stateName}` }]);
      return result;
    });
  }

  ensureCourseMapLink(course: string) {
    return this.enqueue(async () => {
      if (!this.lastScan) await this.scan();
      const result = await this.writer.ensureCourseMapLink(this.findCourse(course));
      if (result.changed) await this.update([{ path: result.path }]);
      return result;
    });
  }
}
