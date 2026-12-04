import { parse } from "yaml";
import { vaultPath } from "./vault-path.ts";

export const splitLines = (text: string) => text.split(/\r\n|\n|\r/);
export const normalize = (text: string) => text.normalize("NFKC").toLowerCase().trim();

export interface Heading {
  title: string;
  level: number;
  line_start: number;
  line_end: number;
}

export interface WikiLink {
  target: string;
  heading?: string;
  block?: string;
  alias?: string;
  embed: boolean;
  line: number;
}

export interface MarkdownTable {
  table_index: number;
  heading: string | null;
  headers: string[];
  rows: string[][];
  line_start: number;
  line_end: number;
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function tableCells(line: string) {
  const cells: string[] = [];
  let cell = "";
  let escaped = false;
  let hasDelimiter = false;
  for (const character of line.trim()) {
    if (character === "|" && !escaped) {
      cells.push(cell.trim());
      cell = "";
      hasDelimiter = true;
    } else {
      cell += character;
    }
    escaped = character === "\\" && !escaped;
  }
  cells.push(cell.trim());
  if (!hasDelimiter) return null;
  if (cells[0] === "") cells.shift();
  if (cells.at(-1) === "" && !cell) cells.pop();
  return cells;
}

function parseDocument(text: string, onLinkPath?: (line: number, offset: number, path: string) => void) {
  const lines = splitLines(text);
  const headings: Heading[] = [];
  const links: WikiLink[] = [];
  const tables: MarkdownTable[] = [];
  const blocks = new Set<string>();
  const stack: Heading[] = [];
  const end = /^\uFEFF?---\s*$/.test(lines[0]) ? lines.findIndex((line, index) => index > 0 && /^(---|\.\.\.)\s*$/.test(line)) : -1;
  let frontmatter: Record<string, unknown> = {};
  if (end !== -1) {
    try {
      const value: unknown = parse(lines.slice(1, end).join("\n"), { maxAliasCount: 20 });
      if (value && typeof value === "object" && !Array.isArray(value)) frontmatter = value as typeof frontmatter;
    } catch { /* Invalid frontmatter does not prevent body indexing. */ }
  }
  const metadata = {
    course: strings(frontmatter.course)[0],
    type: strings(frontmatter.type)[0],
    tags: strings(frontmatter.tags),
    aliases: strings(frontmatter.aliases ?? frontmatter.alias),
  };
  let fence: string | undefined;
  let comment = false;
  let table: MarkdownTable | undefined;
  for (let i = end + 1; i < lines.length; i++) {
    const raw = lines[i];
    // Keep physical line numbers for tables and links inside Obsidian callouts.
    const line = raw.replace(/^(?: {0,3}>[ \t]?)+/, "");
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (marker && !comment) {
      fence = marker[1];
      table = undefined;
      continue;
    }
    if (/^(?: {4}|\t)/.test(line)) { table = undefined; continue; }
    let visible = "";
    let linkText = "";
    for (const segment of line.split(/(%%)/)) {
      if (segment === "%%") comment = !comment;
      else if (!comment) visible += segment;
      linkText += comment || segment === "%%" ? " ".repeat(segment.length) : segment;
    }
    const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/.exec(visible);
    const setext = /^ {0,3}(=+|-+)\s*$/.exec(line);
    const previous = lines[i - 1]?.replace(/^(?: {0,3}>[ \t]?)+/, "");
    const setextTitle = setext && i > end + 1 && previous?.trim() && !/^\s*(?:[#>|~`%]|[-+*]\s|\d+[.)]\s|\[!)/.test(previous);
    if (heading || (setextTitle && !comment && visible)) {
      const level = heading ? heading[1].length : setext![1][0] === "=" ? 1 : 2;
      const line_start = heading ? i + 1 : i;
      while (stack.length && stack.at(-1)!.level >= level) stack.pop()!.line_end = line_start - 1;
      const title = heading ? (heading[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trim() : previous.trim();
      const section = { title, level, line_start, line_end: lines.length };
      headings.push(section);
      stack.push(section);
    }
    linkText = linkText.replace(/(`+)(.*?)\1(?!`)/g, match => " ".repeat(match.length));
    for (const match of linkText.matchAll(/(!)?\[\[([^\]\n]+)\]\]/g)) {
      const escaped = linkText[match.index - 1] === "\\";
      if (escaped && !match[1]) continue;
      const [destination, alias] = match[2].split(/\\?\|/, 2);
      const hash = destination.indexOf("#");
      const target = hash < 0 ? destination : destination.slice(0, hash);
      const anchor = hash < 0 ? undefined : destination.slice(hash + 1).trim();
      onLinkPath?.(i, raw.length - line.length + match.index + (match[1] ? 3 : 2), target);
      links.push({
        target: vaultPath(target.trim()), alias, heading: anchor?.startsWith("^") ? undefined : anchor,
        block: anchor?.startsWith("^") ? anchor.slice(1) : undefined,
        embed: Boolean(match[1]) && !escaped, line: i + 1,
      });
    }
    const block = /(?:^|\s)\^([\w-]+)\s*$/.exec(visible);
    if (block) blocks.add(block[1]);
    const cells = tableCells(visible);
    if (table && !heading && cells && cells.length) {
      table.rows.push(cells);
      table.line_end = i + 1;
      continue;
    }
    table = undefined;
    const separator = cells && i + 1 < lines.length ? tableCells(lines[i + 1].replace(/^(?: {0,3}>[ \t]?)+/, "")) : null;
    if (cells?.length && separator?.length === cells.length && separator.every(cell => /^:?-+:?$/.test(cell))) {
      table = { table_index: tables.length + 1, heading: stack.at(-1)?.title ?? null, headers: cells, rows: [], line_start: i + 1, line_end: i + 2 };
      tables.push(table);
      i++;
    }
  }
  return { lines, metadata, headings, links, tables, blocks, frontmatter_end: end + 1 };
}

export function parseMarkdown(text: string) {
  return parseDocument(text);
}

export function normalizeWikiLinkPaths(text: string) {
  if (!text.includes("\\")) return text;
  const lines = text.split(/(\r\n|\n|\r)/);
  parseDocument(text, (line, offset, path) => {
    const raw = lines[line * 2];
    lines[line * 2] = raw.slice(0, offset) + vaultPath(path) + raw.slice(offset + path.length);
  });
  return lines.join("");
}

export type ParsedMarkdown = ReturnType<typeof parseMarkdown>;

export function headingAt(document: ParsedMarkdown, line: number) {
  for (let index = document.headings.length - 1; index >= 0; index--) {
    const heading = document.headings[index];
    if (heading.line_start <= line && line <= heading.line_end) return heading.title;
  }
  return null;
}
