import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { cp, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { setTimeout, clearTimeout } from "node:timers";
import { Ajv } from "ajv";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { NodeVaultStore } from "../cli/vault-store.mts";
import { readHttpJson, requestHttp } from "../cli/http-client.mts";
import { decodeEvidence, evidenceId } from "../src/core/evidence-reader.ts";
import type { CitedSource } from "../src/core/search-engine.ts";
import { CourseWiki } from "../src/core/course-wiki.ts";
import { hash } from "../src/core/bytes.ts";
import { HttpMcp, type HttpRuntime } from "../src/mcp/http.ts";
import { bridgeRoot, pathHeader } from "../src/mcp/config.ts";
import { Protocol } from "../src/mcp/protocol.ts";
import { emptyVault, fixture, lecture, original } from "./fixture.ts";

const runtime: HttpRuntime = {
  timingSafeEqual,
  createServer,
  scheduleTimeout(callback, delay) {
    const timer = setTimeout(callback, delay);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

const stdioEntry = fileURLToPath(new URL("../dist/course-wiki-mcp.mjs", import.meta.url));
const identity = { name: "course-wiki-interop-test", version: "1.0.0" };

async function exercise(client: Client) {
  assert.equal(client.getServerVersion()?.name, "course-wiki");
  await client.ping();
  assert.equal((await client.listTools()).tools.length, 9);
  const context = await client.callTool({ name: "wiki_get_context" });
  assert.equal(context.isError, undefined);
  assert.deepEqual(context.structuredContent, { available: false, reason: "standalone" });
  assert.equal((await client.listPrompts()).prompts.length, 2);
  const compile = await client.getPrompt({ name: "compile_course_wiki", arguments: { course: "DEMO101" } });
  assert.match(compile.messages[0].content.type === "text" ? compile.messages[0].content.text : "", /Coverage\.md/);
  const query = await client.getPrompt({ name: "query_course_wiki", arguments: { course: "DEMO101", question: "What is ViT?" } });
  assert.match(query.messages[0].content.type === "text" ? query.messages[0].content.text : "", /wiki_read_evidence/);
  assert.equal((await client.listResources()).resources[0].uri, "course-wiki://courses");
  assert.equal((await client.listResourceTemplates()).resourceTemplates.length, 1);
  const resource = (await client.readResource({ uri: "course-wiki://courses" })).contents[0];
  assert.ok("text" in resource && typeof resource.text === "string");
  const coverage = JSON.parse(resource.text) as { course: string }[];
  assert.ok(coverage.some(item => item.course === "DEMO101"));
  const courses = await client.callTool({ name: "wiki_list_courses" });
  assert.ok(Array.isArray((courses.structuredContent as { items?: unknown[] }).items));
  const changes = await client.callTool({ name: "wiki_scan_changes", arguments: { course: "DEMO101" } });
  assert.ok((changes.structuredContent as { added: string[] }).added.includes(lecture));
  const search = await client.callTool({ name: "wiki_search", arguments: { query: "ViT", role: "table", mode: "exact" } });
  const { evidence_id } = (search.structuredContent as { items: { evidence_id: string }[] }).items[0];
  const evidence = await client.callTool({ name: "wiki_read_evidence", arguments: { evidence_id } });
  assert.equal((evidence.structuredContent as { freshness: string }).freshness, "current");
  const table = await client.callTool({ name: "wiki_read_table", arguments: { evidence_id } });
  assert.equal((table.structuredContent as { rows: string[][] }).rows.length, 3);
  const proof = (await client.readResource({ uri: `course-wiki://evidence/${evidence_id}` })).contents[0];
  assert.ok("text" in proof && typeof proof.text === "string");
  assert.equal((JSON.parse(proof.text) as { path: string }).path, lecture);
  const related = await client.callTool({ name: "wiki_related", arguments: { path: lecture } });
  assert.equal((related.structuredContent as { embeds: unknown[] }).embeds.length, 1);
  const report = await client.callTool({ name: "wiki_verify", arguments: { course: "DEMO101" } });
  assert.equal((report.structuredContent as { index_path: string | null }).index_path, null);
  await assert.rejects(client.callTool({ name: "wiki_search", arguments: { query: "ViT", limit: 0 } }), /invalid tool arguments/i);
}

function writePage(client: Client, relative_path = "New.md") {
  return client.callTool({ name: "wiki_write_page", arguments: {
    course: "DEMO101", relative_path, content: "# Wiki page", cited_sources: [lecture],
  } });
}

function startStdio(t: TestContext, root: string, args: string[], env?: Record<string, string>) {
  const client = new Client(identity);
  const transport = new StdioClientTransport({ command: process.execPath, args: [stdioEntry, "--vault", root, ...args], env, stderr: "pipe" });
  t.after(() => client.close());
  return { client, transport };
}

void test("SDK Streamable HTTP end to end with authorization and write gating", async t => {
  const data = await fixture();
  t.after(data.close);
  const store = new NodeVaultStore(data.root);
  const wiki = new CourseWiki(store);
  let writeEnabled = false;
  const http = new HttpMcp(new Protocol(wiki, () => writeEnabled), hash(bridgeRoot(await store.canonicalRoot(), process.platform === "win32")), runtime);
  await http.start(0, "test-bearer");
  t.after(() => http.stop());
  const url = new URL(http.url!);
  const client = new Client(identity);
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: "Bearer test-bearer" } } }));
  t.after(() => client.close());
  await exercise(client);
  assert.equal((await writePage(client)).isError, true);
  writeEnabled = true;
  assert.equal((await writePage(client, "../Outside.md")).isError, true);
  assert.equal((await writePage(client)).isError, undefined);
  assert.equal(await readFile(join(data.root, "DEMO101/Wiki/New.md"), "utf8"), "# Wiki page");

  const post = async (headers: Record<string, string> = {}, body = JSON.stringify({ jsonrpc: "2.0", id: 10, method: "ping" })) => {
    const response = await requestHttp(url, { method: "POST", headers: {
      Accept: "application/json, text/event-stream", "Content-Type": "application/json", Authorization: "Bearer test-bearer", ...headers,
    }, body });
    response.resume();
    return response.statusCode;
  };
  assert.equal(await post({ Authorization: "Bearer invalid" }), 401);
  assert.equal(await post({ Origin: "https://website.invalid" }), 403);
  assert.equal(await post({ Origin: url.origin }), 200);
  assert.equal(await post({ "MCP-Protocol-Version": "invalid" }), 400);
  assert.equal(await post({}, "{"), 400);
  assert.equal(await post({}, '{"jsonrpc":"2.0","method":"notifications/initialized"}'), 202);
  const rebinding = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(url, { method: "GET", headers: { Host: `website.invalid:${url.port}` } }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(rebinding, 403);
  const second = new HttpMcp(new Protocol(wiki, () => false), "other", runtime);
  await assert.rejects(second.start(Number(url.port)), /already in use/);
});

void test("SDK stdio automatically falls back to headless, read-only by default", async t => {
  const data = await fixture();
  t.after(data.close);
  const { client, transport } = startStdio(t, data.root, ["--port", "1", "--exclude", "ignore-*"]);
  await client.connect(transport);
  await exercise(client);
  assert.equal((await writePage(client)).isError, true);
});

void test("headerless HTTP supports legacy batches and newer revisions reject them", async t => {
  const data = await fixture();
  t.after(data.close);
  const wiki = new CourseWiki(new NodeVaultStore(data.root));
  const http = new HttpMcp(new Protocol(wiki, () => false), "fixture", runtime);
  await http.start(0);
  t.after(() => http.stop());
  const message = (method: string, id?: number) => ({ jsonrpc: "2.0", method, id });
  const post = (body: unknown, version?: string) => requestHttp(new URL(http.url!), {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      ...(version ? { "MCP-Protocol-Version": version } : {}),
    },
    body: JSON.stringify(body),
  });
  const notification = message("notifications/initialized");
  const list = message("tools/list", 1);
  const ping = message("ping", 2);
  const old = await readHttpJson(await post([notification, list, ping])) as { id: number; result: { tools: object[] } }[];
  assert.deepEqual(old.map(reply => reply.id), [1, 2]);
  assert.ok(old[0].result.tools.every(tool => !Object.hasOwn(tool, "outputSchema")));
  const accepted = await post([notification]);
  accepted.resume();
  assert.equal(accepted.statusCode, 202);
  for (const version of ["2025-06-18", "2025-11-25"]) {
    const reply = await readHttpJson(await post([list, ping], version)) as { error: { code: number } };
    assert.equal(reply.error.code, -32600);
  }
});

void test("stdio discovers configured plugin port, uses plugin exclusions and respects plugin auth and writes", async t => {
  const data = await fixture();
  t.after(data.close);
  const store = new NodeVaultStore(data.root, "Plugin Vault Name");
  const wiki = new CourseWiki(store, ["ignore-*"]);
  const shared = {
    available: true, scope: "heading", path: lecture, line_start: 7, line_end: 8, text: "# Vision\nCNN使用卷积",
    truncated: false, expires_at: "2026-12-22T12:05:00.000Z", related: [],
  };
  const protocol = new Protocol(wiki, () => false, undefined, () => Promise.resolve(shared));
  const http = new HttpMcp(protocol, hash(bridgeRoot(await store.canonicalRoot(), process.platform === "win32")), runtime);
  await http.start(0, "test-bearer");
  t.after(() => http.stop());
  await data.write("Custom Config/plugins/course-wiki/data.json", JSON.stringify({ port: Number(new URL(http.url!).port), exclusions: ["ignore-*", 123] }));
  await data.write("Custom Config/Private fixture.md", "# Excluded config folder");
  const config = ["--config-dir", "Custom Config"];
  const refused = startStdio(t, data.root, config, { COURSE_WIKI_TOKEN: "" });
  await assert.rejects(refused.client.connect(refused.transport), /COURSE_WIKI_TOKEN/);
  const bridge = startStdio(t, data.root, [...config, "--allow-write"], { COURSE_WIKI_TOKEN: "test-bearer" });
  await bridge.client.connect(bridge.transport);
  assert.deepEqual((await bridge.client.callTool({ name: "wiki_get_context" })).structuredContent, shared);
  const search = await bridge.client.callTool({ name: "wiki_search", arguments: { query: "ViT", limit: 1 } });
  const { obsidian_uri } = (search.structuredContent as { items: { obsidian_uri: string }[] }).items[0];
  assert.equal(new URL(obsidian_uri).searchParams.get("vault"), "Plugin Vault Name");
  assert.equal((await writePage(bridge.client)).isError, true);
  const headless = startStdio(t, data.root, [...config, "--standalone", "--allow-write"]);
  await headless.client.connect(headless.transport);
  const courses = await headless.client.callTool({ name: "wiki_list_courses" });
  const { items } = courses.structuredContent as { items: { course: string; notes: number }[] };
  assert.deepEqual(items.map(({ course, notes }) => ({ course, notes })), [{ course: ".", notes: 1 }, { course: "DEMO101", notes: 7 }, { course: "DEMO202", notes: 1 }]);
  assert.equal((await writePage(headless.client, "../Outside.md")).isError, true);
  assert.equal((await writePage(headless.client)).isError, undefined);
});

void test("stdio falls back when bridge discovery redirects and the Node transport aborts while reading", async t => {
  const data = await fixture();
  t.after(data.close);
  const store = new NodeVaultStore(data.root);
  const vaultHash = hash(bridgeRoot(await store.canonicalRoot(), process.platform === "win32"));
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? "");
    if (req.url === "/slow") {
      res.writeHead(200, { "Content-Type": "application/json" }).flushHeaders();
      return;
    }
    res.writeHead(302, { Location: "/slow", [pathHeader]: vaultHash }).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const { client, transport } = startStdio(t, data.root, ["--port", String(address.port)]);
  await client.connect(transport);
  await client.ping();
  assert.deepEqual(requests, ["/mcp"]);
  const controller = new AbortController();
  const response = await requestHttp(new URL(`http://127.0.0.1:${address.port}/slow`), { method: "GET", signal: controller.signal });
  const json = readHttpJson(response);
  controller.abort();
  await assert.rejects(json, /aborted/i);
});

void test("tools/list advertises interoperable write schemas and writes reject stale citation and page hashes", async t => {
  const data = await fixture();
  t.after(data.close);
  const { client, transport } = startStdio(t, data.root, ["--standalone", "--allow-write"]);
  await client.connect(transport);
  const tool = (await client.listTools()).tools.find(item => item.name === "wiki_write_page");
  assert.ok(tool);
  const validate = new Ajv().compile(tool.inputSchema);
  const original = await readFile(join(data.root, lecture), "utf8");
  const citation = { path: lecture, content_hash: hash(original) };
  const args = { course: "DEMO101", relative_path: "Contract.md", content: "# Contract", expected_page_hash: null };
  assert.ok(validate({ ...args, cited_sources: [lecture] }));
  assert.ok(validate({ ...args, cited_sources: [citation] }));
  assert.ok(validate({ ...args, expected_page_hash: "" }));
  assert.ok(validate({ ...args, expected_page_hash: hash("page") }));
  assert.equal(validate({ ...args, cited_sources: [10] }), false);
  assert.equal(validate({ ...args, cited_sources: [{ path: lecture, content_hash: 10 }] }), false);
  assert.equal(validate({ ...args, expected_page_hash: [] }), false);

  await data.write(lecture, original + "\nChanged after evidence was read.");
  const write = (fields: Record<string, unknown>) => client.callTool({ name: "wiki_write_page", arguments: { ...args, ...fields } });
  const stale = await write({ cited_sources: [citation] });
  assert.equal(stale.isError, true);
  assert.match(JSON.stringify(stale.content), /Citation changed/);
  const created = await write({ cited_sources: [lecture] });
  assert.equal(created.isError, undefined);
  const page = "DEMO101/Wiki/Contract.md";
  await data.write(page, "# Manual note after client read");
  const conflict = await write({ expected_page_hash: hash(args.content), content: "# Overwrite" });
  assert.equal(conflict.isError, true);
  assert.match(JSON.stringify(conflict.content), /Wiki page conflict/);
  assert.equal(await readFile(join(data.root, page), "utf8"), "# Manual note after client read");
});

void test("headless stdio reads configured course folders and repeatable overrides", async t => {
  const data = await fixture();
  t.after(data.close);
  await data.write("Courses/CS101/Lecture.md", "# Nested Algebra");
  await data.write("Courses/CS102/Wiki/Concept.md", "# Nested Geometry");
  await data.write("Courses/Parent.md", "# Parent note");
  await data.write("2025/CS101/Lecture.md", "# Earlier term");
  await data.write("2026/CS101/Lecture.md", "# Later term");
  await data.write("Custom Config/plugins/course-wiki/data.json", '{"courseFolders":["Courses/CS101","Courses/CS102"]}');
  const configured = startStdio(t, data.root, ["--config-dir", "Custom Config", "--standalone"]);
  await configured.client.connect(configured.transport);
  const list = async (client: Client) => ((await client.callTool({ name: "wiki_list_courses" })).structuredContent as
    { items: { course: string }[] }).items.map(item => item.course);
  assert.deepEqual(await list(configured.client), ["Courses/CS101", "Courses/CS102"]);
  const search = await configured.client.callTool({ name: "wiki_search", arguments: { course: "Courses/CS102", role: "wiki", query: "Geometry" } });
  assert.ok((search.structuredContent as { items: { path: string }[] }).items.some(item => item.path === "Courses/CS102/Wiki/Concept.md"));
  const override = startStdio(t, data.root, ["--config-dir", "Custom Config", "--course", "2025/CS101", "--course", "2026/CS101"]);
  await override.client.connect(override.transport);
  assert.deepEqual(await list(override.client), ["2025/CS101", "2026/CS101"]);
});

void test("stdio forwards the version chosen by HTTP on every request after initialize", async t => {
  const data = await fixture();
  t.after(data.close);
  const store = new NodeVaultStore(data.root);
  const vaultHash = hash(bridgeRoot(await store.canonicalRoot(), process.platform === "win32"));
  const protocol = new Protocol(new CourseWiki(store), () => false);
  const version = "2025-03-26";
  const seen: [string, string | string[] | undefined][] = [];
  const server = createServer((req, res) => {
    res.setHeader(pathHeader, vaultHash);
    if (req.method === "GET") { res.writeHead(405).end(); return; }
    void (async () => {
      const message = await readHttpJson(req) as { method: string; params?: Record<string, unknown> };
      seen.push([message.method, req.headers["mcp-protocol-version"]]);
      if (message.method === "initialize" && message.params) message.params.protocolVersion = version;
      const reply = await protocol.handle(message);
      if (reply) res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(reply));
      else res.writeHead(202).end();
    })().catch((error: unknown) => { res.writeHead(500).end(String(error)); });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const { client, transport } = startStdio(t, data.root, ["--port", String(address.port)]);
  await client.connect(transport);
  await client.listTools();
  await client.ping();
  assert.deepEqual(seen, [
    ["initialize", undefined], ["notifications/initialized", version], ["tools/list", version], ["ping", version],
  ]);
});

void test("MCP exposes paged table JSON without duplicating large payloads and validates managed writes", async t => {
  const data = await fixture();
  t.after(data.close);
  const path = "DEMO101/Lecture Tall Table.md";
  const value = "cell ".repeat(1600);
  const source = `# Table\n| Label | Value |\n| --- | --- |\n| A | ${value} |\n| B | ${value} |\n| C | ${value} |`;
  await data.write(path, source);
  const unicodePath = "DEMO101/Lecture Unicode Table.md";
  await data.write(unicodePath, `| Label | Value |\n| --- | --- |\n| A | ${"中".repeat(4_500)} |\n| B | small |`);
  const { client, transport } = startStdio(t, data.root, ["--standalone", "--allow-write"]);
  await client.connect(transport);
  const table = (arguments_: Record<string, unknown>) => client.callTool({ name: "wiki_read_table", arguments: { path, table_index: 1, ...arguments_ } });
  const result = await table({ row_start: 0, limit: 2 });
  assert.equal(result.structuredContent, undefined);
  assert.ok("content" in result && Array.isArray(result.content));
  const [block] = result.content as { type: unknown; text?: unknown }[];
  assert.ok(block.type === "text" && typeof block.text === "string");
  const page = JSON.parse(block.text) as { rows: string[][]; content_hash: string; next_row: number; total_rows: number };
  assert.deepEqual(page.rows.map(row => row[0]), ["A", "B"]);
  assert.deepEqual([page.content_hash, page.next_row, page.total_rows], [hash(source), 2, 3]);
  assert.ok(JSON.stringify(result).length < 20_000);
  const unpinned = await table({ row_start: page.next_row });
  assert.equal(unpinned.isError, true);
  assert.match(JSON.stringify(unpinned.content), /previous content_hash or evidence_id/);
  const longLine = { path, line_start: 4, max_chars: 10 };
  const read = (args: Record<string, unknown>) => client.callTool({ name: "wiki_read_evidence", arguments: { ...longLine, ...args } });
  const first = (await read({})).structuredContent as { evidence_id: string; next_char_offset: number };
  assert.equal((await read({ char_offset: first.next_char_offset })).isError, true);
  const continued = await read({ evidence_id: first.evidence_id, char_offset: first.next_char_offset });
  assert.equal((continued.structuredContent as { text: string }).text, source.split("\n")[3].slice(10, 20));
  const last = await table({ row_start: page.next_row, content_hash: page.content_hash });
  assert.deepEqual((last.structuredContent as { rows: string[][] }).rows, [["C", value.trim()]]);
  const unicode = await table({ path: unicodePath, limit: 1 });
  assert.equal(unicode.structuredContent, undefined);
  const unicodeText = (unicode.content as { text: string }[])[0].text;
  assert.ok(Buffer.byteLength(unicodeText) > 12_000 && unicodeText.length < 12_000);
  assert.equal((JSON.parse(unicodeText) as { next_row: number }).next_row, 1);
  await data.write(path, source.replace("| C |", "| D |"));
  const changed = await read({ evidence_id: first.evidence_id, char_offset: first.next_char_offset });
  assert.equal((changed.structuredContent as { freshness: string }).freshness, "stale");
  assert.equal(Object.hasOwn(changed.structuredContent!, "text"), false);
  const stale = await table({ row_start: page.next_row, content_hash: page.content_hash });
  assert.equal((stale.structuredContent as { freshness: string }).freshness, "stale");
  assert.match(JSON.stringify(stale.content), /Re-read/);
  for (const invalid of [{ row_start: -1 }, { limit: 0 }, { limit: 201 }]) await assert.rejects(table(invalid), /invalid tool arguments/i);
  const input = { course: "DEMO101", relative_path: "Merged.md", content: "Condition from table C.", section_id: "source-a", section_title: "First lecture" };
  const write = (params: Record<string, unknown>) => client.callTool({ name: "wiki_write_page", arguments: { ...input, ...params } });
  assert.equal((await write({})).isError, true);
  const evidence = await client.callTool({ name: "wiki_read_evidence", arguments: { path, line_start: 6 } });
  const { content_hash } = evidence.structuredContent as { content_hash: string };
  const created = await write({ expected_page_hash: null, cited_sources: [{ path, content_hash }] });
  assert.equal(created.isError, undefined);
  assert.deepEqual((created.structuredContent as { cited_sources: string[] }).cited_sources, [path]);
  const text = await readFile(join(data.root, "DEMO101/Wiki/Merged.md"), "utf8");
  assert.match(text, /section-start source-a -->\n## First lecture\n\nCondition from table C/);
});

void test("tool arguments reject null and honor Unicode lengths advertised by the input schema", async t => {
  const data = await fixture();
  t.after(data.close);
  const { client, transport } = startStdio(t, data.root, ["--standalone", "--allow-write"]);
  await client.connect(transport);
  const search = (await client.listTools()).tools.find(tool => tool.name === "wiki_search")!;
  const validate = new Ajv().compile(search.inputSchema);
  const within = { query: "🧪".repeat(500), mode: "exact" };
  const over = { ...within, query: within.query + "🧪" };
  assert.equal(validate(within), true);
  assert.equal(validate(over), false);
  assert.equal((await client.callTool({ name: search.name, arguments: within })).isError, undefined);
  await assert.rejects(client.callTool({ name: search.name, arguments: over }), /invalid tool arguments/i);
  await assert.rejects(client.callTool({ name: "wiki_list_courses", arguments: null! }), /invalid tool arguments/i);
  const title = "🧪".repeat(200);
  const write = await client.callTool({
    name: "wiki_write_page",
    arguments: {
      course: "DEMO101", relative_path: "Unicode.md", content: "Evidence", cited_sources: [lecture],
      expected_page_hash: null, section_id: "unicode", section_title: title,
    },
  });
  assert.equal(write.isError, undefined);
  assert.ok((await readFile(join(data.root, "DEMO101/Wiki/Unicode.md"), "utf8")).includes(title));
});

void test("MCP tools advertise complete parameter descriptions, annotations, workflow instructions, and first-compile prompt", async t => {
  const data = await fixture();
  t.after(data.close);
  const protocol = new Protocol(new CourseWiki(new NodeVaultStore(data.root)), () => false);
  for (const version of ["2025-03-26", "2025-06-18", "2025-11-25"]) {
    const init = await protocol.handle({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
    }) as { result: { protocolVersion: string; instructions: string } };
    assert.equal(init.result.protocolVersion, version);
    assert.match(init.result.instructions, /wiki_list_courses.*wiki_search.*wiki_read_evidence/s);
    assert.match(init.result.instructions, /wiki_scan_changes.*wiki_write_page.*wiki_verify/s);
  }
  const list = await protocol.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" }) as {
    result: {
      tools: {
        name: string;
        description: string;
        annotations: Record<string, boolean>;
        inputSchema: { properties?: Record<string, { description?: string; items?: { anyOf?: { properties?: Record<string, { description?: string }> }[] } }> };
      }[];
    };
  };
  assert.equal(list.result.tools.length, 9);
  const ajv = new Ajv();
  for (const tool of list.result.tools) {
    assert.ok(tool.description.length > 40, `${tool.name} description too short`);
    assert.ok(ajv.compile(tool.inputSchema), `${tool.name} schema compiles`);
    const isWrite = tool.name === "wiki_write_page";
    const isReadOnly = !isWrite && tool.name !== "wiki_get_context";
    assert.deepEqual(tool.annotations, {
      readOnlyHint: isReadOnly,
      destructiveHint: isWrite,
      idempotentHint: isReadOnly,
      openWorldHint: false,
    });
    for (const [param, schema] of Object.entries(tool.inputSchema.properties ?? {})) {
      assert.ok(typeof schema.description === "string" && schema.description.length > 10, `${tool.name}.${param} missing description`);
      for (const option of schema.items?.anyOf ?? []) {
        for (const [nested, nestedSchema] of Object.entries(option.properties ?? {})) {
          assert.ok(typeof nestedSchema.description === "string" && nestedSchema.description.length > 10, `${tool.name}.${param}.${nested} missing description`);
        }
      }
    }
  }
  const prompt = await protocol.handle({
    jsonrpc: "2.0", id: 3, method: "prompts/get",
    params: { name: "compile_course_wiki", arguments: { course: "DEMO101" } },
  }) as { result: { messages: { content: { text: string } }[] } };
  assert.match(prompt.result.messages[0].content.text, /Create "00 - DEMO101 Wiki Index\.md" with expected_page_hash: null/);
});

void test("MCP context provider returns only advertised snapshots and rejects arguments before reading context", async t => {
  const data = await emptyVault();
  t.after(data.close);
  const shared = {
    available: true,
    scope: "selection",
    path: lecture,
    line_start: 7,
    line_end: 8,
    text: "Vision\nCNN使用卷积",
    truncated: false,
    expires_at: "2026-12-22T12:05:00.000Z",
    related: ["DEMO101/Notes.md"],
  };
  let reads = 0;
  let snapshot: unknown = shared;
  const protocol = new Protocol(new CourseWiki(new NodeVaultStore(data.root)), () => false, undefined, async () => {
    reads++;
    if (snapshot instanceof Error) throw snapshot;
    return snapshot;
  });
  const list = await protocol.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }) as {
    result: { tools: { name: string; inputSchema: Record<string, unknown>; outputSchema?: Record<string, unknown> }[] };
  };
  const tool = list.result.tools.find(item => item.name === "wiki_get_context");
  assert.ok(tool?.outputSchema);
  const ajv = new Ajv();
  const validateInput = ajv.compile(tool.inputSchema);
  const validateOutput = ajv.compile(tool.outputSchema);
  assert.ok(validateInput({}));
  assert.equal(validateInput({ path: lecture }), false);

  const request = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool.name } };
  const invalid = await protocol.handle({ ...request, params: { ...request.params, arguments: { path: lecture } } }) as {
    error: { code: number };
  };
  assert.equal(invalid.error.code, -32602);
  assert.equal(reads, 0);

  const result = async (version = "2025-11-25") => (await protocol.handle(request, version) as {
    result: { isError?: boolean; structuredContent?: unknown; content: { type: string; text: string }[] };
  }).result;
  for (const scope of ["note", "heading", "selection"]) {
    snapshot = { ...shared, scope };
    const response = await result();
    assert.equal(response.isError, undefined);
    assert.deepEqual(response.structuredContent, snapshot);
    assert.ok(validateOutput(response.structuredContent));
    assert.deepEqual(response.content, [{ type: "text", text: JSON.stringify(snapshot) }]);
  }
  const legacy = await result("2025-03-26");
  assert.equal(legacy.structuredContent, undefined);
  assert.deepEqual(JSON.parse(legacy.content[0].text), shared);

  snapshot = { available: false, reason: "not_shared" };
  assert.deepEqual((await result()).structuredContent, snapshot);
  assert.ok(validateOutput(snapshot));
  for (const bad of [{ ...shared, line_start: 0 }, { ...shared, privateField: "internal" }, new Error("private provider detail")]) {
    snapshot = bad;
    const response = await result();
    assert.equal(response.isError, undefined);
    assert.deepEqual(response.structuredContent, { available: false, reason: "unavailable" });
    assert.deepEqual(JSON.parse(response.content[0].text), response.structuredContent);
  }
});

void test("MCP outputSchema is gated by negotiated protocol version and validates real structuredContent", async t => {
  const data = await fixture();
  t.after(data.close);
  const wiki = new CourseWiki(new NodeVaultStore(data.root));
  await wiki.refresh();
  const protocol = new Protocol(wiki, () => true);

  // 2025-03-26 omits outputSchema and structuredContent while keeping JSON in content[0].text
  const listOld = await protocol.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "2025-03-26") as {
    result: { tools: { name: string; outputSchema?: unknown }[] };
  };
  assert.ok(listOld.result.tools.every(tool => tool.outputSchema === undefined));
  const callOld = await protocol.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "wiki_list_courses", arguments: {} } }, "2025-03-26") as {
    result: { content: { text: string }[]; structuredContent?: unknown };
  };
  assert.equal(callOld.result.structuredContent, undefined);
  assert.ok(Array.isArray((JSON.parse(callOld.result.content[0].text) as { items: unknown[] }).items));

  const evidence = await wiki.reader.table({ path: lecture, table_index: 1 });
  assert.ok("evidence_id" in evidence && evidence.evidence_id);
  await wiki.writePage("DEMO101", "Structured.md", "# Structured proof", [
    { evidence_id: evidence.evidence_id, scope: "table" },
  ], null);
  const oldSearch = await protocol.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: {
    name: "wiki_search", arguments: { query: "Structured proof", role: "wiki" },
  } }, "2025-03-26") as { result: { content: { text: string }[]; structuredContent?: unknown } };
  assert.equal(oldSearch.result.structuredContent, undefined);
  assert.equal((JSON.parse(oldSearch.result.content[0].text) as { items: { cited_sources: CitedSource[] }[] })
    .items[0].cited_sources[0].scope, "table");

  for (const version of ["2025-06-18", "2025-11-25"]) {
    const listNew = await protocol.handle({ jsonrpc: "2.0", id: 4, method: "tools/list" }, version) as {
      result: { tools: { name: string; outputSchema?: Record<string, unknown> }[] };
    };
    const schemaByName = new Map(listNew.result.tools.map(tool => [tool.name, tool.outputSchema]));
    assert.equal([...schemaByName.values()].filter(Boolean).length, 8);
    assert.equal(schemaByName.get("wiki_read_table"), undefined);
    const ajv = new Ajv();
    const checkCall = async (name: string, args: Record<string, unknown>) => {
      const schema = schemaByName.get(name);
      assert.ok(schema, `${name} should declare outputSchema`);
      const validate = ajv.compile(schema);
      const res = await protocol.handle({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name, arguments: args } }, version) as {
        result: { isError?: boolean; structuredContent: unknown };
      };
      assert.equal(res.result.isError, undefined, `${name} returned error`);
      assert.ok(validate(res.result.structuredContent), `${name} output failed schema: ${JSON.stringify(validate.errors)}`);
      return res.result.structuredContent;
    };

    await checkCall("wiki_list_courses", {});
    await checkCall("wiki_scan_changes", {});
    await checkCall("wiki_scan_changes", { course: "DEMO101" });
    const search = await checkCall("wiki_search", { query: "Structured proof", role: "wiki" }) as
      { items: { cited_sources: CitedSource[] }[] };
    assert.equal(search.items[0].cited_sources[0].location?.table_index, 1);
    await checkCall("wiki_read_evidence", { path: lecture, line_start: 1, line_end: 5 });
    await checkCall("wiki_read_evidence", { path: "DEMO101/NoSuch.md" });
    await checkCall("wiki_related", { path: lecture });
    await checkCall("wiki_write_page", { course: "DEMO101", relative_path: version + ".md", content: "# Check",
      expected_page_hash: null, cited_sources: [{ evidence_id: evidence.evidence_id, scope: "table" }] });
    await checkCall("wiki_verify", { course: "DEMO101" });
    assert.deepEqual(await checkCall("wiki_get_context", {}), { available: false, reason: "standalone" });
  }
});

void test("headless stdio accepts --course . for root evidence, tables, links and Wiki writes", async t => {
  const vault = await emptyVault();
  t.after(vault.close);
  await vault.write("Inbox.md", "# Research\n[[Notes]]\n\n| Method | Result |\n| --- | --- |\n| Ablation | 42 |");
  await vault.write("Notes.md", "# Notes\nFollow-up");
  await vault.write("ML-101/Lecture 1.md", "# Lecture\nAblation");
  const { client, transport } = startStdio(t, vault.root, ["--standalone", "--course", ".", "--allow-write"]);
  await client.connect(transport);
  const call = async <T>(name: string, args?: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent as T;
  };
  const roots = await call<{ items: { course: string }[] }>("wiki_list_courses");
  assert.deepEqual(roots.items.map(item => item.course), ["."]);
  const hits = await call<{ items: { path: string; evidence_id: string }[] }>("wiki_search", { course: ".", query: "Ablation", role: "table" });
  assert.deepEqual(hits.items.map(item => item.path), ["Inbox.md"]);
  assert.equal((await call<{ freshness: string }>("wiki_read_evidence", { evidence_id: hits.items[0].evidence_id })).freshness, "current");
  assert.deepEqual((await call<{ rows: string[][] }>("wiki_read_table", { path: "Inbox.md", table_index: 1 })).rows, [["Ablation", "42"]]);
  assert.equal((await call<{ outgoing: { path: string }[] }>("wiki_related", { path: "Inbox.md" })).outgoing[0].path, "Notes.md");
  assert.deepEqual((await call<{ added: string[] }>("wiki_scan_changes", { course: "." })).added, ["Inbox.md", "Notes.md"]);
  const page = await call<{ path: string; content_hash: string }>("wiki_write_page", {
    course: ".", relative_path: "00 - Vault Wiki Index.md", content: "# Index", cited_sources: ["Inbox.md"], expected_page_hash: null,
  });
  await call("wiki_write_page", {
    course: ".", relative_path: "00 - Vault Wiki Index.md", content: "[[Notes]]", cited_sources: ["Notes.md"],
    expected_page_hash: page.content_hash, section_id: "notes",
  });
  const report = await call<{ index_path: string; verified_sources: string[] }>("wiki_verify", { course: "." });
  assert.equal(report.index_path, page.path);
  assert.deepEqual(report.verified_sources, ["Inbox.md", "Notes.md"]);
});

void test("packed npm CLI runs the demo vault from a clean installation", { timeout: 60_000 }, async t => {
  const temp = await emptyVault();
  t.after(temp.close);
  const npm = process.env.npm_execpath;
  assert.ok(npm, "Run the package smoke test via npm test");
  const project = fileURLToPath(new URL("../", import.meta.url));
  const runNpm = (cwd: string, args: string[], input?: string) => {
    const result = spawnSync(process.execPath, [npm, ...args], { cwd, input, encoding: "utf8", timeout: 15_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const packs = JSON.parse(runNpm(project, ["pack", "--ignore-scripts", "--offline", "--json", "--pack-destination", temp.root])) as
    { filename: string; files: { path: string }[] }[];
  assert.equal(packs.length, 1);
  const [pack] = packs;
  assert.deepEqual(pack.files.map(file => file.path).filter(path => path !== "README.zh-CN.md").sort(), ["LICENSE", "NOTICE", "README.md", "dist/course-wiki-mcp.mjs", "package.json"]);

  await cp(join(project, "examples", "demo-vault"), join(temp.root, "Demo Vault"), { recursive: true });
  runNpm(temp.root, ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", join(temp.root, pack.filename)]);
  const installed = join(temp.root, "node_modules", "obsidian-course-wiki", "dist", "course-wiki-mcp.mjs");
  assert.ok((await readFile(installed, "utf8")).startsWith("#!/usr/bin/env node\n"));
  if (process.platform !== "win32") assert.ok((await stat(installed)).mode & 0o111);
  const requests = [
    { id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: identity } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
    { id: 3, method: "tools/call", params: { name: "wiki_search", arguments: { query: "gradient" } } },
  ].map(message => JSON.stringify({ jsonrpc: "2.0", ...message })).join("\n") + "\n";
  const output = runNpm(temp.root, ["exec", "--offline", "--", "obsidian-course-wiki", "--vault", "Demo Vault", "--standalone"], requests);
  const replies = output.trim().split(/\r?\n/).map(line => JSON.parse(line) as { id: number; result: unknown });
  assert.deepEqual(replies.map(reply => reply.id), [1, 2, 3]);
  assert.equal((replies[0].result as { serverInfo: { name: string } }).serverInfo.name, "course-wiki");
  assert.ok((replies[1].result as { tools: { name: string }[] }).tools.some(tool => tool.name === "wiki_search"));
  assert.ok((replies[2].result as { structuredContent: { items: unknown[] } }).structuredContent.items.length);
});

for (const route of ["HTTP", "stdio standalone", "stdio bridge"]) {
  void test(`${route} registers scoped MCP citations, validates requests, and reports relocated and stale evidence`, async t => {
    const data = await fixture();
    t.after(data.close);
    const store = new NodeVaultStore(data.root, "Scoped transport fixture");
    const wiki = new CourseWiki(store);
    let writeEnabled = true;
    const http = new HttpMcp(new Protocol(wiki, () => writeEnabled),
      hash(bridgeRoot(await store.canonicalRoot(), process.platform === "win32")), runtime);
    if (route !== "stdio standalone") {
      await http.start(0);
      t.after(() => http.stop());
    }
    let client: Client;
    if (route === "HTTP") {
      client = new Client(identity);
      t.after(() => client.close());
      await client.connect(new StreamableHTTPClientTransport(new URL(http.url!)));
    } else {
      const args = route === "stdio bridge"
        ? ["--port", new URL(http.url!).port]
        : ["--standalone"];
      const stdio = startStdio(t, data.root, [...args, "--allow-write"]);
      client = stdio.client;
      await client.connect(stdio.transport);
    }

    const call = async <T>(name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, undefined, JSON.stringify(result.content));
      return result.structuredContent as T;
    };
    const callError = async (args: Record<string, unknown>, pattern: RegExp) => {
      const result = await client.callTool({ name: "wiki_write_page", arguments: args });
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result.content), pattern);
    };
    const search = async (query: string, role: string) => (await call<{
      items: { evidence_id: string; obsidian_uri: string; cited_sources?: CitedSource[] }[];
    }>("wiki_search", { query, role, mode: "exact", course: "DEMO101" })).items[0];

    const catalog = await client.listTools();
    assert.equal(catalog.tools.length, 9);
    const writerSchema = catalog.tools.find(tool => tool.name === "wiki_write_page")!.inputSchema;
    const validate = new Ajv().compile(writerSchema);
    const { evidence_id } = await search("| Swin | 98 | best |", "table");
    const { evidence_id: headingId } = await call<{ evidence_id: string }>(
      "wiki_read_evidence", { path: lecture, line_start: 8, line_end: 8 });
    const reference = decodeEvidence(evidence_id);
    const sectionId = "result-proof";
    const args = { course: "DEMO101", relative_path: "Proof.md", content: "Transport proof marker",
      section_id: sectionId, expected_page_hash: null };
    const table = { evidence_id, scope: "table" };
    const heading = { evidence_id: headingId, scope: "heading" };
    for (const citation of [lecture, { path: lecture, content_hash: reference.content_hash }, table, heading]) {
      assert.ok(validate({ ...args, cited_sources: [citation] }), JSON.stringify(validate.errors));
    }
    for (const invalid of [{ evidence_id }, { evidence_id, scope: "paragraph" }, { ...table, path: lecture }]) {
      const bad = { ...args, cited_sources: [invalid] };
      assert.equal(validate(bad), false);
      await assert.rejects(client.callTool({ name: "wiki_write_page", arguments: bad }), /invalid tool arguments/i);
    }
    if (route === "stdio bridge") {
      const hit = await search("ViT", "table");
      assert.equal(new URL(hit.obsidian_uri).searchParams.get("vault"), "Scoped transport fixture");
    }
    await callError({ ...args, cited_sources: [{ ...table, evidence_id: "malformed" }] }, /Invalid evidence_id/);
    const forged = evidenceId({ ...reference, line_start: 1, line_end: 1 });
    await callError({ ...args, cited_sources: [{ ...table, evidence_id: forged }] }, /does not match the indexed Markdown table range/);
    const wrongTableIndex = evidenceId({ ...reference, table_index: 2 });
    await callError({ ...args, cited_sources: [{ ...heading, evidence_id: wrongTableIndex }] }, /does not match the indexed Markdown table range/);
    await callError({ ...args, course: "DEMO202", cited_sources: [table] }, /indexed source in this course/);
    if (route === "stdio standalone") {
      const readOnly = startStdio(t, data.root, ["--standalone"]);
      await readOnly.client.connect(readOnly.transport);
      const result = await readOnly.client.callTool({ name: "wiki_write_page", arguments: { ...args, cited_sources: [table] } });
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result.content), /read.only|disabled/i);
    } else {
      writeEnabled = false;
      await callError({ ...args, cited_sources: [table] }, /read.only|disabled/i);
      writeEnabled = true;
    }

    const page = await call<{ path: string }>("wiki_write_page", { ...args, cited_sources: [table, heading] });
    await call("wiki_write_page", { course: "DEMO101", relative_path: "00 - DEMO101 Wiki Index.md", content: "[[Proof]]" });
    const initial = (await search(args.content, "wiki")).cited_sources!;
    assert.deepEqual(initial.map(item => [item.scope, item.section_id, item.status]),
      [["table", sectionId, "current"], ["heading", sectionId, "current"]]);
    assert.equal(initial[0].location?.table_index, 1);
    assert.equal(initial[0].location?.line_start, 12);
    const moved = original.replace("# Vision", "New introductory lines\n\n# Vision");
    await data.write(lecture, moved);
    await wiki.refresh(true);
    const relocated = await call<{ modified: string[]; source_changed: string[] }>("wiki_scan_changes", { course: "DEMO101" });
    assert.deepEqual(relocated.modified, [lecture]);
    assert.deepEqual(relocated.source_changed, []);
    const afterMove = (await search(args.content, "wiki")).cited_sources!;
    assert.equal(afterMove[0].location?.line_start, 14);
    assert.notEqual(afterMove[0].location?.evidence_id, initial[0].location?.evidence_id);

    await data.write(lecture, moved.replace("| Swin | 98 |", "| Swin | 97 |"));
    await wiki.refresh(true);
    const changes = await call<{ modified: string[]; source_changed: string[] }>("wiki_scan_changes", { course: "DEMO101" });
    assert.deepEqual(changes.modified, [lecture]);
    assert.deepEqual(changes.source_changed, [page.path]);
    const changed = (await search(args.content, "wiki")).cited_sources!;
    assert.deepEqual(changed.map(item => [item.scope, item.status, item.reason]),
      [["table", "stale", "content_changed"], ["heading", "stale", "content_changed"]]);
    assert.equal(changed[0].location, undefined);
    assert.equal(changed[0].latest?.line_start, 14);
    assert.notEqual(changed[0].latest?.evidence_id, afterMove[0].location?.evidence_id);
    const report = await call<{ stale_pages: string[]; stale_sources: string[] }>("wiki_verify", { course: "DEMO101" });
    assert.deepEqual(report.stale_pages, [page.path]);
    assert.deepEqual(report.stale_sources, [lecture]);
    await callError({ ...args, relative_path: "Expired.md", cited_sources: [table] }, /Citation changed/);
  });
}
