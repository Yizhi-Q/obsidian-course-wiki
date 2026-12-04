import type { VaultStore } from "./vault-store.ts";
import { EvidenceReader } from "./evidence-reader.ts";
import { SearchEngine, type SearchInput } from "./search-engine.ts";
import { scanChanges, stalePages, VaultScanner, type Course, type Note } from "./vault-scanner.ts";
import { LinkIndex, WikiManager, type Citation, type NativeLinks } from "./wiki-manager.ts";

export class CourseWiki {
  readonly scanner: VaultScanner;
  readonly reader: EvidenceReader;
  readonly writer: WikiManager;
  private readonly engine: SearchEngine;
  private courses = new Map<string, Course>();
  private notes = new Map<string, Note>();
  private stale = new Set<string>();
  private links?: Promise<LinkIndex>;
  private lastScan = 0;
  private queue = Promise.resolve();

  private readonly native?: NativeLinks;

  constructor(store: VaultStore, exclusions: string[] = [], native?: NativeLinks, configDir?: string) {
    this.native = native;
    this.scanner = new VaultScanner(store, exclusions, configDir);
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
    this.stale = new Set(courses.flatMap(stalePages));
    this.links = undefined;
    this.lastScan = Date.now();
  }

  refresh(force = true) {
    return this.enqueue(async () => {
      if (force || Date.now() - this.lastScan > 1000) await this.scan();
    });
  }

  findCourse(course: string) {
    const match = this.courses.get(course);
    if (!match) throw new Error(`Unknown course: ${course}`);
    return match;
  }

  list() {
    return [...this.courses.values()].map(course => ({
      course: course.course,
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
    return course ? scanChanges(this.findCourse(course)) : [...this.courses.values()].map(scanChanges);
  }

  search(input: SearchInput) {
    return this.engine.search(input, this.stale);
  }

  private linkIndex() {
    return this.links ??= new LinkIndex([...this.notes.values()], this.scanner, this.native).initialize();
  }

  async related(path: string) {
    return (await this.linkIndex()).related(path);
  }

  async verify(course: string) {
    const current = this.findCourse(course);
    return (await this.linkIndex()).verify(current);
  }

  writePage(course: string, relativePath: string, content: string, citations?: (string | Citation)[]) {
    return this.enqueue(async () => {
      await this.scan();
      const result = await this.writer.writeWikiPage(this.findCourse(course), relativePath, content, citations);
      await this.scan();
      return result;
    });
  }

  ensureCourseMapLink(course: string) {
    return this.enqueue(async () => {
      await this.scan();
      const result = await this.writer.ensureCourseMapLink(this.findCourse(course));
      if (result.changed) await this.scan();
      return result;
    });
  }
}
