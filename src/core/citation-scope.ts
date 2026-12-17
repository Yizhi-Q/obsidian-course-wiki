import { hash } from "./bytes.ts";
import type { EvidenceReference } from "./evidence-reader.ts";
import { normalize, type Heading, type MarkdownTable, type ParsedMarkdown } from "./markdown-parser.ts";
import type { Course, Note, StoredPage } from "./vault-scanner.ts";

export type CitationScopeKind = "heading" | "table";
export type CitationStatus = "current" | "stale" | "missing";
export type CitationReason = "content_changed" | "anchor_missing" | "anchor_ambiguous" | "source_missing";

export interface StoredScope {
  kind: CitationScopeKind;
  anchor_hash: string;
  range_hash: string;
}

export type SourceScopes = Record<string, StoredScope[]>;

export interface ScopeResolution {
  status: CitationStatus;
  reason?: CitationReason;
  line_start?: number;
  line_end?: number;
  heading?: string | null;
  table_index?: number;
}

export interface ResolvedDependency {
  path: string;
  cited_hash: string;
  section_id?: string;
  scope?: StoredScope;
  status: CitationStatus;
  reason?: CitationReason;
  line_start?: number;
  line_end?: number;
  heading?: string | null;
  table_index?: number;
}

interface IndexedHeading {
  heading: Heading;
  anchor_hash: string;
  range_hash: string;
}

interface IndexedTable {
  table: MarkdownTable;
  anchor_hash: string;
  range_hash: string;
}

interface ScopeIndex {
  headings: Map<string, IndexedHeading[]>;
  tables: Map<string, IndexedTable[]>;
  allHeadings: IndexedHeading[];
  allTables: IndexedTable[];
}

const indexCache = new WeakMap<ParsedMarkdown, ScopeIndex>();

function headingRangeHash(lines: string[], start: number, end: number) {
  const slice = lines.slice(start - 1, end);
  let trimmed = slice.length;
  while (trimmed > 1 && !slice[trimmed - 1].trim()) trimmed--;
  return hash(slice.slice(0, trimmed).join("\n"));
}

function tableRangeHash(lines: string[], start: number, end: number) {
  return hash(lines.slice(start - 1, end).join("\n"));
}

function buildScopeIndex(parsed: ParsedMarkdown): ScopeIndex {
  const headings = new Map<string, IndexedHeading[]>();
  const tables = new Map<string, IndexedTable[]>();
  const allHeadings: IndexedHeading[] = [];
  const allTables: IndexedTable[] = [];

  const stack: Heading[] = [];
  for (const heading of parsed.headings) {
    while (stack.length && stack.at(-1)!.level >= heading.level) stack.pop();
    stack.push(heading);
    const chain = stack.map(item => [item.level, normalize(item.title)] as const);
    const anchor_hash = hash(JSON.stringify(["heading", chain]));
    const range_hash = headingRangeHash(parsed.lines, heading.line_start, heading.line_end);
    const indexed: IndexedHeading = { heading, anchor_hash, range_hash };
    allHeadings.push(indexed);
    const group = headings.get(anchor_hash) ?? [];
    group.push(indexed);
    headings.set(anchor_hash, group);
  }

  for (const table of parsed.tables) {
    if (table.structure === "html_table") continue;
    const chain = parsed.headings
      .filter(heading => heading.line_start <= table.line_start && table.line_start <= heading.line_end)
      .map(heading => [heading.level, normalize(heading.title)] as const);
    const headers = table.headers.map(normalize);
    const anchor_hash = hash(JSON.stringify(["table", chain, headers]));
    const range_hash = tableRangeHash(parsed.lines, table.line_start, table.line_end);
    const indexed: IndexedTable = { table, anchor_hash, range_hash };
    allTables.push(indexed);
    const group = tables.get(anchor_hash) ?? [];
    group.push(indexed);
    tables.set(anchor_hash, group);
  }

  return { headings, tables, allHeadings, allTables };
}

export function scopeIndex(parsed: ParsedMarkdown): ScopeIndex {
  let cached = indexCache.get(parsed);
  if (!cached) {
    cached = buildScopeIndex(parsed);
    indexCache.set(parsed, cached);
  }
  return cached;
}

export function createScope(source: Note | ParsedMarkdown, reference: EvidenceReference, kind: CitationScopeKind): StoredScope {
  const parsed = "parsed" in source ? source.parsed : source;
  if (reference.line_start > parsed.lines.length || reference.line_end > parsed.lines.length) {
    throw new Error("Evidence line range is outside the source note");
  }
  const table = reference.table_index === undefined ? undefined : parsed.tables[reference.table_index - 1];
  if (reference.table_index !== undefined &&
    (!table || table.table_index !== reference.table_index || reference.line_start < table.line_start || reference.line_end > table.line_end)) {
    throw new Error("Table evidence_id does not match the indexed Markdown table range");
  }
  if (table?.structure) {
    throw new Error(`Scoped citations do not support ${table.structure} table evidence; use a whole-file citation instead`);
  }
  const index = scopeIndex(parsed);
  if (kind === "heading") {
    let enclosing: IndexedHeading | undefined;
    for (let i = index.allHeadings.length - 1; i >= 0; i--) {
      const candidate = index.allHeadings[i];
      if (candidate.heading.line_start <= reference.line_start && reference.line_start <= candidate.heading.line_end) {
        enclosing = candidate;
        break;
      }
    }
    if (!enclosing) {
      throw new Error("Heading scope requires evidence inside a heading section; use a whole-file citation instead");
    }
    if (reference.line_end > enclosing.heading.line_end) {
      throw new Error("Heading scope cannot cross multiple heading sections; narrow the evidence or use a whole-file citation");
    }
    if ((index.headings.get(enclosing.anchor_hash)?.length ?? 0) !== 1) {
      throw new Error("Heading path is ambiguous because a duplicate heading exists; use a whole-file citation instead");
    }
    return { kind: "heading", anchor_hash: enclosing.anchor_hash, range_hash: enclosing.range_hash };
  }

  if (!table) {
    throw new Error("Table scope requires a table evidence_id from wiki_read_table or table search");
  }
  const indexed = index.allTables.find(item => item.table.table_index === table.table_index);
  if (!indexed) {
    throw new Error("Table could not be indexed for scoped tracking");
  }
  if ((index.tables.get(indexed.anchor_hash)?.length ?? 0) !== 1) {
    throw new Error("Table anchor is ambiguous because another table shares the same heading and headers; use a whole-file citation instead");
  }
  return { kind: "table", anchor_hash: indexed.anchor_hash, range_hash: indexed.range_hash };
}

export function resolveScope(note: Note, scope: StoredScope): ScopeResolution {
  const index = scopeIndex(note.parsed);
  if (scope.kind === "heading") {
    const matches = index.headings.get(scope.anchor_hash);
    if (!matches?.length) return { status: "stale", reason: "anchor_missing" };
    if (matches.length > 1) return { status: "stale", reason: "anchor_ambiguous" };
    const [match] = matches;
    const current = match.range_hash === scope.range_hash;
    return {
      status: current ? "current" : "stale",
      ...(current ? {} : { reason: "content_changed" }),
      line_start: match.heading.line_start,
      line_end: match.heading.line_end,
      heading: match.heading.title,
    };
  }

  const matches = index.tables.get(scope.anchor_hash);
  if (!matches?.length) return { status: "stale", reason: "anchor_missing" };
  if (matches.length > 1) return { status: "stale", reason: "anchor_ambiguous" };
  const [match] = matches;
  if (match.table.structure) return { status: "stale", reason: "anchor_ambiguous" };
  const current = match.range_hash === scope.range_hash;
  return {
    status: current ? "current" : "stale",
    ...(current ? {} : { reason: "content_changed" }),
    line_start: match.table.line_start,
    line_end: match.table.line_end,
    heading: match.table.heading,
    table_index: match.table.table_index,
  };
}

export function resolvePageDependencies(course: Course, page?: StoredPage, sourceNotes?: ReadonlyMap<string, Note>): ResolvedDependency[] {
  if (!page) return [];
  const sources = sourceNotes ?? new Map(course.notes.filter(note => note.role !== "map" && note.role !== "wiki").map(note => [note.path, note]));
  const blocks: { section_id?: string; sources: Record<string, string>; scopes?: SourceScopes }[] = [
    { sources: page.base_sources ?? page.sources, scopes: page.source_scopes },
    ...Object.entries(page.sections ?? {}).map(([section_id, section]) => ({
      section_id,
      sources: section.sources,
      scopes: section.source_scopes,
    })),
  ];

  const resolved: ResolvedDependency[] = [];
  for (const block of blocks) {
    for (const [path, cited_hash] of Object.entries(block.sources)) {
      const note = sources.get(path);
      const scopes = block.scopes?.[path];
      if (scopes?.length) {
        for (const scope of scopes) {
          if (!note) {
            resolved.push({
              path, cited_hash, scope,
              ...(block.section_id ? { section_id: block.section_id } : {}),
              status: "missing", reason: "source_missing",
            });
            continue;
          }
          const result = resolveScope(note, scope);
          resolved.push({
            path, cited_hash, scope,
            ...(block.section_id ? { section_id: block.section_id } : {}),
            ...result,
          });
        }
      } else if (!note) {
        resolved.push({
          path, cited_hash,
          ...(block.section_id ? { section_id: block.section_id } : {}),
          status: "missing", reason: "source_missing",
        });
      } else if (note.content_hash === cited_hash) {
        resolved.push({
          path, cited_hash,
          ...(block.section_id ? { section_id: block.section_id } : {}),
          status: "current",
        });
      } else {
        resolved.push({
          path, cited_hash,
          ...(block.section_id ? { section_id: block.section_id } : {}),
          status: "stale", reason: "content_changed",
        });
      }
    }
  }
  return resolved;
}
