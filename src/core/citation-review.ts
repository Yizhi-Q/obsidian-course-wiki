import { resolvePageDependencies, type ResolvedDependency } from "./citation-scope.ts";
import { isSource, type Course } from "./vault-scanner.ts";

export interface CitationReviewItem extends Omit<ResolvedDependency, "path"> {
  page: string;
  source: string;
}

export interface CitationReviewIndex {
  bySource: ReadonlyMap<string, readonly CitationReviewItem[]>;
  byPage: ReadonlyMap<string, readonly CitationReviewItem[]>;
  issues: readonly CitationReviewItem[];
  state_error?: string;
}

export interface CitationReviewFilter {
  source?: string;
  page?: string;
  issuesOnly?: boolean;
}

export interface CitationReviewSummary {
  total: number;
  issues: number;
  affectedPages: number;
  affectedSources: number;
}

// The scanner replaces the Course snapshot on note and hidden state updates.
const reviewCache = new WeakMap<Course, CitationReviewIndex>();

function compareItems(a: CitationReviewItem, b: CitationReviewItem) {
  return Number(a.status === "current") - Number(b.status === "current") ||
    a.page.localeCompare(b.page) ||
    a.source.localeCompare(b.source) ||
    (a.section_id ?? "").localeCompare(b.section_id ?? "") ||
    (a.scope?.kind ?? "").localeCompare(b.scope?.kind ?? "") ||
    (a.line_start ?? 0) - (b.line_start ?? 0) ||
    (a.scope?.anchor_hash ?? "").localeCompare(b.scope?.anchor_hash ?? "");
}

function buildReviewIndex(course: Course): CitationReviewIndex {
  const bySource = new Map<string, CitationReviewItem[]>();
  const byPage = new Map<string, CitationReviewItem[]>();
  const issues: CitationReviewItem[] = [];
  if (course.state_error) return { bySource, byPage, issues, state_error: course.state_error };

  const sources = new Map(course.notes.filter(isSource).map(note => [note.path, note]));
  for (const page of course.notes) {
    if (page.role !== "wiki") continue;
    // State validation guarantees unique (kind, anchor_hash) pairs per source
    // within each block. Keep independent uses in other blocks and pages.
    const items: CitationReviewItem[] = [];
    for (const { path, ...dependency } of resolvePageDependencies(course, course.state.pages[page.path], sources)) {
      const item = { page: page.path, source: path, ...dependency };
      items.push(item);
      const references = bySource.get(path) ?? [];
      references.push(item);
      bySource.set(path, references);
      if (item.status !== "current") issues.push(item);
    }
    if (items.length) byPage.set(page.path, items.sort(compareItems));
  }
  for (const references of bySource.values()) references.sort(compareItems);
  return { bySource, byPage, issues: issues.sort(compareItems) };
}

export function citationReviewIndex(course: Course): CitationReviewIndex {
  let cached = reviewCache.get(course);
  if (!cached) {
    cached = buildReviewIndex(course);
    reviewCache.set(course, cached);
  }
  return cached;
}

export function queryCitationReview(course: Course, { source, page, issuesOnly }: CitationReviewFilter = {}) {
  const index = citationReviewIndex(course);
  let items: readonly CitationReviewItem[];
  if (source !== undefined) {
    items = index.bySource.get(source) ?? [];
    if (page !== undefined) items = items.filter(item => item.page === page);
  } else if (page !== undefined) items = index.byPage.get(page) ?? [];
  else items = issuesOnly ? index.issues : [...index.byPage.values()].flat();

  const issues = items === index.issues ? items : items.filter(item => item.status !== "current");
  const selected = issuesOnly ? issues : items;
  const summary: CitationReviewSummary = {
    total: selected.length,
    issues: issues.length,
    affectedPages: new Set(issues.map(item => item.page)).size,
    affectedSources: new Set(issues.map(item => item.source)).size,
  };
  return { course: course.course, state_error: index.state_error, items: selected, summary };
}
