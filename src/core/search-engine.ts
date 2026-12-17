import { exceedsCharacterLimit } from "./bytes.ts";
import { basename } from "./vault-path.ts";
import type { CitationReason, CitationScopeKind } from "./citation-scope.ts";
import { evidenceId } from "./evidence-reader.ts";
import { headingAt, normalize } from "./markdown-parser.ts";
import type { Note, Role } from "./vault-scanner.ts";

export interface SearchInput {
  query: string;
  course?: string;
  role?: Role | "table";
  tag?: string;
  path?: string;
  mode?: "auto" | "exact" | "keyword";
  limit?: number;
}

export interface CitationLocation {
  content_hash: string;
  line_start: number;
  line_end: number;
  heading: string | null;
  block?: string;
  table_index?: number;
  evidence_id: string;
  obsidian_uri: string;
}

export interface CitedSource {
  path: string;
  status: "current" | "stale" | "missing";
  cited_hash: string;
  scope?: CitationScopeKind;
  section_id?: string;
  reason?: CitationReason;
  location?: CitationLocation;
  latest?: CitationLocation;
}

interface Span { start: number; end: number; term: string }

export interface SearchHit {
  evidence_id: string;
  path: string;
  course: string;
  role: Role | "table";
  heading: string | null;
  line_start: number;
  line_end: number;
  excerpt: string;
  matches: Span[];
  match_type: "exact" | "prefix" | "keyword";
  content_hash: string;
  freshness: "current" | "stale";
  obsidian_uri: string;
  table_index?: number;
  cited_sources?: CitedSource[];
}

const wordPattern = /\\[A-Za-z]+|[∇∑∏∂∞√×±≤≥≠∈∫]|\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+(?:[-_](?:(?!\p{Script=Han})[\p{L}\p{N}])+)*/gu;
const greek = "α alpha β beta γ gamma δ delta ε epsilon ϵ varepsilon ζ zeta η eta θ theta ϑ vartheta ι iota κ kappa λ lambda μ mu ν nu ξ xi ο omicron π pi ϖ varpi ρ rho ϱ varrho σ sigma ς varsigma τ tau υ upsilon φ phi ϕ varphi χ chi ψ psi ω omega";
const operators = "∇ nabla ∑ sum ∏ prod ∂ partial ∞ infty √ sqrt × times ± pm ≤ leq ≥ geq ≠ neq ∈ in ∫ int";
const symbols = new Map<string, string>();
for (const list of [greek, operators]) {
  const pairs = list.split(" ");
  for (let i = 0; i < pairs.length; i += 2) {
    const [glyph, name] = pairs.slice(i, i + 2);
    symbols.set(glyph, "\\" + name);
    if (list === greek && glyph !== glyph.toUpperCase() && !name.startsWith("var")) {
      symbols.set(glyph.toUpperCase(), "\\" + name[0].toUpperCase() + name.slice(1));
    }
  }
}
const latexAliases = new Map([["\\le", "\\leq"], ["\\ge", "\\geq"], ["\\ne", "\\neq"]]);
const canonical = (word: string) => symbols.get(word) ?? symbols.get(word.normalize("NFKC")) ?? latexAliases.get(word) ??
  (word.startsWith("\\") ? word : normalize(word));

function termsIn(text: string, phrases = false) {
  const spans: Span[] = [];
  const add = (term: string, start: number, end: number) => spans.push({ term, start, end });
  for (const { 0: word, index } of text.matchAll(wordPattern)) {
    if (/^\p{Script=Han}+$/u.test(word)) {
      let offset = index;
      let previous = "";
      for (const char of word) {
        add(char, offset, offset + char.length);
        if (previous) add(previous + char, offset - previous.length, offset + char.length);
        offset += char.length;
        previous = char;
      }
      continue;
    }
    add(canonical(word), index, index + word.length);
    if (!word.startsWith("\\") && word.length > 1) {
      let offset = index;
      for (const char of word) {
        const command = symbols.get(char);
        if (command) add(command, offset, offset + char.length);
        offset += char.length;
      }
    }
    const pieces = word.replace(/([\p{Ll}\d])(\p{Lu})/gu, "$1 $2")
      .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2").split(/[-_ ]+/);
    if (pieces.length > 1) {
      let offset = index;
      for (const piece of pieces) {
        offset = text.indexOf(piece, offset);
        add(normalize(piece), offset, offset + piece.length);
        offset += piece.length;
      }
      add(pieces.map(piece => piece[0]).join("").toLowerCase(), index, index + word.length);
    }
  }
  if (!phrases) return spans;
  for (const match of text.matchAll(/([\p{L}\p{N}][\p{L}\p{N} -]{1,100}?)\s*[（(]([A-Z][A-Za-z\d-]{1,15})[）)]/gu)) {
    if (/[A-Z]{2}|[a-z][A-Z]/.test(match[2])) {
      const expansion = match[1].trimEnd();
      add(normalize(match[2]), match.index, match.index + expansion.length);
    }
  }
  for (const match of text.matchAll(/\b[A-Z][a-z\d]+(?:[ \t]+[A-Z][a-z\d]+){1,7}\b/g)) {
    add(initials(match[0]), match.index, match.index + match[0].length);
  }
  let offset = 0;
  for (const line of text.split("\n")) {
    const phrase = line.trim();
    if (/^[A-Za-z][A-Za-z\d]*(?:[ \t]+[A-Za-z][A-Za-z\d]*){1,7}$/.test(phrase)) {
      const start = offset + line.indexOf(phrase);
      add(initials(phrase), start, start + phrase.length);
    }
    offset += line.length + 1;
  }
  for (const match of text.matchAll(/(?=\b([A-Za-z][A-Za-z\d]*[ \t]+[A-Za-z][A-Za-z\d]*)\b)/g)) {
    add("initials:" + initials(match[1]), match.index, match.index + match[1].length);
  }
  return spans;
}

const initials = (phrase: string) => phrase.split(/\s+/).map(word => word[0]).join("").toLowerCase();

interface Entry {
  note: Note;
  text: string;
  normalized: string;
  line_start: number;
  line_end: number;
  length: number;
  terms: Map<string, Span[]>;
  field?: number;
  table_index?: number;
  headingBoundary?: number;
}

interface Candidate {
  entry: Entry;
  start: number;
  end: number;
  text: string;
  spans: Span[];
  score: number;
  type: SearchHit["match_type"];
}

export class SearchEngine {
  private readonly entries = new Map<string, { note: Note; items: Entry[] }>();
  private readonly postings = new Map<string, Map<Entry, Span[]>>();
  private count = 0;
  private length = 0;

  private readonly vaultName: string;

  constructor(vaultName: string) {
    this.vaultName = vaultName;
  }

  update(notes: Note[]) {
    const current = new Set(notes.map(note => note.path));
    this.updatePaths(notes, [...this.entries.keys()].filter(path => !current.has(path)));
  }

  updatePaths(notes: Note[], removed: string[]) {
    const changed = notes.filter(note => this.entries.get(note.path)?.note !== note);
    for (const path of new Set([...removed, ...changed.map(note => note.path)])) {
      for (const entry of this.entries.get(path)?.items ?? []) {
        for (const term of entry.terms.keys()) {
          const posting = this.postings.get(term)!;
          posting.delete(entry);
          if (!posting.size) this.postings.delete(term);
        }
        this.length -= entry.length;
        this.count--;
      }
      this.entries.delete(path);
    }
    for (const note of changed) {
      const items: Entry[] = [];
      const add = (text: string, line_start: number, line_end: number, field?: number, table_index?: number, headingBoundary?: number) => {
        const normalized = normalize(text);
        if (!normalized) return;
        const spans = termsIn(text, true);
        const terms = new Map<string, Span[]>();
        for (const span of spans) {
          const matches = terms.get(span.term) ?? [];
          matches.push(span);
          terms.set(span.term, matches);
        }
        const entry = { note, text, normalized, line_start, line_end, length: spans.length, terms, field, table_index, headingBoundary };
        for (const [term, matches] of terms) {
          const posting = this.postings.get(term) ?? new Map<Entry, Span[]>();
          posting.set(entry, matches);
          this.postings.set(term, posting);
        }
        items.push(entry);
        this.length += entry.length;
        this.count++;
      };
      const { headings, lines, metadata, tables, frontmatter_end } = note.parsed;
      const titleLine = headings[0]?.line_start ?? 1;
      add(basename(note.path).replace(/\.md$/i, ""), titleLine, titleLine, 12);
      add(note.path, titleLine, titleLine, 3);
      const frontmatter = lines.slice(0, frontmatter_end);
      for (const value of [...metadata.aliases, ...metadata.tags]) {
        const index = frontmatter.findIndex(line => normalize(line).includes(normalize(value)));
        const line = index < 0 ? titleLine : index + 1;
        add(value, line, line, 14);
      }
      const byLine = new Map(headings.map(heading => [heading.line_start - 1, heading.title]));
      const byTable = new Map(tables.map(table => [table.line_start - 1, table]));
      let start = frontmatter_end;
      let sectionStart: number | undefined;
      const flush = (end: number) => {
        if (end <= start) return;
        add(lines.slice(start, end).join("\n"), start + 1, end);
        if (sectionStart !== undefined) {
          const lead = lines.slice(sectionStart, start).join("\n");
          add(lead + "\n" + lines.slice(start, end).join("\n"), sectionStart + 1, end, undefined, undefined, lead.length);
          sectionStart = undefined;
        }
      };
      for (let i = start; i < lines.length; i++) {
        const heading = byLine.get(i);
        const table = byTable.get(i);
        if (heading !== undefined || table || !lines[i].trim()) {
          flush(i);
          if (heading !== undefined) {
            add(heading, i + 1, i + 1, 9);
            sectionStart = i;
          }
          if (table) {
            add(lines.slice(i, table.line_end).join("\n"), table.line_start, table.line_end);
            add(lines.slice(i, table.line_end).join("\n"), table.line_start, table.line_end, undefined, table.table_index);
            i = table.line_end - 1;
            sectionStart = undefined;
          }
          start = i + 1;
        } else if (i - start >= 11) {
          flush(i + 1);
          start = i + 1;
        }
      }
      flush(lines.length);
      this.entries.set(note.path, { note, items });
    }
  }

  search(input: SearchInput, stale = new Set<string>()): SearchHit[] {
    const mode = input.mode ?? "auto";
    const query = mode === "exact" ? input.query.replace(/\r\n?/g, "\n") : input.query.trim();
    if (!query.trim() || exceedsCharacterLimit(query, 500)) throw new Error("query must contain 1–500 characters");
    const limit = input.limit ?? 12;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("limit must be between 1 and 100");
    const eligible = (note: Note) => (!input.course || note.course === input.course) &&
      (!input.role || input.role === "table" || note.role === input.role) &&
      (!input.path || note.path === input.path) &&
      (!input.tag || note.parsed.metadata.tags.some(tag => tagKey(tag) === tagKey(input.tag!)));
    const selected = mode === "exact" ? this.exact(query, input.role, eligible) : this.ranked(query, mode, input.role, eligible);
    selected.sort((a, b) => b.score - a.score || a.entry.note.path.localeCompare(b.entry.note.path) || a.start - b.start);
    const seen = new Set<string>();
    const hits: SearchHit[] = [];
    for (const { entry, start, end, text, spans, type } of selected) {
      const { note, table_index } = entry;
      const key = JSON.stringify([note.path, start, end, table_index]);
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({
        ...this.location(note, start, end, table_index),
        ...excerptAt(text, spans),
        path: note.path, course: note.course, role: table_index === undefined ? note.role : "table", match_type: type,
        freshness: stale.has(note.path) ? "stale" : "current",
      });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  location(note: Note, line_start: number, line_end: number, table_index?: number): CitationLocation {
    return {
      ...(table_index === undefined ? {} : { table_index }),
      evidence_id: evidenceId({ path: note.path, content_hash: note.content_hash, line_start, line_end, table_index }),
      heading: headingAt(note.parsed, line_start), line_start, line_end, content_hash: note.content_hash,
      obsidian_uri: `obsidian://open?vault=${encodeURIComponent(this.vaultName)}&file=${encodeURIComponent(note.path)}`,
    };
  }

  private exact(query: string, role: SearchInput["role"], eligible: (note: Note) => boolean) {
    const candidates: Candidate[] = [];
    const queryBreaks = newlineCount(query);
    const scan = (entry: Entry, text: string, base: number) => {
      let offset = text.indexOf(query);
      let start = base;
      let nextBreak = text.indexOf("\n");
      let lineOffset = 0;
      while (offset >= 0) {
        while (nextBreak >= 0 && nextBreak < offset) {
          start++;
          lineOffset = nextBreak + 1;
          nextBreak = text.indexOf("\n", lineOffset);
        }
        const end = start + queryBreaks;
        const literalExcerpt = queryBreaks > 0 && entry.table_index === undefined;
        const matchStart = literalExcerpt ? 0 : offset - lineOffset;
        const whole = !/[\p{L}\p{N}]/u.test(text[offset - 1] ?? "") && !/[\p{L}\p{N}]/u.test(text[offset + query.length] ?? "");
        candidates.push({
          entry, start, end, text: literalExcerpt ? query : entry.note.parsed.lines.slice(start - 1, end).join("\n"), type: "exact",
          spans: [{ start: matchStart, end: matchStart + query.length, term: query }],
          score: 30 + (whole ? 4 : 0) + (entry.table_index === undefined ? 0 : 0.1),
        });
        if (!queryBreaks) break;
        offset = text.indexOf(query, offset + 1);
      }
    };
    for (const { note, items } of this.entries.values()) {
      if (!eligible(note)) continue;
      if (role !== "table" && items[0]) {
        if (queryBreaks) scan(items[0], note.parsed.lines.join("\n"), 1);
        else note.parsed.lines.forEach((line, index) => scan(items[0], line, index + 1));
      }
      if (!role || role === "table") {
        for (const entry of items) {
          if (entry.table_index === undefined) continue;
          if (queryBreaks) scan(entry, entry.text, entry.line_start);
          else for (let line = entry.line_start; line <= entry.line_end; line++) scan(entry, note.parsed.lines[line - 1], line);
        }
      }
    }
    return candidates;
  }

  private ranked(query: string, mode: "auto" | "keyword", role: SearchInput["role"], eligible: (note: Note) => boolean) {
    const pattern = normalize(query);
    const terms = new Set(termsIn(query).map(span => span.term));
    const acronyms = new Set([...query.matchAll(/\b[A-Z]{2,8}\b/g)].map(match => match[0].toLowerCase()));
    const filter = (entry: Entry) => eligible(entry.note) &&
      (role === "table" ? entry.table_index !== undefined : !role || entry.table_index === undefined);
    const scores = new Map<Entry, { bm25: number; groups: Span[][] }>();
    const average = this.length / Math.max(1, this.count) || 1;
    for (const term of terms) {
      const posting = acronyms.has(term) ? this.acronymPosting(term) : this.postings.get(term);
      if (!posting) continue;
      const idf = Math.log(1 + (this.count - posting.size + 0.5) / (posting.size + 0.5));
      for (const [entry, spans] of posting) {
        if (!filter(entry)) continue;
        const score = scores.get(entry) ?? { bm25: 0, groups: [] };
        score.bm25 += idf * (spans.length * 2.2) / (spans.length + 1.2 * (0.25 + 0.75 * entry.length / average));
        score.groups.push(spans);
        scores.set(entry, score);
      }
    }
    if (mode === "auto") {
      for (const { items } of this.entries.values()) {
        for (const entry of items) {
          if (!scores.has(entry) && entry.normalized.includes(pattern) && filter(entry)) scores.set(entry, { bm25: 0, groups: [] });
        }
      }
    }
    const candidates: Candidate[] = [];
    for (const [entry, { bm25, groups }] of scores) {
      const literal = mode === "auto" && entry.normalized.includes(pattern);
      const prefix = literal && entry.field !== undefined && entry.normalized.startsWith(pattern);
      const type = prefix && entry.normalized !== pattern ? "prefix" : literal ? "exact" : "keyword";
      const spans = closestMatches(groups);
      if (entry.headingBoundary !== undefined && !groups.some(group => group.every(span => span.start < entry.headingBoundary!))) continue;
      if (entry.headingBoundary !== undefined && !groups.some(group => group.every(span => span.start > entry.headingBoundary!))) continue;
      const literalOffset = literal ? entry.text.toLowerCase().indexOf(query.toLowerCase()) : -1;
      if (literalOffset >= 0) spans.push({ start: literalOffset, end: literalOffset + query.length, term: query });
      const spread = spans.length ? Math.max(...spans.map(span => span.end)) - Math.min(...spans.map(span => span.start)) : Infinity;
      const coverage = groups.length / Math.max(1, terms.size);
      candidates.push({
        entry, start: entry.line_start, end: entry.line_end, text: entry.text, spans, type,
        score: (prefix ? type === "exact" ? 100 : 65 : literal ? 30 : 0) +
          coverage * 60 + (coverage === 1 && terms.size > 1 ? 18 : 0) + (entry.field ?? 0) * coverage +
          Math.min(25, bm25) + 10 / (1 + spread / 80) +
          (entry.table_index === undefined ? 0 : 0.1),
      });
    }
    return candidates;
  }

  private acronymPosting(term: string) {
    const posting = new Map(this.postings.get(term));
    const phrase = new RegExp(`^${[...term].map(char => char + "[A-Za-z\\d]*").join("[ \\t]+")}(?![A-Za-z\\d])`, "i");
    for (const [entry, prefixes] of this.postings.get("initials:" + term.slice(0, 2)) ?? []) {
      if (posting.has(entry)) continue;
      const matches: Span[] = [];
      for (const { start } of prefixes) {
        const match = phrase.exec(entry.text.slice(start));
        if (match) matches.push({ start, end: start + match[0].length, term });
      }
      if (matches.length) posting.set(entry, matches);
    }
    return posting;
  }
}

export const tagKey = (tag: string) => normalize(tag).replace(/^#/, "");
const newlineCount = (text: string) => text.split("\n").length - 1;

function closestMatches(groups: Span[][]) {
  if (!groups.length) return [];
  // Find a minimum-width window that contains every matched term.
  const sorted = groups.flat().sort((a, b) => a.start - b.start || a.end - b.end);
  const counts = new Map<string, number>();
  let left = 0;
  let bestStart = 0;
  let bestEnd = sorted.length - 1;
  for (const [right, span] of sorted.entries()) {
    counts.set(span.term, (counts.get(span.term) ?? 0) + 1);
    while (counts.size === groups.length) {
      if (span.start - sorted[left].start < sorted[bestEnd].start - sorted[bestStart].start) {
        bestStart = left;
        bestEnd = right;
      }
      const term = sorted[left++].term;
      const count = counts.get(term)! - 1;
      if (count) counts.set(term, count);
      else counts.delete(term);
    }
  }
  return [...new Map(sorted.slice(bestStart, bestEnd + 1).map(span => [span.term, span])).values()];
}

function excerptAt(text: string, spans: Span[]) {
  const budget = 400;
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const first = sorted[0]?.start ?? 0;
  const last = sorted.reduce((end, span) => Math.max(end, span.end), first);
  const windows: { start: number; end: number }[] = [];
  if (text.length <= budget || last - first <= budget - 40) {
    const start = Math.max(0, Math.min(first - 40, Math.max(0, text.length - budget)));
    windows.push({ start, end: Math.min(text.length, start + budget) });
  } else {
    const anchors = sorted.length > 5 ? sorted.filter((_, index) => [0, 1, Math.floor(sorted.length / 2), sorted.length - 2, sorted.length - 1].includes(index)) : sorted;
    const width = Math.floor((budget - anchors.length - 1) / anchors.length);
    for (const span of anchors) {
      const start = Math.max(0, span.start - Math.min(20, Math.floor(width / 4)));
      const end = Math.min(text.length, start + width);
      const previous = windows.at(-1);
      if (previous && previous.end >= start) previous.end = Math.max(previous.end, end);
      else windows.push({ start, end });
    }
  }
  let excerpt = "";
  const matches: Span[] = [];
  for (const { start, end } of windows) {
    if (start > 0) excerpt += "…";
    const offset = excerpt.length - start;
    excerpt += text.slice(start, end);
    for (const span of sorted) {
      if (span.start < end && span.end > start) {
        matches.push({ start: Math.max(start, span.start) + offset, end: Math.min(end, span.end) + offset, term: span.term });
      }
    }
  }
  if (windows.at(-1)!.end < text.length) excerpt += "…";
  return { excerpt, matches };
}
