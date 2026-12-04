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

export class EvidenceReader {
  private readonly scanner: VaultScanner;
  private readonly findNote: (path: string) => Note | undefined;
  private readonly stale: (path: string) => boolean;

  constructor(scanner: VaultScanner, findNote: (path: string) => Note | undefined, stale: (path: string) => boolean) {
    this.scanner = scanner;
    this.findNote = findNote;
    this.stale = stale;
  }

  private async load(input: EvidenceInput) {
    const reference = input.evidence_id ? decodeEvidence(input.evidence_id) : undefined;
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
    const freshness = (reference?.content_hash ?? indexed.content_hash) !== content_hash || this.stale(path) ? "stale" as const : "current" as const;
    return { freshness, path, reference, content_hash, parsed: indexed.content_hash === content_hash ? indexed.parsed : parseMarkdown(decode(file)) };
  }

  async read(input: EvidenceInput) {
    const data = await this.load(input);
    if (data.freshness === "gone") return data;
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
    let line_end = line_start - 1;
    let length = 0;
    const lines: string[] = [];
    for (const line of parsed.lines.slice(line_start - 1, Math.min(requestedEnd, line_start + maxLines - 1))) {
      if (length + line.length > maxCharacters) {
        if (lines.length === 0) throw new Error("One source line exceeds the evidence response limit");
        break;
      }
      lines.push(line);
      line_end++;
      length += line.length + 1;
    }
    return {
      path, content_hash, freshness, heading: headingAt(parsed, line_start), line_start, line_end,
      text: lines.join("\n"), truncated: line_end < requestedEnd,
      ...(line_end < requestedEnd ? { next_line: line_end + 1 } : {}),
      evidence_id: evidenceId({ path, content_hash, line_start, line_end }),
    };
  }

  async table(input: EvidenceInput & { table_index?: number }) {
    const data = await this.load(input);
    if (data.freshness === "gone") return data;
    const { parsed, reference, path, content_hash, freshness } = data;
    if (reference && reference.content_hash !== content_hash) return { path, content_hash, freshness, reason: "Source changed. Search again or read by path." };
    const index = input.table_index ?? reference?.table_index;
    if (index !== undefined && !positive(index)) throw new Error("table_index is 1-based");
    const table = index !== undefined ? parsed.tables[index - 1] : parsed.tables.find(item =>
      reference && item.line_start <= reference.line_end && item.line_end >= reference.line_start);
    if (!table) throw new Error("Table not found. Supply table_index or table evidence.");
    const { line_start, line_end } = table;
    return {
      ...table, path, freshness, content_hash,
      evidence_id: evidenceId({ path, content_hash, line_start, line_end, table_index: table.table_index }),
      markdown: parsed.lines.slice(line_start - 1, line_end).join("\n"),
      context_before: parsed.lines.slice(Math.max(0, line_start - 5), line_start - 1).join("\n"),
      context_after: parsed.lines.slice(line_end, line_end + 4).join("\n"),
    };
  }
}
