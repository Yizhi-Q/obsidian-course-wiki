import manifest from "../../manifest.json" with { type: "json" };
import type { CourseWiki } from "../core/course-wiki.ts";
import { roles } from "../core/vault-scanner.ts";
import { prompts, promptText } from "./prompts.ts";
import type { SearchInput } from "../core/search-engine.ts";
import type { Citation } from "../core/wiki-manager.ts";

export const serverInfo: { name: string; version: string } = { name: manifest.id, version: manifest.version };
export const protocolVersions = ["2025-11-25", "2025-06-18", "2025-03-26"];

type ObjectValue = Record<string, unknown>;
type Id = string | number | null;
type Schema = { anyOf: Schema[] } | { type: "string" | "integer" | "array" | "object" | "null"; enum?: readonly string[]; minimum?: number; maximum?: number; maxLength?: number; maxItems?: number; items?: Schema; properties?: Record<string, Schema>; required?: string[]; additionalProperties?: boolean };

const string = { type: "string", maxLength: 8192 } as const;
const integer = { type: "integer", minimum: 1 } as const;
const offset = { type: "integer", minimum: 0 } as const;
const paramsSchema = (properties: Record<string, Schema>, required: string[] = []): Schema =>
  ({ type: "object", properties, required, additionalProperties: false });
const evidence = { evidence_id: string, path: string, content_hash: { ...string, maxLength: 64 } };

export const tools = [
  { name: "wiki_list_courses", description: "List courses, index size and change counts.", inputSchema: paramsSchema({}) },
  { name: "wiki_scan_changes", description: "Compare original sources and report source_changed and page_edited separately.", inputSchema: paramsSchema({ course: string }) },
  { name: "wiki_search", description: "Search course evidence. exact uses case-sensitive literal source text. table hits expose table_index.", inputSchema: paramsSchema({
    query: { ...string, maxLength: 500 }, course: string, role: { ...string, enum: [...roles, "table"] }, tag: string,
    mode: { ...string, enum: ["auto", "exact", "keyword"] }, limit: { ...integer, maximum: 100 },
  }, ["query"]) },
  { name: "wiki_read_evidence", description: "Read bounded source lines by evidence_id or path. Continue char_offset with the previous content_hash or evidence_id.", inputSchema: paramsSchema({
    ...evidence, heading: string, line_start: integer, line_end: integer, context: { ...offset, maximum: 30 },
    char_offset: offset, max_chars: { ...integer, maximum: 48_000 },
  }) },
  { name: "wiki_read_table", description: "Read a Markdown table by evidence_id or path plus 1-based table_index. Follow next_row with row_start and content_hash until complete.", inputSchema: paramsSchema({
    ...evidence, table_index: integer, row_start: offset, limit: { ...integer, maximum: 200 },
  }) },
  { name: "wiki_related", description: "Resolve outgoing links, backlinks and embeds for one indexed Markdown path.", inputSchema: paramsSchema({ path: string }, ["path"]) },
  { name: "wiki_write_page", description: "Write Markdown to a path relative to the course Wiki. Pass expected_page_hash from your page read, or null for a new page. Requires MCP writes to be enabled.", inputSchema: paramsSchema({
    course: string, relative_path: string, content: { ...string, maxLength: 2_000_000 },
    section_id: { ...string, maxLength: 80 }, section_title: { ...string, maxLength: 200 },
    expected_page_hash: { anyOf: [{ type: "string", maxLength: 64 }, { type: "null" }] }, cited_sources: {
      type: "array", maxItems: 500, items: { anyOf: [string, paramsSchema({ path: string, content_hash: string }, ["path"])] },
    },
  }, ["course", "relative_path", "content"]) },
  { name: "wiki_verify", description: "Report missing index, orphan concepts, broken links, stale pages and uncovered sources.", inputSchema: paramsSchema({ course: string }, ["course"]) },
].map(tool => ({ ...tool, annotations: { readOnlyHint: tool.name !== "wiki_write_page" } }));

export const rpcError = (id: Id, code: number, message: string) => ({ jsonrpc: "2.0" as const, id, error: { code, message } });
export const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
export const record = (value: unknown): value is ObjectValue => value !== null && typeof value === "object" && !Array.isArray(value);
export const writeEnabledKey = "course-wiki/write-enabled";

function valid(value: unknown, schema: Schema): boolean {
  if ("anyOf" in schema) return schema.anyOf.some(option => valid(value, option));
  switch (schema.type) {
    case "null": return value === null;
    case "string": return typeof value === "string" && value.length <= (schema.maxLength ?? Infinity) && (!schema.enum || schema.enum.includes(value));
    case "integer": return typeof value === "number" && Number.isSafeInteger(value) && value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
    case "array": return Array.isArray(value) && value.length <= (schema.maxItems ?? Infinity) && value.every(item => valid(item, schema.items!));
    case "object":
      return record(value) && (schema.required ?? []).every(key => Object.hasOwn(value, key)) &&
        Object.entries(value).every(([key, item]) => {
          const properties = schema.properties ?? {};
          return Object.hasOwn(properties, key) ? valid(item, properties[key]) : schema.additionalProperties !== false;
        });
  }
}

const courseUri = "course-wiki://courses";
const evidencePrefix = "course-wiki://evidence/";

export interface ToolActivity {
  tool: string;
  completed: number;
  duration: number;
  ok: boolean;
}

export class Protocol {
  private readonly wiki: CourseWiki;
  private readonly allowWrite: () => boolean;

  constructor(wiki: CourseWiki, allowWrite: () => boolean, private readonly onActivity?: (entry: ToolActivity) => void) {
    this.wiki = wiki;
    this.allowWrite = allowWrite;
  }

  async handle(message: unknown) {
    if (record(message) && message.jsonrpc === "2.0" && !Object.hasOwn(message, "method") && Object.hasOwn(message, "id") &&
      (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))) return undefined;
    if (!record(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string" ||
      (Object.hasOwn(message, "id") && typeof message.id !== "string" && typeof message.id !== "number")) {
      return rpcError(null, -32600, "Invalid Request");
    }
    const { method } = message;
    if (!Object.hasOwn(message, "id")) return undefined; // Notifications never emit a JSON-RPC reply.
    const id = message.id as Id;
    if (message.params !== undefined && !record(message.params)) return rpcError(id, -32602, "Invalid params");
    const params = message.params ?? {};
    const result = (value: unknown) => ({ jsonrpc: "2.0" as const, id, result: value });
    try {
      switch (method) {
        case "initialize":
          if (typeof params.protocolVersion !== "string" || !record(params.capabilities) || !record(params.clientInfo)) return rpcError(id, -32602, "Invalid initialize params");
          return result({
            protocolVersion: protocolVersions.includes(params.protocolVersion) ? params.protocolVersion : "2025-11-25",
            capabilities: { tools: {}, prompts: {}, resources: {} },
            serverInfo,
            _meta: { [writeEnabledKey]: this.allowWrite() },
            instructions: "Navigate the Wiki, verify facts against original Markdown, and use complete source tables and exact line citations.",
          });
        case "ping": return result({});
        case "tools/list": return result({ tools });
        case "prompts/list": return result({ prompts });
        case "prompts/get": {
          if (typeof params.name !== "string" || (params.arguments !== undefined && !record(params.arguments))) return rpcError(id, -32602, "Invalid prompt params");
          try {
            const text = promptText(params.name, params.arguments ?? {});
            return result({ messages: [{ role: "user", content: { type: "text", text } }] });
          } catch (error) {
            return rpcError(id, -32602, errorMessage(error));
          }
        }
        case "resources/list":
          return result({ resources: [{ uri: courseUri, name: "Course coverage", mimeType: "application/json" }] });
        case "resources/templates/list":
          return result({ resourceTemplates: [{ uriTemplate: evidencePrefix + "{evidence_id}", name: "Source evidence", mimeType: "application/json" }] });
        case "resources/read": {
          if (typeof params.uri !== "string" || (params.uri !== courseUri && !params.uri.startsWith(evidencePrefix))) {
            return rpcError(id, -32002, "Resource not found");
          }
          await this.wiki.refresh(false);
          const value = params.uri === courseUri
            ? await Promise.all(this.wiki.list().map(async item => ({ ...item, health: await this.wiki.verify(item.course) })))
            : await this.wiki.reader.read({ evidence_id: params.uri.slice(evidencePrefix.length) });
          return result({ contents: [{ uri: params.uri, mimeType: "application/json", text: JSON.stringify(value) }] });
        }
        case "tools/call": {
          const tool = tools.find(candidate => candidate.name === params.name);
          const args = params.arguments ?? {};
          if (!tool) return rpcError(id, -32602, "Unknown tool or invalid tool arguments");
          const started = Date.now();
          let ok = false;
          try {
            if (!record(args) || !valid(args, tool.inputSchema)) return rpcError(id, -32602, "Unknown tool or invalid tool arguments");
            const value = await this.call(tool.name, args);
            const structuredContent = Array.isArray(value) ? { items: value } : value;
            const json = JSON.stringify(structuredContent);
            const content = [{ type: "text", text: json }];
            ok = true;
            return result(tool.name === "wiki_read_table" && json.length > 12_000 ? { content } : { content, structuredContent });
          } catch (error) {
            return result({ isError: true, content: [{ type: "text", text: errorMessage(error) }] });
          } finally {
            const completed = Date.now();
            this.onActivity?.({ tool: tool.name, completed, duration: Math.max(0, completed - started), ok });
          }
        }
        default: return rpcError(id, -32601, "Method not found");
      }
    } catch (error) {
      return rpcError(id, -32603, errorMessage(error));
    }
  }

  private async call(name: string, args: ObjectValue) {
    if (name === "wiki_write_page" && !this.allowWrite()) throw new Error("MCP writes are disabled");
    if (name !== "wiki_write_page") {
      if (name === "wiki_scan_changes" || name === "wiki_verify") await this.wiki.refreshExternal();
      else await this.wiki.refresh(false);
    }
    switch (name) {
      case "wiki_list_courses": return this.wiki.list().map(({ changes, ...course }) => ({
        ...course, added: changes.added.length, modified: changes.modified.length, deleted: changes.deleted.length, stale: changes.stale.length,
        source_changed: changes.source_changed.length, page_edited: changes.page_edited.length,
        ...(changes.state_error ? { state_error: changes.state_error } : {}),
      }));
      case "wiki_scan_changes": return typeof args.course === "string" ? this.wiki.changes(args.course) : this.wiki.changes();
      case "wiki_search": return this.wiki.search(args as unknown as SearchInput);
      case "wiki_read_evidence": return this.wiki.reader.read(args);
      case "wiki_read_table": return this.wiki.reader.table(args);
      case "wiki_related": return this.wiki.related(args.path as string);
      case "wiki_write_page": return this.wiki.writePage(args.course as string, args.relative_path as string, args.content as string,
        args.cited_sources as (string | Citation)[] | undefined, args.expected_page_hash as string | null | undefined,
        { section_id: args.section_id as string | undefined, section_title: args.section_title as string | undefined });
      case "wiki_verify": return this.wiki.verify(args.course as string);
      default: throw new Error("Unknown tool");
    }
  }
}
