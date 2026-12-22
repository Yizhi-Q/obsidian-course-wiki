import { parseMarkdown } from "../core/markdown-parser.ts";

type Position = { line: number; ch: number };
export type ContextScope = "note" | "heading" | "selection";

export function captureContext(value: string, scope: ContextScope, from: Position, to: Position) {
  const lines = value.split(/\r\n?|\n/);
  let start = 0;
  let body: string;
  if (scope === "selection") {
    start = from.line;
    if (start < 0 || to.line >= lines.length || start > to.line ||
        from.ch < 0 || from.ch > lines[start].length || to.ch < 0 || to.ch > lines[to.line].length) return;
    const selected = lines.slice(start, to.line + 1);
    selected[selected.length - 1] = lines[to.line].slice(0, to.ch);
    selected[0] = selected[0].slice(from.ch);
    body = selected.join("\n");
  } else if (scope === "heading") {
    const line = from.line + 1;
    // A quoted heading must never capture text outside its block.
    const depth = (row: string) => row.match(/^(?: {0,3}>[ \t]?)+/)?.[0].match(/>/g)?.length ?? 0;
    const heading = parseMarkdown(value).headings.reverse().find(h => h.line_start <= line && line <= h.line_end);
    if (!heading) return;
    start = heading.line_start - 1;
    const level = depth(lines[start]);
    let end = heading.line_end;
    if (level > 0) {
      end = start;
      while (end < heading.line_end && depth(lines[end]) >= level) end++;
      if (line > end) return;
    }
    body = lines.slice(start, end).join("\n");
  } else {
    body = lines.join("\n");
  }
  const text = body.slice(0, 8000).replace(/[\uD800-\uDBFF]$/, "");
  if (!text.trim()) return;
  const count = text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length;
  return { scope, text, line_start: start + 1, line_end: start + count, truncated: text.length < body.length };
}

type Snapshot = NonNullable<ReturnType<typeof captureContext>> & { path: string; related: string[] };

export class SharedContext {
  private pending?: { snapshot: Snapshot; until: number };
  private timer?: number;

  constructor(private changed: () => void) {}

  get active() { return Boolean(this.pending && Date.now() < this.pending.until); }

  clear() {
    if (!this.pending) return;
    this.pending = undefined;
    window.clearTimeout(this.timer);
    this.changed();
  }

  share(snapshot: Snapshot) {
    this.clear();
    const lifetime = 5 * 60_000;
    this.pending = { snapshot, until: Date.now() + lifetime };
    this.timer = window.setTimeout(() => this.clear(), lifetime);
    this.changed();
  }

  // Consume synchronously so two clients cannot both receive the snapshot.
  take(allowed: (path: string) => boolean) {
    const pending = this.pending;
    this.clear();
    if (!pending || Date.now() >= pending.until || !allowed(pending.snapshot.path)) {
      return { available: false, reason: "not_shared" };
    }
    return { available: true, ...pending.snapshot, related: pending.snapshot.related.filter(allowed), expires_at: new Date(pending.until).toISOString() };
  }
}
