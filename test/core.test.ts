import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { link, lstat, mkdir, readFile, rm, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { NodeVaultStore } from "../src/node/vault-store.ts";
import { CourseWiki } from "../src/core/course-wiki.ts";
import { LlmCompiler, type ChatRequest } from "../src/core/llm-compiler.ts";
import { readHttpJson, requestHttp } from "../src/node/http-client.ts";
import { parseMarkdown } from "../src/core/markdown-parser.ts";
import { hash } from "../src/core/bytes.ts";
import { classify } from "../src/core/vault-scanner.ts";
import { fixture, lab, lecture, map, original, revision } from "./fixture.ts";

void test("Markdown parser retains heading ranges, aliases, anchors, escaped cells and complete quoted tables", () => {
  const parsed = parseMarkdown(original.replaceAll("\n", "\r\n"));
  assert.deepEqual(parsed.metadata, { course: "DEMO101", type: "lecture", tags: ["vision", "深度学习"], aliases: ["Vision Transformer", "ViT"] });
  assert.deepEqual(parsed.headings, [
    { title: "Vision", level: 1, line_start: 7, line_end: 21 },
    { title: "Metrics", level: 2, line_start: 10, line_end: 21 },
  ]);
  assert.deepEqual(parsed.tables, [{
    table_index: 1, heading: "Metrics", headers: ["Model", "Accuracy", "Sign"],
    rows: [["ViT", "96", "$a \\| b$"], ["Swin", "98", "best"], ["CNN", "94", "baseline"]],
    line_start: 12, line_end: 16,
  }]);
  assert.deepEqual(parsed.links.map(link => [link.target, link.heading, link.block, link.alias, link.embed, link.line]), [
    ["Lab 10", "Experiments", undefined, "lab", false, 18],
    ["", undefined, "convolution", undefined, false, 18],
    ["diagram.png", undefined, undefined, "200", true, 19],
  ]);
  assert.ok(parsed.blocks.has("convolution"));
  const quoted = parseMarkdown("Title\n=====\n> [!note]\n> | A | B |\n> |---|---|\n> | 1 | |\n\n~~~md\n# fake\n![[not a link]]\n~~~\n%%[[hidden]]%%\n## Next");
  assert.deepEqual(quoted.headings.map(({ title, line_start, line_end }) => [title, line_start, line_end]), [["Title", 1, 13], ["Next", 13, 13]]);
  assert.equal(quoted.tables.length, 1);
  assert.equal(quoted.tables[0].line_start, 4);
  assert.deepEqual(quoted.tables[0].rows, [["1", ""]]);
  assert.equal(quoted.links.length, 0);
});

void test("classification, bilingual search, exact text offsets, and versioned evidence", async t => {
  const data = await fixture();
  t.after(data.close);
  const wiki = new CourseWiki(new NodeVaultStore(data.root), ["ignore-*"]);
  await wiki.refresh();
  assert.deepEqual(wiki.list().map(item => [item.course, item.notes]), [["DEMO101", 7], ["DEMO202", 1]]);
  assert.deepEqual(wiki.findCourse("DEMO101").notes.map(note => note.role).sort(), ["cheatsheet", "lab", "lecture", "map", "quiz", "revision", "revision"]);
  assert.equal(classify("DEMO101/Wiki/foo.md", "lecture"), "wiki");
  assert.equal(classify("DEMO101/Project Plan.md"), "other");
  for (const [query, path, role] of [["卷积", lecture, "lecture"], ["错题", revision, "revision"], ["规划", revision], ["过拟合", lab], ["PDDL 规划", revision]] as const) {
    const hits = wiki.search({ query, mode: "keyword", role });
    assert.equal(hits[0]?.path, path, query);
  }
  assert.equal(wiki.search({ query: "Vision Trans", mode: "auto" })[0].match_type, "prefix");
  assert.equal(wiki.search({ query: "Week 10", role: "lecture", course: "DEMO101" })[0].path, lecture);
  assert.equal(wiki.search({ query: "SIPP", course: "DEMO202", role: "lecture" })[0].path, "DEMO202/Week 4 - Search/Safe Intervals.md");
  assert.equal(wiki.search({ query: "SIPP", course: "DEMO101" }).length, 0);
  assert.equal(wiki.search({ query: "Vision Transformer", mode: "exact" })[0].line_start, 5);
  assert.equal(wiki.search({ query: "vision transformer", mode: "exact" }).length, 0);
  assert.equal(wiki.search({ query: " Week 10 ", mode: "exact" }).length, 0);
  const exact = wiki.search({ query: "CNN使用卷积，ViT", mode: "exact" })[0];
  const uri = new URL(exact.obsidian_uri);
  assert.equal(uri.searchParams.get("file"), lecture);
  assert.ok(uri.searchParams.get("vault")?.includes("测试"));
  assert.deepEqual([exact.line_start, exact.line_end], [8, 8]);
  const ranged = wiki.search({ query: "# Vision\r\nCNN使用卷积", mode: "exact" })[0];
  assert.deepEqual([ranged.line_start, ranged.line_end], [7, 8]);
  const read = await wiki.reader.read({ evidence_id: exact.evidence_id, context: 1 });
  assert.equal(read.freshness, "current");
  assert.ok("text" in read && read.text.includes("CNN使用卷积"));
  assert.deepEqual([read.line_start, read.line_end], [7, 9]);
  const hit = wiki.search({ query: "Swin", role: "table", mode: "exact" })[0];
  const table = await wiki.reader.table({ evidence_id: hit.evidence_id });
  assert.ok("rows" in table && table.rows.length === 3 && table.context_before.includes("Accuracy in %"));
  assert.deepEqual([hit.line_start, table.line_start, table.line_end, table.table_index], [15, 12, 16, 1]);
  const byIndex = await wiki.reader.table({ path: lecture, table_index: 1 });
  assert.ok("markdown" in byIndex);
  assert.equal(byIndex.markdown, table.markdown);
  await data.write(lecture, original.replace("94", "92"));
  assert.equal((await wiki.reader.read({ evidence_id: hit.evidence_id })).freshness, "stale");
  await wiki.refresh();
  assert.equal((await wiki.reader.table({ evidence_id: hit.evidence_id })).freshness, "stale");
  await unlink(join(data.root, lecture));
  await wiki.refresh();
  assert.equal((await wiki.reader.read({ evidence_id: exact.evidence_id })).freshness, "gone");
  await assert.rejects(wiki.reader.read({ path: "../outside.md" }), /Invalid/);
});

void test("only reviewed sources advance state; edits, deletions, link health and explicit map linking", async t => {
  const data = await fixture();
  t.after(data.close);
  const wiki = new CourseWiki(new NodeVaultStore(data.root));
  await wiki.refresh();
  const originalMap = await readFile(join(data.root, map), "utf8");
  assert.ok(wiki.changes("DEMO101").added.includes(lecture));
  const related = await wiki.related(lecture);
  assert.ok(related.outgoing.some(link => link.path === lab && !link.broken));
  assert.ok(related.embeds.some(link => link.path === "DEMO101/Figures assets/diagram.png" && !link.broken));
  assert.ok((await wiki.related(lab)).backlinks.some(link => link.source === lecture));
  const page = await wiki.writePage("DEMO101", "Concepts/Vision.md",
    "# Vision\n[[DEMO101/Week 10 - Vision#Metrics]]\n[[Missing#Threshold]]\n", [{ path: lecture, content_hash: hash(original) }]);
  await wiki.writePage("DEMO101", "Other.md", "# Other\n");
  await wiki.writePage("DEMO101", "00 - DEMO101 Wiki Index.md", "- [[Concepts/Vision]]\n");
  assert.ok(wiki.changes("DEMO101").unchanged.includes(lecture));
  assert.ok(wiki.changes("DEMO101").added.includes(lab));
  const verification = await wiki.verify("DEMO101");
  assert.deepEqual(verification.orphan_pages, ["DEMO101/Wiki/Other.md"]);
  assert.equal(verification.broken_links[0].target, "Missing");
  assert.ok(!verification.uncovered_lectures.includes(lecture));
  assert.equal(await readFile(join(data.root, map), "utf8"), originalMap);
  assert.equal((await wiki.ensureCourseMapLink("DEMO101")).changed, true);
  assert.equal((await wiki.ensureCourseMapLink("DEMO101")).changed, false);

  await data.write(lecture, original + "New evidence.");
  await wiki.refresh();
  assert.deepEqual(wiki.changes("DEMO101").modified, [lecture]);
  assert.deepEqual(wiki.changes("DEMO101").stale, [page.path]);
  const hit = wiki.search({ query: "Vision", role: "wiki" }).find(hit => hit.path === page.path)!;
  assert.equal(hit.freshness, "stale");
  await assert.rejects(wiki.writePage("DEMO101", "Wrong.md", "# Wrong", [{ path: lecture, content_hash: hash(original) }]), /Citation changed/);

  await unlink(join(data.root, lecture));
  await wiki.refresh();
  assert.deepEqual(wiki.changes("DEMO101").deleted, [lecture]);
  await wiki.writePage("DEMO101", "Coverage.md", "# Coverage");
  assert.deepEqual(wiki.changes("DEMO101").deleted, [lecture]);
  await wiki.writePage("DEMO101", "Concepts/Vision.md", "# Still pending");
  assert.deepEqual(wiki.changes("DEMO101").stale, [page.path]);
  await wiki.writePage("DEMO101", "Concepts/Vision.md", "# Withdrawn", []);
  await wiki.writePage("DEMO101", "Coverage.md", "# Coverage");
  assert.deepEqual(wiki.changes("DEMO101").deleted, []);
});

void test("Wiki writes reject traversal and symlinks; hardlinks and concurrent writes preserve source and state", async t => {
  const data = await fixture();
  t.after(data.close);
  const wiki = new CourseWiki(new NodeVaultStore(data.root));
  await wiki.refresh();
  const root = join(data.root, "DEMO101");
  const destination = join(root, "Wiki");
  for (const path of ["../Week 10 - Vision.md", "dir/../../outside.md", "/tmp/absolute.md", "C:\\Windows\\note.md", "./wrong.md", "dir//file.md", ".wiki_state.json", "note.txt"]) {
    await assert.rejects(wiki.writePage("DEMO101", path, "# Nope"), /Invalid|visible Markdown/, path);
  }
  await assert.rejects(wiki.writePage("../DEMO101", "No.md", "# Nope"), /Unknown course/);
  await symlink(root, destination, "junction");
  await assert.rejects(wiki.writePage("DEMO101", "Week 10 - Vision.md", "# Nope"), /Unsafe/);
  await rm(destination, { force: true, recursive: true });
  await mkdir(destination);
  await symlink(root, join(destination, "Escape"), "junction");
  if (process.platform !== "win32") await symlink(join(data.root, lecture), join(destination, "Symlink.md"));
  await symlink(root, join(destination, ".wiki_state.json"), "junction");
  await assert.rejects(wiki.writePage("DEMO101", "Blocked.md", "# Nope"), /Unsafe/);
  await assert.rejects(lstat(join(destination, "Blocked.md")), { code: "ENOENT" });
  await rm(join(destination, ".wiki_state.json"), { force: true, recursive: true });
  await assert.rejects(wiki.writePage("DEMO101", "Escape/Week 10 - Vision.md", "# Nope"), /Unsafe/);
  if (process.platform !== "win32") await assert.rejects(wiki.writePage("DEMO101", "Symlink.md", "# Nope"), /Unsafe/);
  await link(join(data.root, lecture), join(destination, "Hardlink.md"));
  await Promise.all([
    wiki.writePage("DEMO101", "Hardlink.md", "# New page", [lecture]),
    wiki.writePage("DEMO101", "Parallel.md", "# Separate", [lab]),
  ]);
  assert.equal(await readFile(join(data.root, lecture), "utf8"), original);
  assert.equal(await readFile(join(destination, "Hardlink.md"), "utf8"), "# New page");
  const state = await wiki.scanner.readState("DEMO101");
  assert.deepEqual(Object.keys(state.sources).sort(), [lab, lecture].sort());
  assert.equal(Object.keys(state.pages).length, 2);
});

void test("compiler with an injected transport records complete source tables and retries only changes", async t => {
  const data = await fixture();
  t.after(data.close);
  let calls = 0;
  let fail = true;
  const server = createServer((req, res) => {
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.headers.authorization, "Bearer test-key");
    req.setEncoding("utf8");
    let text = "";
    req.on("data", (chunk: string) => { text += chunk; });
    req.on("end", () => {
      const body = JSON.parse(text) as { model: string; messages: { content: string }[] };
      assert.equal(body.model, "fixture");
      assert.ok(body.messages[1].content.includes("text"));
      calls++;
      res.writeHead(fail ? 429 : 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "Source-supported concept and original line references." }, finish_reason: "stop" }] }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const wiki = new CourseWiki(new NodeVaultStore(data.root), ["ignore-*"]);
  const requestChat: ChatRequest = async (url, { method, body, signal, headers }) => {
    assert.ok(method && typeof body === "string");
    const response = await requestHttp(new URL(url), {
      method, body, signal: signal ?? undefined, headers: Object.fromEntries(new Headers(headers)),
    });
    const status = response.statusCode ?? 0;
    const ok = status >= 200 && status < 300;
    if (!ok) response.resume();
    return { ok, status, json: () => readHttpJson(response) };
  };
  const compiler = new LlmCompiler(wiki, { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "test-key", model: "fixture" }, requestChat);
  const first = await compiler.compile("DEMO101");
  assert.equal(first.failed.length, 1);
  assert.equal(first.compiled.length, 0);
  assert.ok(first.health.uncovered_sources.includes(lecture));
  assert.equal(calls, 1);
  fail = false;
  const retry = await compiler.compile("DEMO101");
  assert.equal(retry.compiled.length, 6);
  const concept = await readFile(join(data.root, "DEMO101/Wiki/Compiled/Week 10 - Vision.md"), "utf8");
  assert.match(concept, /Complete source tables[\s\S]*\[\[DEMO101\/Week 10 - Vision#Metrics\]\] · lines 12–16/);
  assert.match(await readFile(join(data.root, "DEMO101/Wiki/00 - DEMO101 Wiki Index.md"), "utf8"), /Compiled\/Week 10 - Vision/);
  const callsAfter = calls;
  assert.equal((await compiler.compile("DEMO101")).compiled.length, 0);
  assert.equal(calls, callsAfter);
  await data.write(lecture, original + "New content.");
  const desktopCompiler = new LlmCompiler(wiki, { baseUrl: `http://127.0.0.1:${address.port}`, apiKey: "test-key", model: "fixture" }, requestChat);
  assert.deepEqual((await desktopCompiler.compile("DEMO101")).compiled, [lecture]);
  await unlink(join(data.root, lecture));
  const deleted = await desktopCompiler.compile("DEMO101");
  assert.deepEqual(deleted.removed, ["DEMO101/Wiki/Compiled/Week 10 - Vision.md"]);
  assert.deepEqual(deleted.health.orphan_pages, []);
  assert.deepEqual(wiki.changes("DEMO101").deleted, []);
});
