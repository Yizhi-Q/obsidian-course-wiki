import { headingAt, normalize, parseMarkdown } from "./markdown-parser.ts";
import { base64url, decode, fromBase64url, hash } from "./bytes.ts";
import { relativePath } from "./vault-path.ts";
import type { Note, VaultScanner } from "./vault-scanner.ts";

export interface EvidenceReference {
  path: string;
  content_hash: string;
  line_start: number;
  line_end: number;
  table_index?: number;
}

export interface EvidenceInput {
  evidence_id?: string;
  path?: string;
  heading?: string;
  line_start?: number;
  line_end?: number;
  context?: number;
  content_hash?: string;
  char_offset?: number;
  max_chars?: number;
}

export interface TableInput extends EvidenceInput {
  table_index?: number;
  row_start?: number;
  limit?: number;
}

export function evidenceId(reference: EvidenceReference) {
  const { path, content_hash, line_start, line_end, table_index } = reference;
  return base64url(JSON.stringify([relativePath(path), content_hash, line_start, line_end, table_index ?? null]));
}

export function decodeEvidence(id: string): EvidenceReference {
  if (id.length > 8192 || !/^[\w-]+$/.test(id)) throw new Error("Invalid evidence_id");
  try {
    const value: unknown = JSON.parse(fromBase64url(id));
    if (!Array.isArray(value) || value.length !== 5) throw new Error();
    const fields: unknown[] = value;
    const [path, content_hash, line_start, line_end, table_index] = fields;
    if (typeof path !== "string" || typeof content_hash !== "string" || !/^[a-f0-9]{64}$/.test(content_hash) ||
      !positive(line_start) || !positive(line_end) || line_end < line_start || (table_index !== null && !positive(table_index))) throw new Error();
    return { path: relativePath(path), content_hash, line_start, line_end, table_index: table_index ?? undefined };
  } catch {
    throw new Error("Invalid evidence_id");
  }
}

const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const maxLines = 200;
const maxCharacters = 48_000;
const tableBudget = 48_000;
const hashPattern = /^[a-f0-9]{64}$/;

export class EvidenceReader {
  private readonly scanner: VaultScanner;
  private readonly findNote: (path: string) => Note | undefined;
  private readonly stale: (path: string) => boolean;

  constructor(scanner: VaultScanner, findNote: (path: string) => Note | undefined, stale: (path: string) => boolean) {
    this.scanner = scanner;
    this.findNote = findNote;
    this.stale = stale;
  }

  private async load(input: EvidenceInput, offset = 0) {
    const reference = input.evidence_id ? decodeEvidence(input.evidence_id) : undefined;
    if (offset > 0 && !reference && input.content_hash === undefined) {
      throw new Error("Continue with the previous content_hash or evidence_id");
    }
    const requested = input.path ? relativePath(input.path) : undefined;
    const path = reference?.path ?? requested;
    if (!path) throw new Error("Provide evidence_id or path");
    if (reference && requested && requested !== path) throw new Error("evidence_id and path disagree");
    if (!path.includes("/") || !/\.md$/i.test(path)) throw new Error("Provide an indexed course Markdown path");
    const indexed = this.findNote(path);
    if (!indexed) return { freshness: "gone" as const, path };
    const file = await this.scanner.readFile(path);
    if (!file) return { freshness: "gone" as const, path };
    const content_hash = hash(file);
    if (input.content_hash !== undefined && !hashPattern.test(input.content_hash)) throw new Error("Invalid content_hash");
    if (input.content_hash !== undefined && input.content_hash !== content_hash) {
      return { path, content_hash, freshness: "stale" as const, reason: "Source changed. Re-read before continuing pagination." };
    }
    const freshness = (reference?.content_hash ?? indexed.content_hash) !== content_hash || this.stale(path) ? "stale" as const : "current" as const;
    return { freshness, path, reference, content_hash, parsed: indexed.content_hash === content_hash ? indexed.parsed : parseMarkdown(decode(file)) };
  }

  async read(input: EvidenceInput) {
    const data = await this.load(input, input.char_offset);
    if (!("parsed" in data) || !data.parsed) return data;
    const { parsed, reference, path, content_hash, freshness } = data;
    // Old offsets are not used against a different version.
    if (reference && reference.content_hash !== content_hash) return { path, content_hash, freshness, reason: "Source changed. Search again or read by path." };
    const section = input.heading ? parsed.headings.find(heading => normalize(heading.title) === normalize(input.heading!)) : undefined;
    if (input.heading && !section) throw new Error("Heading not found");
    const start = input.line_start ?? reference?.line_start ?? section?.line_start ?? 1;
    const end = input.line_end ?? reference?.line_end ?? section?.line_end ?? (input.line_start ? start : parsed.lines.length);
    if (!positive(start) || !positive(end) || end < start || start > parsed.lines.length) throw new Error("Invalid evidence line range");
    const context = input.context ?? 0;
    if (!Number.isSafeInteger(context) || context < 0 || context > 30) throw new Error("context must be between 0 and 30");
    const line_start = Math.max(1, start - context);
    const requestedEnd = Math.min(parsed.lines.length, end + context);
    const char_offset = input.char_offset ?? 0;
    const budget = input.max_chars ?? maxCharacters;
    if (!positive(budget) || budget > maxCharacters) throw new Error("max_chars must be between 1 and 48000");
    if (!Number.isSafeInteger(char_offset) || char_offset < 0 || char_offset > parsed.lines[line_start - 1].length || (char_offset > 0 && context)) {
      throw new Error("Invalid char_offset. Continue on the same line with context 0.");
    }
    let line_end = line_start - 1;
    let length = 0;
    const lines: string[] = [];
    let next_char_offset: number | undefined;
    for (const raw of parsed.lines.slice(line_start - 1, Math.min(requestedEnd, line_start + maxLines - 1))) {
      const line = lines.length ? raw : raw.slice(char_offset);
      if (length + line.length > budget) {
        if (!lines.length) {
          const splitSurrogate = /[\uD800-\uDBFF]/u.test(line[budget - 1]) && /[\uDC00-\uDFFF]/u.test(line[budget]);
          const cut = splitSurrogate ? budget > 1 ? budget - 1 : 2 : budget;
          next_char_offset = char_offset + cut < raw.length ? char_offset + cut : undefined;
          lines.push(line.slice(0, cut));
          line_end++;
        }
        break;
      }
      lines.push(line);
      line_end++;
      length += line.length + 1;
    }
    return {
      path, content_hash, freshness, heading: headingAt(parsed, line_start), line_start, line_end,
      text: lines.join("\n"), truncated: next_char_offset !== undefined || line_end < requestedEnd,
      ...(next_char_offset !== undefined ? { char_offset, next_char_offset } : line_end < requestedEnd ? { next_line: line_end + 1 } : {}),
      evidence_id: evidenceId({ path, content_hash, line_start, line_end }),
    };
  }

  async table(input: TableInput) {
    const data = await this.load(input, input.row_start);
    if (!("parsed" in data) || !data.parsed) return data;
    const { parsed, reference, path, content_hash, freshness } = data;
    if (reference && reference.content_hash !== content_hash) return { path, content_hash, freshness, reason: "Source changed. Search again or read by path." };
    const index = input.table_index ?? reference?.table_index;
    if (index !== undefined && !positive(index)) throw new Error("table_index is 1-based");
    const table = index !== undefined ? parsed.tables[index - 1] : parsed.tables.find(item =>
      reference && item.line_start <= reference.line_end && item.line_end >= reference.line_start);
    if (!table) throw new Error("Table not found. Supply table_index or table evidence.");
    const { line_start, line_end, table_index, heading, structure } = table;
    const total_rows = structure === "ambiguous" ? line_end - line_start - 1 : table.rows.length;
    const row_start = input.row_start ?? 0;
    const limit = input.limit ?? 40;
    if (!Number.isSafeInteger(row_start) || row_start < 0 || row_start > total_rows) throw new Error("row_start is outside the table");
    if (!positive(limit) || limit > 200) throw new Error("limit must be between 1 and 200");
    const common = {
      path, freshness, content_hash, heading, table_index, line_start, line_end, row_start, total_rows,
      evidence_id: evidenceId({ path, content_hash, line_start, line_end, table_index: table.table_index }),
    };
    const raw = (start: number, end: number) => parsed.lines.slice(start - 1, end).join("\n");
    if (structure) {
      const markdown = raw(line_start, line_end);
      const truncated = wireLength(markdown) > tableBudget;
      return { ...common, structure, headers: [], rows: [], returned_rows: 0, truncated, ...(truncated ? {} : { markdown }) };
    }
    const rows: string[][] = [];
    const headers = wireLength(table.headers) <= tableBudget / 2 ? table.headers : [];
    let remaining = tableBudget - wireLength(headers);
    for (const row of table.rows.slice(row_start, row_start + limit)) {
      remaining -= wireLength(row) + 1;
      if (remaining < 0) break;
      rows.push(row);
    }
    const oversized_row = !rows.length && row_start < total_rows ? line_start + 2 + row_start : undefined;
    const next = row_start + rows.length + Number(oversized_row !== undefined);
    const next_row = next < total_rows ? next : undefined;
    const truncated = next_row !== undefined || oversized_row !== undefined || !headers.length;
    const result = {
      ...common, headers, rows, returned_rows: rows.length, truncated,
      ...(next_row === undefined ? {} : { next_row }),
      ...(oversized_row === undefined ? {} : { oversized_row }),
      ...(headers.length ? {} : { oversized_header: line_start }),
    };
    if (truncated || row_start > 0) return result;
    const markdown = raw(line_start, line_end);
    const context_before = raw(Math.max(1, line_start - 4), line_start - 1);
    const context_after = raw(line_end + 1, line_end + 4);
    const extra = { markdown, context_before, context_after };
    return wireLength(extra) <= remaining ? { ...result, ...extra } : result;
  }
}

const wireLength = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
