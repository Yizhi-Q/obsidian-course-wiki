import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { link, lstat, mkdir, readFile, rename, rm, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { NodeVaultStore } from "../cli/vault-store.mts";
import { citationReviewIndex } from "../src/core/citation-review.ts";
import { scopeIndex } from "../src/core/citation-scope.ts";
import type { Citation } from "../src/core/wiki-manager.ts";
import { CourseWiki } from "../src/core/course-wiki.ts";
import { defaultGraphFilter, projectEvidenceGraph, traceBlastRadius } from "../src/core/evidence-graph.ts";
import type { VaultStore } from "../src/core/vault-store.ts";
import { LlmCompiler, type ChatRequest } from "../src/core/llm-compiler.ts";
import { readHttpJson, requestHttp } from "../cli/http-client.mts";
import { parseMarkdown } from "../src/core/markdown-parser.ts";
import { hash } from "../src/core/bytes.ts";
import { classify, indexTitle } from "../src/core/vault-scanner.ts";
import { emptyVault, fixture, lab, lecture, map, original, revision } from "./fixture.ts";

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
  assert.deepEqual(wiki.list().map(item => [item.course, item.notes]), [[".", 1], ["DEMO101", 7], ["DEMO202", 1]]);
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
  assert.ok("rows" in table && table.rows.length === 3 && "context_before" in table && typeof table.context_before === "string" && table.context_before.includes("Accuracy in %"));
  assert.deepEqual([hit.line_start, table.line_start, table.line_end, table.table_index], [15, 12, 16, 1]);
  const byIndex = await wiki.reader.table({ path: lecture, table_index: 1 });
  assert.ok("markdown" in byIndex && "markdown" in table);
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

const compilerSettings = { baseUrl: "https://example.invalid", apiKey: "test-key", model: "fixture" };
const modelResponse = (text: string) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: text } }] }) });

void test("managed compilation preserves edits outside its block byte-for-byte, including after source deletion", async t => {
  const data = await fixture();
  t.after(data.close);
  const course = "Courses/CS101";
  const source = course + "/Week 1 Lecture.md";
  const page = course + "/Wiki/Compiled/Week 1 Lecture.md";
  const wiki = new CourseWiki(new NodeVaultStore(data.root), [], undefined, undefined, [course]);
  let summary = "First synthesis";
  const compiler = new LlmCompiler(wiki, compilerSettings, async () => modelResponse(summary));
  await data.write(source, "# Source\nOld facts");
  await data.write(course + "/Wiki/00 - CS101 Wiki Index.md", "# Personal index\r\n<!-- Keep this --> \r\n");
  await data.write(course + "/Wiki/Coverage.md", "# Personal coverage\r\nSpace preserved  \r\n");
  assert.deepEqual((await compiler.compile(course)).compiled, [source]);

  const read = (path: string) => readFile(join(data.root, path), "utf8");
  const before = "\uFEFF<!-- personal comment -->\r\n";
  const after = "\r\nMy notes with a literal [[Windows\\Path]]  \r\n";
  const originalGenerated = (await read(page)).replaceAll("\n", "\r\n");
  // Normalize only the managed part to its originally recorded bytes.
  const withNotes = before + originalGenerated.replace(
    /<!-- course-wiki:start -->[\s\S]*<!-- course-wiki:end -->/,
    match => match.replaceAll("\r\n", "\n")) + after;
  await data.write(page, withNotes);
  await wiki.refreshPaths([{ path: page }]);
  assert.deepEqual(wiki.changes(course).page_edited, [page]);
  assert.deepEqual(wiki.changes(course).source_changed, []);

  await data.write(source, "# Source\nNew facts");
  summary = "Second synthesis";
  assert.deepEqual((await compiler.compile(course)).compiled, [source]);
  const compiled = await read(page);
  assert.ok(compiled.startsWith(before) && compiled.endsWith(after));
  assert.match(compiled, /Second synthesis/);
  assert.doesNotMatch(compiled, /First synthesis/);
  assert.ok((await read(course + "/Wiki/00 - CS101 Wiki Index.md")).startsWith("# Personal index\r\n<!-- Keep this --> \r\n"));
  assert.ok((await read(course + "/Wiki/Coverage.md")).startsWith("# Personal coverage\r\nSpace preserved  \r\n"));

  await unlink(join(data.root, source));
  const result = await compiler.compile(course);
  assert.deepEqual(result.removed, [page]);
  const retained = await read(page);
  assert.ok(retained.startsWith(before) && retained.endsWith(after));
  assert.match(retained, /course-wiki:source-removed/);
  assert.doesNotMatch(retained, /Second synthesis/);
  assert.match(await read(course + "/Wiki/Coverage.md"), /Removed unsupported claims/);
});

void test("legacy generated pages with manual edits require review and concurrent compilation cannot overwrite drafts", async t => {
  const data = await fixture();
  t.after(data.close);
  const course = "Courses/CS101";
  const legacySource = course + "/Lecture A.md";
  const source = course + "/Lecture B.md";
  const legacy = course + "/Wiki/Compiled/Lecture A.md";
  const target = course + "/Wiki/Compiled/Lecture B.md";
  const wiki = new CourseWiki(new NodeVaultStore(data.root), [], undefined, undefined, [course]);
  await data.write(legacySource, "Original legacy source");
  await data.write(source, "Original second source");
  const legacyPage = "# Legacy\n<!-- course-wiki:generated -->\nOld synthesis\n";
  await wiki.writePage(course, "Compiled/Lecture A.md", legacyPage, [legacySource], null);
  const edited = legacyPage + "\nPersonal legacy notes";
  await data.write(legacy, edited);
  const compiler = new LlmCompiler(wiki, compilerSettings, async (_url, request) => {
    assert.equal(typeof request.body, "string");
    const payload = JSON.parse(request.body as string) as { messages: { content: string }[] };
    assert.equal((JSON.parse(payload.messages[1].content) as { source: string }).source, source);
    await data.write(target, "# Concurrent draft");
    return modelResponse("Cannot overwrite the draft");
  });
  const result = await compiler.compile(course);
  assert.deepEqual(result.compiled, []);
  assert.ok(result.failed.some(item => item.path === legacy && /Manual review/.test(item.reason)));
  assert.ok(result.failed.some(item => item.path === target && /Wiki page conflict/.test(item.reason)));
  assert.equal(await readFile(join(data.root, legacy), "utf8"), edited);
  assert.equal(await readFile(join(data.root, target), "utf8"), "# Concurrent draft");
  const coverage = await readFile(join(data.root, course + "/Wiki/Coverage.md"), "utf8");
  assert.match(coverage, /Needs review.*Lecture A.*Manual review/);
  assert.match(coverage, /Needs review.*Lecture B.*Wiki page conflict/);

  await unlink(join(data.root, legacySource));
  const removed = await compiler.compile(course);
  assert.ok(removed.failed.some(item => item.path === legacy && /Manual review/.test(item.reason)));
  assert.equal(await readFile(join(data.root, legacy), "utf8"), edited);
});

void test("write conflicts are detected after staging and versioned requests cannot both replace the same page", async t => {
  const data = await fixture();
  t.after(data.close);
  const target = "DEMO101/Wiki/Conflict.md";
  let editDuringStage = false;
  class RacingStore extends NodeVaultStore {
    override async stage(path: string, content: Uint8Array) {
      const staged = await super.stage(path, content);
      if (editDuringStage && path.endsWith("/.wiki_state.json")) await data.write(target, "# Edited during request");
      return staged;
    }
  }
  const wiki = new CourseWiki(new RacingStore(data.root));
  const initial = await wiki.writePage("DEMO101", "Conflict.md", "# Initial", [], "");
  await assert.rejects(wiki.writePage("DEMO101", "Conflict.md", "# Exists", [], null), /Wiki page conflict/);
  const statePath = join(data.root, "DEMO101/Wiki/.wiki_state.json");
  const state = await readFile(statePath, "utf8");
  editDuringStage = true;
  await assert.rejects(wiki.writePage("DEMO101", "Conflict.md", "# Replace", [], initial.content_hash), /Wiki page conflict/);
  assert.equal(await readFile(statePath, "utf8"), state);
  assert.equal(await readFile(join(data.root, target), "utf8"), "# Edited during request");
  editDuringStage = false;
  const expected = hash("# Edited during request");
  const writes = await Promise.allSettled(["# First write", "# Second write"].map(content =>
    wiki.writePage("DEMO101", "Conflict.md", content, [], expected)));
  assert.deepEqual(writes.map(result => result.status), ["fulfilled", "rejected"]);
  assert.equal(await readFile(join(data.root, target), "utf8"), "# First write");
});

void test("configured nested courses isolate roles, search, compilation, coverage, active notes and writes", async t => {
  const data = await fixture();
  t.after(data.close);
  const roots = ["Courses/CS101", "Courses/CS102", "2025/CS101", "2026/CS101"];
  await Promise.all(roots.flatMap((course, index) => [
    data.write(course + "/Lectures/Week 1.md", `# Lecture\nUnique lesson ${index}`),
    data.write(course + "/Wiki/Existing.md", `# Existing Wiki ${index}`),
  ]));
  await data.write("Courses/Parent.md", "# Must not be indexed");
  const store = new NodeVaultStore(data.root);
  const implicit = new CourseWiki(store);
  await implicit.refresh();
  assert.ok(implicit.courseIds().includes("Courses"));
  assert.ok(implicit.courseIds().includes("DEMO101"));
  assert.equal(implicit.activeCourse("Courses/CS102/Lectures/Week 1.md"), "Courses");

  const wiki = new CourseWiki(store, [], undefined, undefined, roots);
  await wiki.refresh();
  assert.deepEqual(wiki.courseIds(), [...roots].sort());
  assert.equal(new Set(wiki.list().map(course => course.display_name)).size, roots.length);
  assert.equal(wiki.activeCourse("Courses/Parent.md"), undefined);
  assert.equal(wiki.search({ query: "Must not be indexed", mode: "exact" }).length, 0);
  const compiler = new LlmCompiler(wiki, compilerSettings, async () => modelResponse("Compiled nested lesson"));
  for (const [index, course] of roots.entries()) {
    const source = course + "/Lectures/Week 1.md";
    assert.equal(wiki.activeCourse(source), course);
    assert.equal(wiki.search({ course, role: "wiki", query: "Existing Wiki" })[0].path, course + "/Wiki/Existing.md");
    assert.equal(wiki.search({ course, query: "Unique lesson " + index, mode: "exact" })[0].path, source);
    assert.deepEqual((await compiler.compile(course)).compiled, [source]);
    const page = course + "/Wiki/Compiled/Lectures/Week 1.md";
    assert.match(await readFile(join(data.root, page), "utf8"), /Compiled nested lesson/);
    const report = await wiki.verify(course);
    assert.match(report.index_path ?? "", new RegExp("^" + course + "/Wiki/"));
    assert.deepEqual(report.uncovered_sources, []);
    const coverage = await readFile(join(data.root, course + "/Wiki/Coverage.md"), "utf8");
    assert.ok(coverage.includes(source.replace(/\.md$/, "")));
    for (const other of roots.filter(root => root !== course)) assert.ok(!coverage.includes(other));
    await assert.rejects(wiki.writePage(course, "Cross.md", "Cross course", [roots[(index + 1) % roots.length] + "/Lectures/Week 1.md"]), /indexed source in this course/);
  }
  await assert.rejects(lstat(join(data.root, "Courses/Wiki")), { code: "ENOENT" });
});

void test("incremental updates read one edited note, purge renamed subtree postings and avoid full scans on repeated writes", async t => {
  const data = await fixture();
  t.after(data.close);
  const reads: string[] = [];
  const lists: string[] = [];
  class CountingStore extends NodeVaultStore {
    override readFile(path: string) { reads.push(path); return super.readFile(path); }
    override list(path: string) { lists.push(path); return super.list(path); }
  }
  const wiki = new CourseWiki(new CountingStore(data.root));
  await wiki.refresh();
  reads.length = 0;
  lists.length = 0;
  await data.write(lecture, "# Edited\nuniqueincremental");
  assert.deepEqual([...await wiki.refreshPaths([{ path: lecture }, { path: lecture }])], ["DEMO101"]);
  assert.deepEqual(reads, [lecture]);
  assert.deepEqual(lists, []);
  assert.equal(wiki.search({ query: "uniqueincremental" })[0].path, lecture);

  const old = "DEMO101/Exam Revision";
  const moved = "DEMO202/Renamed";
  await rename(join(data.root, old), join(data.root, moved));
  const affected = await wiki.refreshPaths([{ path: old, subtree: true, removed: true }, { path: moved, subtree: true }]);
  assert.deepEqual([...affected].sort(), ["DEMO101", "DEMO202"]);
  assert.ok(wiki.search({ query: "PDDL" }).every(hit => hit.path.startsWith(moved + "/")));
  assert.equal(wiki.search({ query: "PDDL", course: "DEMO101" }).length, 0);
  assert.equal((await wiki.reader.read({ path: revision })).freshness, "gone");

  reads.length = 0;
  lists.length = 0;
  await Promise.all(["First.md", "Second.md", "Third.md"].map(path =>
    wiki.writePage("DEMO101", path, "# Incremental write", [], null)));
  assert.deepEqual(lists, []);
  assert.ok(reads.every(path => path.startsWith("DEMO101/Wiki/")));
  assert.equal(new Set(wiki.search({ query: "Incremental write", role: "wiki" }).map(hit => hit.path)).size, 3);
});

void test("compiler refuses an occupied output path and protects concurrent Index and Coverage edits", async t => {
  const data = await fixture();
  t.after(data.close);
  const course = "Courses/CS101";
  const wikiPath = course + "/Wiki/";
  const source = course + "/Lecture.md";
  const concept = wikiPath + "Compiled/Lecture.md";
  const names = ["00 - CS101 Wiki Index.md", "Coverage.md"];
  let race = false;
  class ReportRaceStore extends NodeVaultStore {
    override async stage(path: string, content: Uint8Array) {
      const staged = await super.stage(path, content);
      if (race && names.some(name => path === wikiPath + name)) await data.write(path, "# A concurrent manual report edit");
      return staged;
    }
  }
  await data.write(source, "Original source");
  await data.write(concept, "# A hand-authored concept");
  for (const name of names) await data.write(wikiPath + name, "# Manual report");
  const wiki = new CourseWiki(new ReportRaceStore(data.root), [], undefined, undefined, [course]);
  let modelCalls = 0;
  const compiler = new LlmCompiler(wiki, compilerSettings, async () => {
    modelCalls++;
    return modelResponse("Synthesis");
  });
  const first = await compiler.compile(course);
  assert.ok(first.failed.some(item => item.path === concept && /Manual review/.test(item.reason)));
  assert.equal(modelCalls, 0);
  assert.equal(await readFile(join(data.root, concept), "utf8"), "# A hand-authored concept");
  await unlink(join(data.root, concept));
  await data.write(wikiPath + "New concept.md", "# An additional Wiki concept");
  race = true;
  const second = await compiler.compile(course);
  assert.equal(modelCalls, 1);
  assert.deepEqual(second.compiled, [source]);
  assert.deepEqual(second.failed.map(item => item.path), names.map(name => wikiPath + name));
  assert.ok(second.failed.every(item => /Wiki page conflict/.test(item.reason)));
  for (const name of names) assert.equal(await readFile(join(data.root, wikiPath + name), "utf8"), "# A concurrent manual report edit");
});

void test("paragraph ranking, bilingual aliases, initials and symbol hits preserve their supporting excerpts", async t => {
  const data = await fixture();
  t.after(data.close);
  const path = "DEMO303/Lecture 1.md";
  const filler = "background ".repeat(75);
  const source = [
    "---", 'aliases: ["Dual Descent", "对偶下降"]', "tags: [optimise, math]", "---",
    "# Optimisation", "A proximal threshold controls the step.", filler + "Use λ for the shrinkage parameter.",
    "", "This model uses support vector machines for classification.",
    "", "线性判别分析（LDA） and Principal Component Analysis (PCA).",
    "", "Use $\\theta$, $\\alpha$, $\\beta$, $\\gamma$, $\\sigma$, $\\mu$, $\\nabla$ and $\\sum$.",
    "", "## Momentum", "", "Convergence requires a bounded spectrum.", "",
  ].join("\r\n");
  await data.write(path, source);
  await data.write("DEMO303/Lecture 2.md", "# Separate concepts\nproximal threshold\n\nλ");
  const wiki = new CourseWiki(new NodeVaultStore(data.root));
  await wiki.refresh();
  for (const mode of ["keyword", "auto"] as const) {
    const hit = wiki.search({ query: "proximal threshold \\lambda", mode, role: "lecture", course: "DEMO303" })[0];
    assert.equal(hit.path, path);
    assert.deepEqual([hit.line_start, hit.line_end, hit.heading], [6, 7, "Optimisation"]);
    assert.match(hit.excerpt, /proximal threshold/);
    assert.match(hit.excerpt, /λ/);
    assert.ok(hit.excerpt.length <= 400);
    assert.ok(hit.matches.some(({ start, end, term }) => term === "\\lambda" && hit.excerpt.slice(start, end) === "λ"));
  }
  const crossHeading = wiki.search({ query: "Momentum spectrum", mode: "keyword", course: "DEMO303" })[0];
  assert.deepEqual([crossHeading.line_start, crossHeading.line_end], [15, 17]);
  for (const [query, excerpt] of [
    ["SVM", /support vector machines/], ["LDA", /线性判别分析/], ["PCA", /Principal Component Analysis/],
    ["对偶下降", /对偶下降/], ["DD", /Dual Descent/], ["θ α β γ σ μ ∇ ∑", /\\theta.*\\sum/],
  ] as const) {
    const hit = wiki.search({ query, mode: "keyword", tag: "#OPTIMISE" })[0];
    assert.equal(hit?.path, path, query);
    assert.match(hit.excerpt, excerpt);
  }
  assert.deepEqual(wiki.search({ query: "proximal", tag: "missing", mode: "keyword" }), []);
  assert.deepEqual(wiki.search({ query: "\\lambda", mode: "exact" }), []);
  const exact = wiki.search({ query: `\r\n${filler.slice(0, 90)}`, mode: "exact" })[0];
  assert.deepEqual([exact.line_start, exact.line_end], [6, 7]);
  assert.equal(exact.excerpt, `\n${filler.slice(0, 90)}`);
});

void test("reachable current, stale, linked-only, orphan and uncovered sources are distinct", async t => {
  const data = await fixture();
  t.after(data.close);
  const course = "DEMO303";
  const [current, stale, quiz, orphan, uncovered] = ["Lecture 1", "Lecture 2", "Quiz 2", "Lecture 3", "Lecture 4"].map(name => `${course}/${name}.md`);
  for (const path of [current, stale, quiz, orphan, uncovered]) await data.write(path, "# Overview\nIntro\n\n## Reference\nSupporting evidence. ^support");
  const wiki = new CourseWiki(new NodeVaultStore(data.root));
  await wiki.refresh();
  const page = await wiki.writePage(course, "Concepts/Common.md", "# Common Concept\n[[Lecture 1#^support]]\n" +
    [stale, quiz].map(path => `[[${path}#Reference]]`).join("\n"), [current, stale]);
  await wiki.writePage(course, "Orphan.md", "# Orphan claim", [orphan]);
  await wiki.writePage(course, "Coverage.md", `[[Orphan]]\n[[${uncovered}]]`);
  await wiki.writePage(course, "00 - DEMO303 Wiki Index.md", "[[Concepts/Common]]\n[[Coverage]]");
  const latest = "# Overview\nIntro\nMore material\n\n## Reference\nChanged evidence.";
  await data.write(stale, latest);
  await wiki.refreshPaths([{ path: stale }]);
  const report = await wiki.verify(course);
  assert.deepEqual(report.verified_sources, [current]);
  assert.deepEqual(report.stale_sources, [stale]);
  assert.deepEqual(report.linked_only_sources, [quiz]);
  assert.deepEqual(report.unreachable_sources, [orphan]);
  assert.deepEqual(report.uncovered_sources, [uncovered]);
  assert.deepEqual(report.uncovered_lectures, [uncovered]);
  assert.deepEqual(report.orphan_pages, [`${course}/Wiki/Orphan.md`]);
  const sources = () => wiki.search({ query: "Common Concept", role: "wiki" }).find(hit => hit.path === page.path)?.cited_sources;
  const refs = sources();
  assert.equal(refs?.length, 2);
  assert.equal(refs[0].status, "current");
  assert.equal(refs[0].location?.line_start, 5);
  assert.equal(refs[0].location?.block, "support");
  assert.equal(refs[1].status, "stale");
  assert.equal(refs[1].latest?.line_start, 5);
  assert.equal(refs[1].latest?.content_hash, hash(latest));
  const evidence = await wiki.reader.read({ evidence_id: refs[1].latest?.evidence_id });
  assert.ok("text" in evidence && evidence.text.includes("Changed evidence"));
  await unlink(join(data.root, stale));
  await wiki.refreshPaths([{ path: stale, removed: true }]);
  assert.deepEqual(sources()?.[1], { path: stale, cited_hash: refs[1].cited_hash, status: "missing" });
  const compiler = new LlmCompiler(wiki, { apiKey: "demo-key", baseUrl: "https://example.invalid", model: "fixture" },
    async () => ({ ok: false, status: 429, json: () => Promise.resolve({}) }));
  await compiler.compile(course);
  const coverage = await readFile(join(data.root, course, "Wiki/Coverage.md"), "utf8");
  for (const title of ["Verified sources", "Stale sources", "Linked-only sources", "Unreachable sources", "Uncovered sources"]) {
    assert.ok(coverage.includes(`## ${title}`), title);
  }
  for (const path of [current, quiz, orphan, uncovered]) assert.ok(coverage.includes(`[[${path.slice(0, -3)}]]`));
  assert.ok(coverage.startsWith("[[Orphan]]\n"));
});

void test("CRLF formula cells, row cursors, ambiguous and HTML tables, and long-line cursors", async t => {
  const data = await fixture();
  t.after(data.close);
  const path = "DEMO303/Lecture Tables.md";
  const line = "a".repeat(47_999) + "🌱" + "b".repeat(1000);
  const rows = ["| $|x|$ | `a|b` |", "| $\\|w\\|_2$ | $$P(A|B)$$ |", "| $P(A|B)$ | ``a ` | b`` |",
    ...Array.from({ length: 42 }, (_, i) => `| Item ${i + 4} | Outcome ${i + 4} |`)];
  const content = [
    "# Formula tables", "", "| Expression | Meaning |", "| --- | --- |", ...rows,
    "", "| Col A | Col B |", "| --- | --- |", "| one | two | stray |", "",
    "<table class=\"sample\">", "<tr><td>A</td><td>B</td></tr>", "</table>", "", line,
  ].join("\r\n");
  const wiki = new CourseWiki(new NodeVaultStore(data.root));
  await data.write(path, content);
  await wiki.refresh();
  const first = await wiki.reader.table({ path, table_index: 1 });
  assert.ok("rows" in first && "next_row" in first);
  assert.deepEqual(first.headers, ["Expression", "Meaning"]);
  assert.deepEqual(first.rows.slice(0, 3), [
    ["$|x|$", "`a|b`"], ["$\\|w\\|_2$", "$$P(A|B)$$"], ["$P(A|B)$", "``a ` | b``"],
  ]);
  assert.deepEqual([first.line_start, first.line_end, first.total_rows, first.returned_rows, first.next_row, first.truncated], [3, 49, 45, 40, 40, true]);
  const last = await wiki.reader.table({ path, table_index: 1, row_start: first.next_row, content_hash: first.content_hash, limit: 5 });
  assert.ok("rows" in last);
  assert.deepEqual([last.returned_rows, last.truncated, "next_row" in last], [5, false, false]);
  assert.deepEqual(last.rows.at(-1), ["Item 45", "Outcome 45"]);
  for (const [index, structure, start, end] of [[2, "ambiguous", 51, 53], [3, "html_table", 55, 57]] as const) {
    const result = await wiki.reader.table({ path, table_index: index });
    assert.ok("structure" in result && "markdown" in result);
    assert.deepEqual([result.structure, result.line_start, result.line_end, result.rows], [structure, start, end, []]);
    assert.equal(result.markdown, content.split("\r\n").slice(start - 1, end).join("\n"));
  }
  const page = await wiki.reader.read({ path, line_start: 59 });
  assert.ok("text" in page && "next_char_offset" in page);
  assert.deepEqual([page.line_start, page.line_end, page.next_char_offset, page.truncated], [59, 59, 47_999, true]);
  const continuation = await wiki.reader.read({ evidence_id: page.evidence_id, char_offset: 47_999, content_hash: page.content_hash });
  assert.ok("text" in continuation);
  assert.equal(page.text + continuation.text, line);
  assert.equal(continuation.truncated, false);
  await assert.rejects(wiki.reader.read({ path, line_start: 59, char_offset: 47_999 }), /previous content_hash or evidence_id/);
  const one = await wiki.reader.read({ path, line_start: 59, char_offset: 47_999, max_chars: 1, content_hash: page.content_hash });
  assert.ok("text" in one && one.text === "🌱");
  await data.write(path, content.replace("Item 45", "Changed item"));
  for (const result of [
    await wiki.reader.table({ path, table_index: 1, row_start: 40, content_hash: first.content_hash }),
    await wiki.reader.read({ path, line_start: 59, char_offset: 47_999, content_hash: page.content_hash }),
  ]) {
    assert.equal(result.freshness, "stale");
    assert.ok("reason" in result && /Re-read/.test(result.reason ?? ""));
    assert.ok(!("rows" in result) && !("text" in result));
  }
});

void test("managed section updates preserve surrounding CRLF and other citations; BYOK compiles externally cited sources", async t => {
  const data = await fixture();
  t.after(data.close);
  const course = "DEMO303";
  const [sourceA, sourceB] = [`${course}/Lecture A.md`, `${course}/Lecture B.md`];
  const [path, relative] = [`${course}/Wiki/Concepts/Shared.md`, "Concepts/Shared.md"];
  await data.write(sourceA, "# Source A\nAssumption A.");
  await data.write(sourceB, "# Source B\nAssumption B.");
  const manual = `---\r\ncourse_wiki_sources: ["${sourceA}", "${sourceB}"]\r\n---\r\n# Shared concept\r\nHandwritten note  \r\n`;
  const wiki = new CourseWiki(new NodeVaultStore(data.root));
  await wiki.refresh();
  const external = await wiki.writePage(course, relative, manual, [sourceA], null);
  const section_id = "external-lecture-b";
  const b = await wiki.writePage(course, relative, "Condition B.", [sourceB], external.content_hash, { section_id, section_title: "External notes" });
  assert.equal((await wiki.writePage(course, relative, "Condition B.", [sourceB], b.content_hash, { section_id, section_title: "External notes" })).content_hash, b.content_hash);
  await assert.rejects(wiki.writePage(course, relative, "No CAS", [], undefined, { section_id }), /expected_page_hash/);
  await assert.rejects(wiki.writePage(course, relative, "Wrong snapshot", [], external.content_hash, { section_id }), /changed/i);
  assert.ok(wiki.changes(course).unchanged.includes(sourceA));
  const summaries: string[] = [];
  const request: ChatRequest = async (_url, { body }) => {
    assert.ok(typeof body === "string");
    const payload = JSON.parse(body) as { messages: { content: string }[] };
    const { source } = JSON.parse(payload.messages[1].content) as { source: string };
    summaries.push(source);
    return { ok: true, status: 200, json: () => Promise.resolve({ choices: [{ message: { content: "Supported conditions from this lecture." } }] }) };
  };
  const compiler = new LlmCompiler(wiki, { baseUrl: "https://example.invalid", apiKey: "demo-key", model: "fixture" }, request);
  assert.deepEqual((await compiler.compile(course)).compiled, [sourceA, sourceB]);
  const text = await readFile(join(data.root, path), "utf8");
  assert.ok(text.startsWith(manual));
  assert.ok(text.includes("## External notes\r\n\r\nCondition B."));
  for (const source of [sourceA, sourceB]) {
    assert.ok(text.includes(`<!-- course-wiki:section-start source-${hash(source)} -->`));
    const state = wiki.findCourse(course).state;
    assert.equal(state.pages[`${course}/Wiki/Compiled/${source.split("/").at(-1)}`].compiled_source, source);
  }
  assert.deepEqual((await compiler.compile(course)).compiled, []);
  assert.deepEqual(summaries, [sourceA, sourceB]);
  const edited = text.replace("Condition B.", "Manual edit in external block.");
  await data.write(path, edited);
  await wiki.refreshPaths([{ path }]);
  await assert.rejects(wiki.writePage(course, relative, "Replacement", [], hash(edited), { section_id }), /Manual review/);
  await data.write(sourceB, "# Source B\nNew assumptions.");
  assert.deepEqual((await compiler.compile(course)).compiled, [sourceB]);
  const after = await readFile(join(data.root, path), "utf8");
  assert.ok(after.startsWith(manual) && after.includes("Manual edit in external block."));
  const state = wiki.findCourse(course).state.pages[path];
  assert.equal(state.sections?.[section_id].sources[sourceB], hash("# Source B\nAssumption B."));
  assert.equal(state.sections?.[`source-${hash(sourceB)}`].sources[sourceB], hash("# Source B\nNew assumptions."));
  const hit = wiki.search({ query: "Shared concept", role: "wiki", course })[0];
  assert.deepEqual(hit.cited_sources?.filter(source => source.path === sourceB).map(source => source.status).sort(), ["current", "stale"]);
  assert.equal((await wiki.verify(course)).source_changed.includes(path), true);
});

void test("BYOK protects legacy MCP-edited pages, tracks compiled_source_hash independently, and ignores secondary citation deletions", async t => {
  const data = await fixture();
  t.after(data.close);
  const course = "Courses/CS101";
  const legacySource = course + "/Legacy Lecture.md";
  const legacyPagePath = course + "/Wiki/Compiled/Legacy Lecture.md";
  const lectureA = course + "/Lecture A.md";
  const quizB = course + "/Week 1 Quiz.md";
  const pageA = course + "/Wiki/Compiled/Lecture A.md";
  const wiki = new CourseWiki(new NodeVaultStore(data.root), [], undefined, undefined, [course]);

  // 1. Legacy generated page (no managed_hash) updated via MCP with handwritten notes must never be wiped.
  await data.write(legacySource, "# Legacy v1");
  await wiki.refresh();
  const legacyBase = "# Legacy Lecture\n<!-- course-wiki:generated -->\nOld v1 synthesis.\n";
  const firstLegacy = await wiki.writePage(course, "Compiled/Legacy Lecture.md", legacyBase, [legacySource], null);
  const mcpLegacy = legacyBase + "\nMy handwritten notes added through MCP.\n";
  await wiki.writePage(course, "Compiled/Legacy Lecture.md", mcpLegacy, [legacySource], firstLegacy.content_hash);
  await data.write(legacySource, "# Legacy v2");

  // 2. Active lecture compiled by BYOK + secondary Quiz B.
  await data.write(lectureA, "# Lecture A v1");
  await data.write(quizB, "# Quiz B");
  let version = "v1";
  let calls = 0;
  const compiledSources: string[] = [];
  const compiler = new LlmCompiler(wiki, compilerSettings, async (_url, { body }) => {
    calls++;
    const payload = JSON.parse(body as string) as { messages: { content: string }[] };
    const { source } = JSON.parse(payload.messages[1].content) as { source: string };
    assert.notEqual(source, legacySource, "Legacy page without managed_hash should fail before invoking LLM");
    compiledSources.push(source);
    return modelResponse(`Compiled ${version} summary of ${source}.`);
  });

  const run1 = await compiler.compile(course);
  assert.deepEqual(run1.compiled, [lectureA, quizB]);
  assert.deepEqual(compiledSources, [lectureA, quizB]);
  assert.ok(run1.failed.some(item => item.path === legacyPagePath && /Manual review/.test(item.reason)));
  assert.equal(await readFile(join(data.root, legacyPagePath), "utf8"), mcpLegacy);

  // Update Lecture A to v2, then let MCP append handwritten notes outside the managed block and cite v2.
  await data.write(lectureA, "# Lecture A v2");
  await wiki.refreshPaths([{ path: lectureA }]);
  const currentA = await readFile(join(data.root, pageA), "utf8");
  const lectureAHashV2 = wiki.findCourse(course).notes.find(note => note.path === lectureA)!.content_hash;
  const quizBHash = wiki.findCourse(course).notes.find(note => note.path === quizB)!.content_hash;
  const mcpA = currentA + "\nMCP personal note outside managed block.\n";
  await wiki.writePage(
    course,
    "Compiled/Lecture A.md",
    mcpA,
    [
      { path: lectureA, content_hash: lectureAHashV2 },
      { path: quizB, content_hash: quizBHash },
    ],
    hash(currentA),
  );
  // Even though page.sources[lectureA] is already v2, compiled_source_hash is still v1, so BYOK must recompile!
  assert.ok(wiki.changes(course).source_changed.includes(pageA));
  version = "v2";
  const callsBeforeV2 = calls;
  const run2 = await compiler.compile(course);
  assert.deepEqual(run2.compiled, [lectureA]);
  assert.equal(calls, callsBeforeV2 + 1);
  const updatedA = await readFile(join(data.root, pageA), "utf8");
  assert.match(updatedA, /Compiled v2 summary of Courses\/CS101\/Lecture A\.md\./);
  assert.match(updatedA, /MCP personal note outside managed block\./);
  assert.equal(wiki.findCourse(course).state.pages[pageA].compiled_source_hash, lectureAHashV2);

  // Next compile with no source changes should skip LLM calls.
  const run3 = await compiler.compile(course);
  assert.deepEqual(run3.compiled, []);
  assert.equal(calls, callsBeforeV2 + 1);

  // 3. Delete secondary citation Quiz B while Lecture A still exists: must NOT retire Lecture A's summary!
  await unlink(join(data.root, quizB));
  const run4 = await compiler.compile(course);
  assert.deepEqual(run4.removed, [course + "/Wiki/Compiled/Week 1 Quiz.md"]);
  assert.deepEqual(run4.compiled, []);
  const afterQuizDelete = await readFile(join(data.root, pageA), "utf8");
  assert.match(afterQuizDelete, /Compiled v2 summary of Courses\/CS101\/Lecture A\.md\./);
  assert.doesNotMatch(afterQuizDelete, /course-wiki:source-removed/);
  assert.ok(run4.health.verified_sources.includes(lectureA));
  assert.match(await readFile(join(data.root, course + "/Wiki/Coverage.md"), "utf8"), /Deleted source: Courses\/CS101\/Week 1 Quiz\.md/);
});

void test("verifyWithGraph matches verify exactly with zero extra disk reads across cycles, mixed hashes, missing sources, and state errors", async t => {
  const data = await fixture();
  t.after(data.close);
  const course = "GRAPH101";
  const srcA = `${course}/Lecture 1.md`;
  const srcB = `${course}/Lecture 2.md`;
  const srcDeleted = `${course}/Lecture 3.md`;
  const srcUncovered = `${course}/Lab 1.md`;
  await data.write(srcA, "# Lecture 1\n## Intro\nCore content.");
  await data.write(srcB, "# Lecture 2\nInitial content.");
  await data.write(srcDeleted, "# Lecture 3\nWill be deleted.");
  await data.write(srcUncovered, "# Lab 1\nUncovered lab.");

  const baseStore = new NodeVaultStore(data.root);
  let readCount = 0;
  const countingStore: VaultStore = {
    name: baseStore.name,
    list: path => baseStore.list(path),
    existingFile: path => baseStore.existingFile(path),
    readFile: path => { readCount++; return baseStore.readFile(path); },
    ensureDirectory: path => baseStore.ensureDirectory(path),
    lock: path => baseStore.lock(path),
    stage: (path, bytes) => baseStore.stage(path, bytes),
    removeFile: (path, expectedHash) => baseStore.removeFile(path, expectedHash),
  };

  const wiki = new CourseWiki(countingStore);
  await wiki.refresh();
  // Create cyclic concepts A <-> B, mixed current/stale section citations, broken anchor, missing source, and orphan concept
  await wiki.writePage(course, "00 - GRAPH101 Wiki Index.md", "# Index\n[[Concept A]]\n[[Lecture 1#MissingHeading]]", undefined, null);
  const cA = await wiki.writePage(course, "Concept A.md", "# Concept A\nLinks [[Concept B]] and [[Lecture 1]].", undefined, null);
  const cA1 = await wiki.writePage(course, "Concept A.md", "Section 1 old cite.", [srcA], cA.content_hash, { section_id: "sec-old" });
  // Edit srcA so sec-old becomes stale, then add sec-new citing current srcA!
  await data.write(srcA, "# Lecture 1\n## Intro\nUpdated content.");
  await wiki.refreshPaths([{ path: srcA }]);
  await wiki.writePage(course, "Concept A.md", "Section 2 new cite.", [srcA], cA1.content_hash, { section_id: "sec-new" });
  await wiki.writePage(course, "Concept B.md", "# Concept B\nLinks back to [[Concept A]].", [srcB, srcDeleted], null);
  await wiki.writePage(course, "Orphan.md", "# Orphan\nNot linked from index.", [srcB], null);
  // Delete srcDeleted so it becomes a missing-source node
  await unlink(join(data.root, srcDeleted));
  await wiki.refreshPaths([{ path: srcDeleted, removed: true }]);

  // Compare verify() vs verifyWithGraph() with zero extra disk reads
  const reportOnly = await wiki.verify(course);
  const readsBefore = readCount;
  const { report, graph } = await wiki.verifyWithGraph(course);
  assert.equal(readCount - readsBefore, 0, "verifyWithGraph must perform 0 extra disk reads");
  assert.deepEqual(report, reportOnly);

  // Mixed current+stale edge preserved on Concept A -> Lecture 1 even though Lecture 1 is Verified overall
  const mixedEdge = graph.edges.find(e => e.kind === "cites" && e.from === `${course}/Wiki/Concept A.md` && e.to === srcA);
  assert.ok(mixedEdge);
  assert.deepEqual(mixedEdge.statuses, ["stale", "current"]);
  assert.equal(graph.nodes.find(n => n.path === srcA)?.status, "verified");

  // Missing cited source appears as missing-source node with missing edge
  assert.equal(graph.nodes.find(n => n.path === srcDeleted)?.kind, "missing-source");
  assert.deepEqual(
    graph.edges.find(e => e.kind === "cites" && e.from === `${course}/Wiki/Concept B.md` && e.to === srcDeleted)?.statuses,
    ["missing"],
  );

  // Cycle-safe blast radius traversal and zero disk reads during projection/focus
  const blast = traceBlastRadius(graph, srcA);
  assert.ok(blast.upstream.has(`${course}/Wiki/Concept A.md`));
  assert.ok(blast.upstream.has(`${course}/Wiki/Concept B.md`));
  assert.ok(blast.upstream.has(`${course}/Wiki/00 - GRAPH101 Wiki Index.md`));
  assert.equal(defaultGraphFilter(report), "issues");
  const staleProj = projectEvidenceGraph(graph, report, { filter: "stale", focus: srcA });
  assert.equal(staleProj.mode, "graph");
  assert.ok(staleProj.visibleNodes.some(n => n.path === srcA));
  assert.ok(staleProj.visibleNodes.some(n => n.path === `${course}/Wiki/Concept A.md`));
  assert.equal(readCount - readsBefore, 0, "projection and tracing must perform 0 disk reads");

  // Corrupt state file -> graceful degradation (state_error, source status unknown, links still resolved)
  await data.write(`${course}/Wiki/.wiki_state.json`, "{bad json");
  await wiki.refresh(true);
  const brokenState = await wiki.verifyWithGraph(course);
  assert.ok(brokenState.report.state_error);
  assert.equal(defaultGraphFilter(brokenState.report), "all");
  assert.ok(!projectEvidenceGraph(brokenState.graph, brokenState.report, { filter: "all" }).issueGroups.some(group => group.id === "uncovered"));
  assert.equal(brokenState.graph.nodes.find(n => n.path === srcA)?.status, "unknown");
  assert.ok(brokenState.graph.edges.some(e => e.kind === "navigates" && e.from === `${course}/Wiki/Concept A.md` && e.to === `${course}/Wiki/Concept B.md`));
});

void test("large 155-note course caps graph rendering at 40 nodes / 80 edges and paginates neighbors", async t => {
  const data = await fixture();
  t.after(data.close);
  const course = "BIG101";
  const sources: string[] = [];
  for (let i = 1; i <= 155; i++) {
    const p = `${course}/Lecture ${String(i).padStart(3, "0")}.md`;
    sources.push(p);
    await data.write(p, `# Lecture ${i}\nNote ${i}.`);
  }
  const wiki = new CourseWiki(new NodeVaultStore(data.root));
  await wiki.refresh();
  const hubLinks = sources.slice(0, 60).map(p => `[[${p}]]`).join("\n");
  await wiki.writePage(course, "00 - BIG101 Wiki Index.md", "# Index\n[[Hub Concept]]", undefined, null);
  await wiki.writePage(course, "Hub Concept.md", `# Hub\n${hubLinks}`, sources.slice(0, 60), null);

  const { report, graph } = await wiki.verifyWithGraph(course);
  assert.ok(graph.nodes.length >= 157);
  const defaultView = projectEvidenceGraph(graph, report, { filter: "all" });
  assert.equal(defaultView.focus, `${course}/Wiki/00 - BIG101 Wiki Index.md`);
  assert.ok(defaultView.visibleNodes.some(node => node.kind === "index"));
  const hubPath = `${course}/Wiki/Hub Concept.md`;
  const page1 = projectEvidenceGraph(graph, report, { filter: "all", focus: hubPath, page: 1 });
  assert.equal(page1.mode, "summary");
  assert.ok(page1.visibleNodes.length <= 40);
  assert.ok(page1.visibleEdges.length <= 80);
  assert.equal(page1.totalNeighbors, 61); // Index + 60 cited sources
  assert.equal(page1.totalNeighborPages, 4); // ceil(61 / 20)
  const page2 = projectEvidenceGraph(graph, report, { filter: "all", focus: hubPath, page: 2 });
  assert.equal(page2.neighborPage, 2);
  assert.notDeepEqual(page1.visibleNodes.map(n => n.path), page2.visibleNodes.map(n => n.path));
});

void test("flat vaults index, read, cite, audit and compile root-level notes", async t => {
  const vault = await emptyVault();
  t.after(vault.close);
  const source = "# Inbox\n\n[[./Notes#Research]]\n\n| Metric | Result |\n| --- | --- |\n| Recall | 91% |\n";
  await vault.write("Inbox.md", source);
  await vault.write("Notes.md", "# Research\nLongitudinal observations.\n");
  const store = new NodeVaultStore(vault.root);
  const wiki = new CourseWiki(store);
  await wiki.refresh();
  assert.deepEqual(wiki.courseIds(), ["."]);
  assert.equal(wiki.list()[0].display_name, "Vault root");
  assert.equal(wiki.activeCourse("Inbox.md"), ".");
  assert.deepEqual(wiki.changes(".").added, ["Inbox.md", "Notes.md"]);

  const [hit] = wiki.search({ course: ".", query: "Recall", role: "table" });
  assert.equal(hit.path, "Inbox.md");
  assert.equal((await wiki.reader.read({ evidence_id: hit.evidence_id })).freshness, "current");
  const table = await wiki.reader.table({ path: "Inbox.md", table_index: 1 });
  assert.ok("rows" in table);
  assert.deepEqual(table.rows, [["Recall", "91%"]]);
  assert.equal((await wiki.related("Inbox.md")).outgoing[0].path, "Notes.md");
  assert.equal((await wiki.related("Notes.md")).backlinks[0].source, "Inbox.md");

  const page = await wiki.writePage(".", "Concepts/Recall.md", "# Recall\nManual context.\n", ["Inbox.md"], null);
  const section = await wiki.writePage(".", "Concepts/Recall.md", "[[Notes#Research]]", ["Notes.md"], page.content_hash, {
    section_id: "research",
  });
  assert.equal(section.path, "Wiki/Concepts/Recall.md");
  assert.match(await readFile(join(vault.root, section.path), "utf8"), /Manual context\.[\s\S]*section-start research/);
  const index = await wiki.writePage(".", indexTitle(".") + ".md", "# Index\n[[Concepts/Recall]]", [], null);
  assert.equal(index.path, "Wiki/00 - Vault Wiki Index.md");
  assert.equal(wiki.activeCourse(index.path), ".");
  assert.deepEqual(wiki.noteContext("Inbox.md")?.citingPages, [section.path]);
  assert.deepEqual(wiki.noteContext(section.path)?.sources.map(item => item.path), ["Inbox.md", "Notes.md"]);
  assert.deepEqual(wiki.changes(".").unchanged, ["Inbox.md", "Notes.md"]);
  const report = await wiki.verify(".");
  assert.equal(report.index_path, index.path);
  assert.deepEqual(report.verified_sources, ["Inbox.md", "Notes.md"]);
  assert.deepEqual(report.broken_links, []);
  const { graph } = await wiki.verifyWithGraph(".");
  assert.ok(graph.nodes.some(node => node.path === "Inbox.md" && node.status === "verified"));

  await wiki.refresh();
  assert.deepEqual((await wiki.verify(".")).verified_sources, report.verified_sources);
  await vault.write("Inbox.md", source.replace("91%", "93%"));
  await wiki.refreshPaths([{ path: "Inbox.md" }]);
  assert.deepEqual(wiki.changes(".").source_changed, [section.path]);
  assert.deepEqual((await wiki.verify(".")).stale_sources, ["Inbox.md"]);
  const compiler = new LlmCompiler(wiki, { baseUrl: "https://example.com", apiKey: "dummy", model: "example" },
    () => Promise.resolve(modelResponse("A source-grounded summary.")));
  const compiled = await compiler.compile(".");
  assert.deepEqual(compiled.failed, []);
  assert.deepEqual(compiled.compiled, ["Inbox.md", "Notes.md"]);
  assert.match(await readFile(join(vault.root, "Wiki/Compiled/Inbox.md"), "utf8"), /\[\[Inbox\]\]/);
  assert.deepEqual((await wiki.verify(".")).verified_sources, ["Inbox.md", "Notes.md"]);
  assert.equal(await readFile(join(vault.root, "Inbox.md"), "utf8"), source.replace("91%", "93%"));
});

void test("automatic and explicit roots assign mixed vault notes exactly once through incremental changes", async t => {
  const vault = await emptyVault();
  t.after(vault.close);
  await Promise.all([
    vault.write("ML-101/Lecture 1.md", "# Models\nShared-term.\n"),
    vault.write("ML-101/Wiki/Old.md", "# ML Wiki\nShared-term.\n"),
    vault.write("ML-101/Nested/Deep.md", "# Deep\nShared-term.\n"),
    vault.write("Other/Note.md", "# Other\nShared-term.\n"),
  ]);
  const store = new NodeVaultStore(vault.root);
  const wiki = new CourseWiki(store);
  await wiki.refresh();
  assert.deepEqual(wiki.courseIds(), ["ML-101", "Other"]);
  await vault.write("Inbox.md", "# Inbox\nShared-term.\n");
  await wiki.refreshPaths([{ path: "Inbox.md" }]);
  assert.deepEqual(wiki.courseIds(), [".", "ML-101", "Other"]);
  await assert.rejects(wiki.writePage(".", "../ML-101/Wiki/Old.md", "unsafe"), /Invalid/);
  await assert.rejects(wiki.writePage(".", "Bad citation.md", "unsafe", ["ML-101/Lecture 1.md"]), /indexed source in this course/);
  await wiki.writePage(".", "Topics/Root.md", "# Root Wiki\nShared-term.\n", ["Inbox.md"]);
  const paths = wiki.courseIds().flatMap(course => wiki.findCourse(course).notes.map(note => note.path));
  assert.equal(new Set(paths).size, paths.length);
  assert.deepEqual(wiki.findCourse(".").notes.map(note => note.path), ["Inbox.md", "Wiki/Topics/Root.md"]);
  assert.equal(wiki.activeCourse("ML-101/Wiki/Old.md"), "ML-101");
  assert.deepEqual(wiki.search({ course: ".", query: "Shared-term", mode: "exact" }).map(hit => hit.path).sort(), ["Inbox.md", "Wiki/Topics/Root.md"]);
  assert.equal(await readFile(join(vault.root, "ML-101/Wiki/Old.md"), "utf8"), "# ML Wiki\nShared-term.\n");

  const nested = new CourseWiki(store, [], undefined, undefined, ["ML-101/Nested"]);
  await nested.refresh();
  assert.deepEqual(nested.courseIds(), ["ML-101/Nested"]);
  assert.equal(nested.activeCourse("Inbox.md"), undefined);
  assert.equal((await nested.reader.read({ path: "Inbox.md" })).freshness, "gone");
  assert.deepEqual(nested.findCourse("ML-101/Nested").notes.map(note => note.path), ["ML-101/Nested/Deep.md"]);

  const explicit = new CourseWiki(store, [], undefined, undefined, [".", "ML-101", "ML-101/Nested"]);
  await explicit.refresh();
  assert.deepEqual(explicit.courseIds(), [".", "ML-101", "ML-101/Nested"]);
  assert.deepEqual(explicit.findCourse(".").notes.map(note => note.path), ["Inbox.md", "Wiki/Topics/Root.md"]);
  assert.deepEqual(explicit.findCourse("ML-101").notes.map(note => note.path), ["ML-101/Lecture 1.md", "ML-101/Wiki/Old.md"]);
  assert.deepEqual(explicit.findCourse("ML-101/Nested").notes.map(note => note.path), ["ML-101/Nested/Deep.md"]);
  assert.equal(explicit.activeCourse("Other/Note.md"), undefined);

  await rename(join(vault.root, "Wiki/Topics"), join(vault.root, "Wiki/Updated"));
  await wiki.refreshPaths([{ path: "Wiki/Topics", subtree: true, removed: true }, { path: "Wiki/Updated", subtree: true }]);
  assert.deepEqual(wiki.findCourse(".").notes.map(note => note.path), ["Inbox.md", "Wiki/Updated/Root.md"]);
  await rm(join(vault.root, "Wiki"), { recursive: true });
  await wiki.refreshPaths([{ path: "Wiki", subtree: true, removed: true }]);
  assert.deepEqual(wiki.findCourse(".").notes.map(note => note.path), ["Inbox.md"]);
  await unlink(join(vault.root, "Inbox.md"));
  await wiki.refreshPaths([{ path: "Inbox.md", removed: true }]);
  assert.deepEqual(wiki.courseIds(), ["ML-101", "Other"]);
});

const preciseCourse = "PRECISE";
const precisePath = "PRECISE/Lecture.md";
const preciseState = "PRECISE/Wiki/.wiki_state.json";
const preciseText = [
  "# First", "alpha  $A^2$", "", "# Second", "beta XYZ", "",
  "| Model | Score |", "|---|---|", "| A | 17 |", "",
  "| Item | Mass |", "|---|---|", "| B | 23 |", "",
  "# Appendix", "unrelated detail", "",
].join("\n");

async function preciseCitation(wiki: CourseWiki, kind: "heading" | "table", target: number): Promise<Citation> {
  const result = kind === "heading"
    ? await wiki.reader.read({ path: precisePath, line_start: target, line_end: target })
    : await wiki.reader.table({ path: precisePath, table_index: target });
  assert.ok("evidence_id" in result && result.evidence_id);
  return { evidence_id: result.evidence_id, scope: kind };
}

function preciseResult(wiki: CourseWiki, query: string) {
  const [hit] = wiki.search({ course: preciseCourse, query, role: "wiki", mode: "exact" });
  assert.ok(hit?.cited_sources?.length, query);
  assert.deepEqual(wiki.noteContext(hit.path)?.sources, hit.cited_sources);
  return hit.cited_sources;
}

void test("citation review preserves independent statuses and filters by source, page, and issue", async t => {
  const data = await emptyVault();
  t.after(data.close);
  const other = "PRECISE/Other.md";
  await data.write(precisePath, preciseText);
  await data.write(other, "# Other");
  const wiki = new CourseWiki(new NodeVaultStore(data.root));
  await wiki.refresh();
  const heading = await preciseCitation(wiki, "heading", 2);
  const table = await preciseCitation(wiki, "table", 1);
  const a = await wiki.writePage(preciseCourse, "A.md", "# A", [other, heading], null);
  await wiki.writePage(preciseCourse, "A.md", "Managed proof", [table], a.content_hash, { section_id: "metrics" });
  const b = await wiki.writePage(preciseCourse, "B.md", "# B", [precisePath], null);
  await data.write(precisePath, preciseText.replace("| A | 17 |", "| A | 18 |"));
  await wiki.refreshPaths([{ path: precisePath }]);

  const all = wiki.citationReview(preciseCourse);
  assert.deepEqual(all.summary, { total: 4, issues: 2, affectedPages: 2, affectedSources: 1 });
  const source = wiki.citationReview(preciseCourse, { source: precisePath });
  assert.deepEqual(source.items.map(item => [item.page, item.status]), [[a.path, "stale"], [b.path, "stale"], [a.path, "current"]]);
  assert.deepEqual(wiki.noteContext(precisePath)?.citingReferences, source.items);
  assert.deepEqual(wiki.noteContext(precisePath)?.citingPages, [a.path, b.path]);
  const page = wiki.citationReview(preciseCourse, { page: a.path });
  assert.deepEqual(wiki.noteContext(a.path)?.pageReferences, page.items);
  assert.deepEqual(page.summary, { total: 3, issues: 1, affectedPages: 1, affectedSources: 1 });
  const issues = wiki.citationReview(preciseCourse, { source: precisePath, page: a.path, issuesOnly: true });
  assert.deepEqual(issues.summary, { total: 1, issues: 1, affectedPages: 1, affectedSources: 1 });
  assert.deepEqual(issues.items.map(item => [item.scope?.kind, item.section_id, item.reason, item.location?.line_start]), [
    ["table", "metrics", "content_changed", 7],
  ]);
  assert.deepEqual(wiki.citationReview(preciseCourse, { source: other, page: b.path }).items, []);
  assert.deepEqual(wiki.citationReview(preciseCourse, { issuesOnly: true }).items, source.items.slice(0, 2));
});

void test("citation review reuses the index without reads and replaces it on note and state changes", async t => {
  const data = await emptyVault();
  t.after(data.close);
  await data.write(precisePath, preciseText);
  const store = new NodeVaultStore(data.root);
  let reads = 0;
  const read = store.readFile.bind(store);
  store.readFile = (path: string) => { reads++; return read(path); };
  const wiki = new CourseWiki(store);
  await wiki.refresh();
  const heading = await preciseCitation(wiki, "heading", 2);
  const table = await preciseCitation(wiki, "table", 1);
  const page = await wiki.writePage(preciseCourse, "A.md", "# A", [heading, table], null);
  const state = await readFile(join(data.root, preciseState), "utf8");
  const snapshot = wiki.findCourse(preciseCourse);
  const before = reads;
  const index = citationReviewIndex(snapshot);
  assert.equal(citationReviewIndex(snapshot), index);
  assert.equal(wiki.citationReview(preciseCourse).summary.issues, 0);
  assert.equal(wiki.noteContext(page.path)?.pageReferences.length, 2);
  assert.equal(reads, before);

  const changed = preciseText.replace("# First", "# Renamed").replace("| A | 17 |", "| A | 17 |\n\n| Model | Score |\n|---|---|\n| Other | 19 |");
  await data.write(precisePath, changed);
  await wiki.refreshPaths([{ path: precisePath }]);
  assert.notEqual(citationReviewIndex(wiki.findCourse(preciseCourse)), index);
  const issues = wiki.citationReview(preciseCourse, { issuesOnly: true }).items;
  assert.deepEqual(issues.map(item => [item.reason, item.location]), [["anchor_missing", undefined], ["anchor_ambiguous", undefined]]);
  assert.equal(await readFile(join(data.root, preciseState), "utf8"), state);

  await data.write(preciseState, "{invalid");
  await wiki.refreshCitationState(preciseCourse);
  const degraded = wiki.citationReview(preciseCourse, { source: precisePath, issuesOnly: true });
  assert.ok(degraded.state_error);
  assert.deepEqual(degraded.items, []);
  assert.deepEqual(degraded.summary, { total: 0, issues: 0, affectedPages: 0, affectedSources: 0 });
  assert.equal(wiki.noteContext(page.path)?.stateError, degraded.state_error);
  await data.write(preciseState, state);
  await wiki.refreshCitationState(preciseCourse);
  assert.deepEqual(wiki.citationReview(preciseCourse, { issuesOnly: true }).items, issues);
});

void test("legacy v1 state is read without migration and still tracks whole-file changes", async t => {
  const data = await emptyVault();
  t.after(data.close);
  const page = "PRECISE/Wiki/Legacy.md";
  const md = "# Legacy citation";
  const raw = JSON.stringify({ version: 1, sources: { [precisePath]: hash(preciseText) },
    pages: { [page]: { hash: hash(md), sources: { [precisePath]: hash(preciseText) } } } });
  await data.write(precisePath, preciseText);
  await data.write(page, md);
  await data.write(preciseState, raw);
  const wiki = new CourseWiki(new NodeVaultStore(data.root));
  await wiki.refresh();
  assert.equal(await readFile(join(data.root, preciseState), "utf8"), raw);
  assert.equal(preciseResult(wiki, md)[0].status, "current");
  await data.write(precisePath, preciseText.replace("unrelated detail", "edited appendix"));
  await wiki.refresh();
  assert.deepEqual(wiki.changes(preciseCourse).source_changed, [page]);
  assert.equal(preciseResult(wiki, md)[0].status, "stale");
  await wiki.writePage(preciseCourse, "Legacy.md", md, [precisePath]);
  assert.equal(preciseResult(wiki, md)[0].status, "current");
  const state = await wiki.scanner.readState(preciseCourse);
  assert.equal(state.version, 1);
  assert.equal(state.pages[page].source_scopes, undefined);
});

void test("four precise ranges track independent edits, relocate physical lines and table indices, and ignore EOL changes", async t => {
  const data = await emptyVault();
  t.after(data.close);
  await data.write(precisePath, preciseText);
  const wiki = new CourseWiki(new NodeVaultStore(data.root));
  await wiki.refresh();
  const cites = [
    await preciseCitation(wiki, "heading", 2),
    await preciseCitation(wiki, "heading", 5),
    await preciseCitation(wiki, "table", 1),
    await preciseCitation(wiki, "table", 2),
  ];
  const labels = ["ProofAlpha", "ProofBeta", "ProofScore", "ProofMass"];
  for (const [i, cite] of cites.entries()) {
    await wiki.writePage(preciseCourse, labels[i] + ".md", "# " + labels[i], [cite], null);
  }
  const previous = labels.map(label => preciseResult(wiki, label)[0].location!);
  const unused = preciseText.replace("unrelated detail", "unrelated revised appendix");
  await data.write(precisePath, unused);
  await wiki.refresh();
  assert.deepEqual(wiki.changes(preciseCourse).modified, [precisePath]);
  assert.deepEqual(wiki.changes(preciseCourse).source_changed, []);

  const prefix = "| Summary | Count |\n|---|---|\n| New | 1 |\n\nintro line\n\n";
  const relocated = prefix + unused;
  await data.write(precisePath, relocated.replaceAll("\n", "\r\n"));
  await wiki.refresh();
  for (const [i, label] of labels.entries()) {
    const item = preciseResult(wiki, label)[0];
    assert.equal(item.status, "current");
    assert.equal(item.location?.line_start, previous[i].line_start + 6);
    assert.equal(item.location?.line_end, previous[i].line_end + 6);
    assert.equal(item.location?.table_index, i < 2 ? undefined : i);
    assert.notEqual(item.location?.evidence_id, previous[i].evidence_id);
    const reread = item.scope === "table"
      ? await wiki.reader.table({ evidence_id: item.location.evidence_id })
      : await wiki.reader.read({ evidence_id: item.location.evidence_id });
    assert.equal(reread.freshness, "current");
  }

  const withBlankSeparator = relocated.replace("# Second", "   \n# Second");
  await data.write(precisePath, withBlankSeparator);
  await wiki.refresh();
  assert.deepEqual(wiki.changes(preciseCourse).source_changed, []);
  for (const [changed, expected] of [
    [withBlankSeparator.replace("alpha  $A^2$", "alpha $A^3$"), [0]],
    [withBlankSeparator.replace("beta XYZ", "beta xyz"), [1]],
    [withBlankSeparator.replace("| A | 17 |", "| A | 18 |"), [1, 2]],
    [withBlankSeparator.replace("| B | 23 |", "| B | 24 |"), [1, 3]],
  ] as const) {
    await data.write(precisePath, changed);
    await wiki.refresh();
    assert.deepEqual(labels.flatMap((label, i) => {
      const citation = preciseResult(wiki, label)[0];
      if (citation.status === "current") return [];
      assert.equal(citation.reason, "content_changed");
      assert.ok(citation.latest?.evidence_id);
      return [i];
    }), expected);
  }
});

void test("heading ancestry and table headers resolve exactly, with deterministic ambiguous, missing, and deleted states", async t => {
  const data = await emptyVault();
  t.after(data.close);
  const text = "| Key | Value |\n|---|---|\n| Z | 3 |\n\n# Parent A\n## Shared\nfirst proof\n\n# Parent B\n## Shared\nsecond proof\n";
  await data.write(precisePath, text);
  const wiki = new CourseWiki(new NodeVaultStore(data.root));
  await wiki.refresh();
  const heading = await preciseCitation(wiki, "heading", 7);
  const table = await preciseCitation(wiki, "table", 1);
  await wiki.writePage(preciseCourse, "Scope.md", "# Anchored proof", [heading, table], null);
  const detachedTable = text.slice(0, text.indexOf("# Parent A"));
  for (const [source, expected] of [
    [text, [undefined, undefined]],
    [text.replace("first proof", "first proof\n\n## Shared\nother proof"), ["anchor_ambiguous", undefined]],
    [text.replace("## Shared", "## Shared extended"), ["anchor_missing", undefined]],
    [text.replace("## Shared\nfirst proof\n\n", ""), ["anchor_missing", undefined]],
    [detachedTable.replace("| Z | 3 |", "| Z | 3 | extra |") + text, [undefined, "anchor_ambiguous"]],
    [detachedTable + text, [undefined, "anchor_ambiguous"]],
    [text.replace("Key | Value", "Key | Value extended"), [undefined, "anchor_missing"]],
    [text.slice(detachedTable.length), [undefined, "anchor_missing"]],
  ] as const) {
    await data.write(precisePath, source);
    await wiki.refresh();
    const tracked = preciseResult(wiki, "Anchored proof");
    assert.deepEqual(tracked.map(item => item.reason), expected);
    for (const citation of tracked.filter(item => item.reason)) {
      assert.equal(citation.status, "stale");
      assert.equal(citation.latest, undefined);
    }
  }
  await unlink(join(data.root, precisePath));
  await wiki.refresh();
  assert.deepEqual(preciseResult(wiki, "Anchored proof").map(item => [item.status, item.reason]),
    [["missing", "source_missing"], ["missing", "source_missing"]]);
});

void test("scoped writes reject duplicates, cross-heading reads, ambiguous tables and HTML tables", async t => {
  const data = await emptyVault();
  t.after(data.close);
  const wiki = new CourseWiki(new NodeVaultStore(data.root));
  const reject = async (text: string, kind: "heading" | "table", target: number, error: RegExp) => {
    await data.write(precisePath, text);
    await wiki.refresh();
    const citation = await preciseCitation(wiki, kind, target);
    await assert.rejects(wiki.writePage(preciseCourse, "Rejected.md", "# Rejected", [citation], null), error);
  };
  const table = "| A | B |\n|---|---|\n| 1 | 2 |\n\n";
  await reject("# Dup\none\n# Dup\ntwo", "heading", 2, /duplicate heading/);
  await reject(table + table, "table", 1, /same heading and headers/);
  await reject(table.replace("| 1 | 2 |", "| 1 | 2 | 3 |"), "table", 1, /ambiguous/);
  await reject("<table>\n<tr><td>1</td></tr>\n</table>", "table", 1, /html_table/);
  await data.write(precisePath, preciseText);
  await wiki.refresh();
  const evidence = await wiki.reader.read({ path: precisePath, line_start: 2, line_end: 5 });
  assert.ok("evidence_id" in evidence && evidence.evidence_id);
  await assert.rejects(wiki.writePage(preciseCourse, "Rejected.md", "# Rejected",
    [{ evidence_id: evidence.evidence_id, scope: "heading" }], null), /cross multiple heading sections/);
});

void test("invalid source_scopes fail closed for base and section state and prohibit writes", async t => {
  const data = await emptyVault();
  t.after(data.close);
  const wiki = new CourseWiki(new NodeVaultStore(data.root));
  await data.write(precisePath, preciseText);
  await wiki.refresh();
  const page = await wiki.writePage(preciseCourse, "Page.md", "# Page", [await preciseCitation(wiki, "heading", 2)], null);
  const initial = await wiki.scanner.readState(preciseCourse);
  const scope = initial.pages[page.path].source_scopes![precisePath][0];
  const invalid = [
    { [precisePath]: [] },
    { ["PRECISE/Unknown.md"]: [scope] },
    { ["OTHER/Lecture.md"]: [scope] },
    { [precisePath]: [scope, { ...scope, range_hash: hash("another version") }] },
    { [precisePath]: Array.from({ length: 501 }, (_, i) => ({ ...scope, anchor_hash: hash(String(i)) })) },
    { [precisePath]: [{ ...scope, anchor_hash: "badhash" }] },
    { [precisePath]: [{ ...scope, range_hash: hash("uppercase").toUpperCase() }] },
    { [precisePath]: [{ ...scope, kind: "paragraph" }] },
    { [precisePath]: [{ ...scope, line_start: 1 }] },
  ];
  for (const source_scopes of invalid) {
    for (const section of [false, true]) {
      const raw = JSON.stringify({ ...initial, pages: { [page.path]: section
        ? { ...initial.pages[page.path], base_sources: { [precisePath]: hash(preciseText) },
          sections: { fixture: { hash: hash("# Page"), sources: { [precisePath]: hash(preciseText) }, source_scopes } } }
        : { ...initial.pages[page.path], source_scopes } } });
      await data.write(preciseState, raw);
      await wiki.refresh(true);
      assert.ok(wiki.changes(preciseCourse).state_error);
      assert.ok((await wiki.verify(preciseCourse)).state_error);
      await assert.rejects(wiki.writePage(preciseCourse, "Page.md", "# Rejected", [], page.content_hash), /Invalid Wiki state/);
      assert.equal(await readFile(join(data.root, preciseState), "utf8"), raw);
      assert.equal(await readFile(join(data.root, page.path), "utf8"), "# Page");
    }
  }
});

void test("scoped sections aggregate mixed Graph edges and Coverage with the same report and no extra reads", async t => {
  const data = await emptyVault();
  t.after(data.close);
  let reads = 0;
  class CountingStore extends NodeVaultStore {
    override readFile(path: string) {
      reads++;
      return super.readFile(path);
    }
  }
  const wiki = new CourseWiki(new CountingStore(data.root));
  await data.write(precisePath, preciseText);
  await wiki.refresh();
  const first = await preciseCitation(wiki, "heading", 2);
  const second = await preciseCitation(wiki, "table", 1);
  const page = await wiki.writePage(preciseCourse, "Twin.md", "# Twin concept", [first], null, { section_id: "first" });
  await wiki.writePage(preciseCourse, "Twin.md", "Table", [second], page.content_hash, { section_id: "second" });
  await wiki.writePage(preciseCourse, "Table.md", "# Table only", [second], null);
  await wiki.writePage(preciseCourse, "00 - PRECISE Wiki Index.md", "[[Twin]]\n[[Table]]");
  const note = wiki.findCourse(preciseCourse).notes.find(item => item.path === precisePath)!;
  assert.strictEqual(scopeIndex(note.parsed), scopeIndex(note.parsed));
  await data.write(precisePath, preciseText.replace("| A | 17 |", "| A | 18 |"));
  await wiki.refreshPaths([{ path: precisePath }]);
  assert.deepEqual(preciseResult(wiki, "Twin concept").map(item => [item.section_id, item.scope, item.status]), [
    ["first", "heading", "current"], ["second", "table", "stale"],
  ]);
  assert.deepEqual(preciseResult(wiki, "Table only").map(item => item.status), ["stale"]);
  const verified = await wiki.verify(preciseCourse);
  const before = reads;
  const { report, graph } = await wiki.verifyWithGraph(preciseCourse);
  assert.equal(reads, before);
  assert.deepEqual(report, verified);
  assert.deepEqual(report.verified_sources, [precisePath]);
  assert.deepEqual(report.stale_sources, []);
  assert.deepEqual(graph.edges.filter(edge => edge.kind === "cites").map(edge => [edge.from, edge.statuses]).sort(), [
    ["PRECISE/Wiki/Table.md", ["stale"]], [page.path, ["stale", "current"]],
  ]);
  await wiki.writePage(preciseCourse, "00 - PRECISE Wiki Index.md", "[[Table]]");
  assert.deepEqual((await wiki.verify(preciseCourse)).stale_sources, [precisePath]);
});

void test("scoped citations survive omission and same-anchor merge, and are removed by replacement, clear, or drop", async t => {
  const data = await emptyVault();
  t.after(data.close);
  await data.write(precisePath, preciseText);
  const wiki = new CourseWiki(new NodeVaultStore(data.root));
  await wiki.refresh();
  const h = await preciseCitation(wiki, "heading", 2);
  const table = await preciseCitation(wiki, "table", 1);
  for (const section_id of [undefined, "part"]) {
    const relative = section_id ? "Section.md" : "Page.md";
    const options = section_id ? { section_id } : {};
    const page = await wiki.writePage(preciseCourse, relative, "# Body", [h], null, options);
    const stored = async () => {
      const entry = (await wiki.scanner.readState(preciseCourse)).pages[page.path];
      return section_id ? entry.sections![section_id] : entry;
    };
    const kinds = async () => (await stored()).source_scopes?.[precisePath]?.map(scope => scope.kind);
    let version = page.content_hash;
    const patch = async (cited?: (string | Citation)[], extensions = {}) => {
      version = (await wiki.writePage(preciseCourse, relative, "# Body", cited, version, { ...options, ...extensions })).content_hash;
    };
    await patch();
    assert.deepEqual(await kinds(), ["heading"]);
    await patch([h, table], { mergeCitations: true });
    assert.deepEqual(await kinds(), ["heading", "table"]);
    for (const mixed of [[precisePath, table], [table, precisePath]]) {
      await assert.rejects(patch(mixed), /Cannot mix whole-file and scoped/);
    }
    await patch([table]);
    assert.deepEqual(await kinds(), ["table"]);
    await patch([precisePath], { mergeCitations: true });
    assert.equal(await kinds(), undefined);
    await assert.rejects(patch([h], { mergeCitations: true }), /Cannot mix whole-file and scoped/);
    await patch([h], { mergeCitations: true, dropCitations: [precisePath] });
    assert.deepEqual(await kinds(), ["heading"]);
    await patch(undefined, { dropCitations: [precisePath] });
    assert.equal(await kinds(), undefined);
    assert.deepEqual((await stored()).sources, {});
    await patch([table]);
    await patch([]);
    assert.equal(await kinds(), undefined);
    assert.deepEqual((await stored()).sources, {});
  }
});

void test("scoped writes detect changed sources before and after staging and roll back on state publication conflict", async t => {
  const data = await emptyVault();
  t.after(data.close);
  await data.write(precisePath, preciseText);
  let race: "source" | "state" | undefined;
  class RacingStore extends NodeVaultStore {
    override async stage(path: string, bytes: Uint8Array) {
      const staged = await super.stage(path, bytes);
      if (path === preciseState && race === "source") await data.write(precisePath, preciseText + "edited while staging\n");
      if (path === preciseState && race === "state") {
        const state = await readFile(join(data.root, preciseState), "utf8");
        await data.write(preciseState, state + "\n");
      }
      return staged;
    }
  }
  const wiki = new CourseWiki(new RacingStore(data.root));
  await wiki.refresh();
  const citation = await preciseCitation(wiki, "table", 1);
  const page = await wiki.writePage(preciseCourse, "Page.md", "# Original", [citation], null);
  const state = await readFile(join(data.root, preciseState), "utf8");
  const replace = () => wiki.writePage(preciseCourse, "Page.md", "# Candidate", [citation], page.content_hash);
  await data.write(precisePath, preciseText + "edited before staging\n");
  await assert.rejects(replace(), /Citation changed/);
  await data.write(precisePath, preciseText);
  race = "source";
  await assert.rejects(replace(), /Citation changed/);
  assert.equal(await readFile(join(data.root, page.path), "utf8"), "# Original");
  assert.equal(await readFile(join(data.root, preciseState), "utf8"), state);
  await data.write(precisePath, preciseText);
  race = "state";
  await assert.rejects(replace(), /conflict|changed/i);
  assert.equal(await readFile(join(data.root, page.path), "utf8"), "# Original");
  assert.equal(await readFile(join(data.root, preciseState), "utf8"), state + "\n");
});

void test("BYOK recompiles from the entire file while an independent citation stays current", async t => {
  const data = await emptyVault();
  t.after(data.close);
  await data.write(precisePath, preciseText);
  const wiki = new CourseWiki(new NodeVaultStore(data.root));
  await wiki.refresh();
  await wiki.writePage(preciseCourse, "Proof.md", "# Narrow supporting proof", [await preciseCitation(wiki, "heading", 2)], null);
  const compiler = new LlmCompiler(wiki, compilerSettings, async () => modelResponse("Fixture summary"));
  assert.deepEqual((await compiler.compile(preciseCourse)).compiled, [precisePath]);
  await data.write(precisePath, preciseText.replace("unrelated detail", "appendix changed"));
  await wiki.refresh();
  assert.equal(preciseResult(wiki, "Narrow supporting proof")[0].status, "current");
  assert.deepEqual((await compiler.compile(preciseCourse)).compiled, [precisePath]);
  const state = await wiki.scanner.readState(preciseCourse);
  assert.equal(state.pages["PRECISE/Wiki/Compiled/Lecture.md"].compiled_source_hash,
    hash(preciseText.replace("unrelated detail", "appendix changed")));
});
