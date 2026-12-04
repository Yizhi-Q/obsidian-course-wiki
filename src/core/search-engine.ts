import { basename } from "./vault-path.ts";
import { evidenceId } from "./evidence-reader.ts";
import { headingAt, normalize } from "./markdown-parser.ts";
import type { Note, Role } from "./vault-scanner.ts";

export interface SearchInput {
  query: string;
  course?: string;
  role?: Role | "table";
  mode?: "auto" | "exact" | "keyword";
  limit?: number;
}

export interface SearchHit {
  evidence_id: string;
  path: string;
  course: string;
  role: Role | "table";
  heading: string | null;
  line_start: number;
  line_end: number;
  excerpt: string;
  match_type: "exact" | "prefix" | "keyword";
  content_hash: string;
  freshness: "current" | "stale";
  obsidian_uri: string;
  table_index?: number;
}

const wordPattern = /\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+(?:[-_](?:(?!\p{Script=Han})[\p{L}\p{N}])+)*/gu;

function tokens(text: string) {
  const result: string[] = [];
  const words = text.normalize("NFKC").matchAll(wordPattern);
  for (const [word] of words) {
    if (/^\p{Script=Han}+$/u.test(word)) {
      const characters = [...word];
      result.push(...characters);
      for (let i = 1; i < characters.length; i++) result.push(characters[i - 1] + characters[i]);
      continue;
    }
    const lower = word.toLowerCase();
    result.push(lower);
    const parts = word.replace(/([\p{Ll}\d])(\p{Lu})/gu, "$1 $2")
      .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2").split(/[-_ ]+/).filter(Boolean);
    if (parts.length < 2) continue;
    result.push(...parts.map(part => part.toLowerCase()));
    result.push(parts.map(part => part[0]).join("").toLowerCase());
  }
  return result;
}

interface Entry {
  id: number;
  note: Note;
  text: string;
  normalized: string;
  line_start: number;
  line_end: number;
  length: number;
  terms: string[];
  field?: string;
  synthetic: boolean;
  table_index?: number;
}

export class SearchEngine {
  private readonly entries = new Map<string, { note: Note; items: Entry[] }>();
  private readonly postings = new Map<string, Map<Entry, number>>();
  private count = 0;
  private length = 0;
  private sequence = 0;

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
    for (const path of [...removed, ...changed.map(note => note.path)]) {
      const previous = this.entries.get(path);
      if (!previous) continue;
      for (const entry of previous.items) {
        for (const term of entry.terms) {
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
      const add = (text: string, line_start: number, line_end: number, field?: string, table_index?: number, synthetic = false) => {
        const normalized = normalize(text);
        if (!normalized) return;
        const terms = tokens(text);
        const frequencies = new Map<string, number>();
        for (const term of terms) frequencies.set(term, 1 + (frequencies.get(term) ?? 0));
        const entry = { id: this.sequence++, note, text, normalized, line_start, line_end, length: terms.length, terms: [...frequencies.keys()], field, table_index, synthetic };
        for (const [term, count] of frequencies) {
          const posting = this.postings.get(term) ?? new Map<Entry, number>();
          posting.set(entry, count);
          this.postings.set(term, posting);
        }
        items.push(entry);
        this.length += entry.length;
        this.count++;
      };
      const { headings, lines, metadata, tables } = note.parsed;
      const titleLine = headings[0]?.line_start ?? 1;
      for (const value of [basename(note.path).replace(/\.md$/i, ""), note.path]) {
        add(value, titleLine, titleLine, normalize(value), undefined, true);
      }
      for (const value of [...metadata.aliases, ...metadata.tags]) {
        const index = lines.slice(0, note.parsed.frontmatter_end).findIndex(line => normalize(line).includes(normalize(value)));
        const line = index < 0 ? titleLine : index + 1;
        add(value, line, line, normalize(value), undefined, true);
      }
      const byLine = new Map(headings.map(heading => [heading.line_start, heading.title]));
      lines.forEach((line, i) => {
        const heading = byLine.get(i + 1);
        add(line, i + 1, i + 1, heading === undefined ? undefined : normalize(heading));
      });
      for (const table of tables) {
        add(lines.slice(table.line_start - 1, table.line_end).join("\n"), table.line_start, table.line_end, undefined, table.table_index);
      }
      this.entries.set(note.path, { note, items });
    }
  }

  search(input: SearchInput, stale = new Set<string>()): SearchHit[] {
    const mode = input.mode ?? "auto";
    const query = mode === "exact" ? input.query.replace(/\r\n?/g, "\n") : input.query.trim();
    if (!query.trim() || query.length > 500) throw new Error("query must contain 1–500 characters");
    const limit = input.limit ?? 12;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("limit must be between 1 and 100");
    const pattern = normalize(query);
    const words = [...new Set([...pattern.matchAll(wordPattern)].map(match => match[0]))];
    const terms = [...new Set(tokens(query))];
    const eligible = (entry: Entry) =>
      (!input.course || entry.note.course === input.course) &&
      (!input.role || (input.role === "table" ? entry.table_index !== undefined : entry.note.role === input.role && entry.table_index === undefined));
    const scores = new Map<Entry, number>();
    const average = this.length / Math.max(1, this.count) || 1;
    if (mode !== "exact") {
      for (const term of terms) {
        const posting = this.postings.get(term);
        if (!posting) continue;
        const idf = Math.log(1 + (this.count - posting.size + 0.5) / (posting.size + 0.5));
        for (const [entry, frequency] of posting) {
          if (!eligible(entry)) continue;
          const bm25 = idf * (frequency * 2.2) / (frequency + 1.2 * (0.25 + 0.75 * entry.length / average));
          scores.set(entry, (scores.get(entry) ?? 0) + bm25);
        }
      }
    }
    const selected: { entry: Entry; score: number; type: SearchHit["match_type"]; start: number; end: number; excerpt: string }[] = [];
    for (const { items } of this.entries.values()) {
      for (const entry of items) {
        if (!eligible(entry) || (mode === "exact" && entry.synthetic)) continue;
        const bm25 = scores.get(entry) ?? 0;
        const field = mode === "auto" && entry.field?.startsWith(pattern) ? entry.field : undefined;
        const exactText = mode === "exact" ? entry.text : entry.normalized;
        const offset = exactText.indexOf(mode === "exact" ? query : pattern);
        const literal = offset >= 0 && mode !== "keyword" && (mode !== "exact" || !entry.synthetic);
        if (!field && !literal && !bm25) continue;
        if (mode === "exact" && !literal) continue;
        let start = entry.line_start;
        let end = entry.line_end;
        let excerpt = entry.text;
        if (mode === "exact" && entry.table_index !== undefined) {
          start += splitOffset(entry.text, offset);
          end = start + splitOffset(query, query.length);
          excerpt = entry.note.parsed.lines.slice(start - 1, end).join("\n");
        }
        const bonus = field ? field === pattern ? 100 : 65 : literal ? 30 : 0;
        const matchingWords = words.length > 1 ? words.filter(word => entry.normalized.includes(word)).length : 0;
        const mixedBonus = mode !== "exact" && matchingWords === words.length && words.length > 1 ? 25 : 0;
        // Use word boundaries for ranking without weakening the exact literal contract.
        const whole = offset >= 0 && !/[\p{L}\p{N}]/u.test(exactText[offset - 1] ?? "") &&
          !/[\p{L}\p{N}]/u.test(exactText[offset + query.length] ?? "");
        selected.push({ entry, start, end, excerpt: excerptAt(excerpt, query),
          score: bonus + mixedBonus + (whole ? 4 : 0) + Math.min(25, bm25) + (entry.table_index === undefined ? 0 : 0.1),
          type: field ? field === pattern ? "exact" : "prefix" : literal ? "exact" : "keyword" });
      }
    }
    if (mode === "exact" && query.includes("\n") && input.role !== "table") {
      const literal = query;
      for (const { note, items } of this.entries.values()) {
        const entry = items[0];
        if (!entry || !eligible(entry)) continue;
        const text = note.parsed.lines.join("\n");
        let offset = text.indexOf(literal);
        while (offset >= 0) {
          const start = 1 + splitOffset(text, offset);
          const end = start + splitOffset(literal, literal.length);
          selected.push({ entry, start, end, score: 30, type: "exact", excerpt: excerptAt(literal, literal) });
          offset = text.indexOf(literal, offset + literal.length);
        }
      }
    }
    selected.sort((a, b) => b.score - a.score || a.entry.note.path.localeCompare(b.entry.note.path) || a.start - b.start || a.entry.id - b.entry.id);
    const seen = new Set<string>();
    const hits: SearchHit[] = [];
    for (const { entry, start, end, excerpt, type } of selected) {
      const { note, table_index } = entry;
      const key = JSON.stringify([note.path, start, end, table_index]);
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({
        evidence_id: evidenceId({ path: note.path, content_hash: note.content_hash, line_start: start, line_end: end, table_index }),
        path: note.path, course: note.course, role: table_index === undefined ? note.role : "table",
        heading: headingAt(note.parsed, start), line_start: start, line_end: end, excerpt, match_type: type,
        content_hash: note.content_hash, freshness: stale.has(note.path) ? "stale" : "current",
        obsidian_uri: `obsidian://open?vault=${encodeURIComponent(this.vaultName)}&file=${encodeURIComponent(note.path)}`,
        ...(table_index === undefined ? {} : { table_index }),
      });
      if (hits.length >= limit) break;
    }
    return hits;
  }
}

const splitOffset = (text: string, offset: number) => text.slice(0, offset).split("\n").length - 1;

function excerptAt(text: string, query: string) {
  const index = Math.max(0, text.toLowerCase().indexOf(query.toLowerCase()));
  const start = Math.max(0, index - 120);
  const end = Math.min(text.length, start + 400);
  return `${start ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}
