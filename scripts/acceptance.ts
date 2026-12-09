import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir, readlink, realpath } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { defaultConfigDir, readLocalSettings } from "../cli/settings.mts";
import { NodeVaultStore } from "../cli/vault-store.mts";
import { CourseWiki } from "../src/core/course-wiki.ts";
import { splitLines } from "../src/core/markdown-parser.ts";
import { isSource } from "../src/core/vault-scanner.ts";
import { fixture, lab, lecture } from "../test/fixture.ts";

const { values } = parseArgs({ options: { vault: { type: "string" }, "deployment-check": { type: "boolean" } } });
const plugin = `${defaultConfigDir}/plugins/course-wiki`;
const project = fileURLToPath(new URL("..", import.meta.url));
const assets = ["main.js", "manifest.json", "styles.css"];
const deploymentDirectories = [`${defaultConfigDir}/plugins`, plugin];

async function vaultSnapshot(root: string, deploying = false) {
  const rows: string[] = [];
  async function visit(relative: string) {
    if (deploying && assets.some(asset => relative === `${plugin}/${asset}`)) return;
    const path = join(root, relative);
    const info = await lstat(path);
    if (info.isDirectory()) {
      if (!(deploying && deploymentDirectories.includes(relative))) {
        rows.push(JSON.stringify([relative, "directory", info.mode, deploying ? 0 : info.mtimeMs]));
      }
      for (const child of await readdir(path)) await visit(relative ? `${relative}/${child}` : child);
    } else if (info.isSymbolicLink()) {
      rows.push(JSON.stringify([relative, "symlink", await readlink(path), info.mtimeMs]));
    } else if (info.isFile()) {
      const digest = createHash("sha256");
      for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) digest.update(chunk);
      rows.push(JSON.stringify([relative, "file", info.mode, info.size, info.mtimeMs, digest.digest("hex")]));
    }
  }
  await visit("");
  return rows.sort();
}

async function accept(root: string, usingFixture: boolean) {
  const store = new NodeVaultStore(root);
  const { exclusions, courseFolders } = await readLocalSettings(store, defaultConfigDir);
  const wiki = new CourseWiki(store, exclusions, undefined, defaultConfigDir, courseFolders);
  await wiki.refresh();
  const courses = wiki.list().map(({ course, notes }) => ({ course, notes }));
  await wiki.refresh();
  assert.deepEqual(wiki.list().map(({ course, notes }) => ({ course, notes })), courses);
  const client = new Client({ name: "course-wiki-acceptance", version: "1.0.0" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [join(project, "dist", "course-wiki-mcp.mjs"), "--vault", root, "--standalone"],
    }));
    assert.equal((await client.listTools()).tools.length, 8);
    const listed = await client.callTool({ name: "wiki_list_courses" });
    const items = (listed.structuredContent as { items: typeof courses }).items;
    assert.deepEqual(items.map(({ course, notes }) => ({ course, notes })), courses);
    if (usingFixture) {
      assert.deepEqual(courses, [{ course: ".", notes: 1 }, { course: "DEMO101", notes: 7 }, { course: "DEMO202", notes: 1 }]);
      for (const { query, path, role } of [
        { query: "ViT", path: lecture, role: "table" },
        { query: "卷积", path: lab, role: "lab" },
      ]) {
        const result = await client.callTool({ name: "wiki_search", arguments: { query, role, mode: "exact", limit: 3 } });
        const hits = (result.structuredContent as { items: { path: string; evidence_id: string }[] }).items;
        const hit = hits.find(candidate => candidate.path === path);
        assert.ok(hit, `Expected a top-three search result for ${query}`);
        const evidence = await client.callTool({ name: "wiki_read_evidence", arguments: { evidence_id: hit.evidence_id } });
        const sourceEvidence = evidence.structuredContent as { freshness: string; text: string };
        assert.equal(sourceEvidence.freshness, "current");
        assert.ok(sourceEvidence.text.includes(query));
        if (role === "table") {
          const complete = await client.callTool({ name: "wiki_read_table", arguments: { evidence_id: hit.evidence_id } });
          const table = complete.structuredContent as { rows: string[][]; markdown: string; line_start: number; line_end: number };
          const source = splitLines(await readFile(join(root, path), "utf8"));
          assert.equal(table.rows.length, 3);
          assert.equal(table.markdown, source.slice(table.line_start - 1, table.line_end).join("\n"));
          const page = await client.callTool({ name: "wiki_read_table", arguments: { evidence_id: hit.evidence_id, row_start: 1, limit: 1 } });
          const cursor = page.structuredContent as { rows: string[][]; next_row: number; total_rows: number };
          assert.deepEqual(cursor.rows, table.rows.slice(1, 2));
          assert.deepEqual([cursor.next_row, cursor.total_rows], [2, 3]);
        }
      }
    }
    let sampled = 0;
    for (const { course } of courses) {
      const report = await client.callTool({ name: "wiki_verify", arguments: { course } });
      const health = report.structuredContent as Awaited<ReturnType<CourseWiki["verify"]>>;
      assert.equal(health.course, course);
      const groups = [health.verified_sources, health.stale_sources, health.linked_only_sources, health.unreachable_sources, health.uncovered_sources];
      const notes = wiki.findCourse(course).notes;
      assert.deepEqual(groups.flat().sort(), notes.filter(isSource).map(note => note.path).sort());
      const sample = notes.find(note => isSource(note) && note.parsed.lines.some(line => line.trim().length > 12));
      const line = sample?.parsed.lines.find(value => value.trim().length > 12)?.trim().slice(0, 120);
      if (!sample || !line) continue;
      const result = await client.callTool({ name: "wiki_search", arguments: { query: line, mode: "exact", course, role: sample.role, limit: 3 } });
      const [hit] = (result.structuredContent as { items: { evidence_id: string; line_start: number }[] }).items;
      assert.ok(hit, "Representative course search returned no evidence");
      const proof = await client.callTool({ name: "wiki_read_evidence", arguments: { evidence_id: hit.evidence_id, line_start: hit.line_start } });
      const evidence = proof.structuredContent as { freshness: string; text: string };
      assert.ok(evidence.freshness === "current" && evidence.text.includes(line), "Representative course evidence did not match");
      sampled++;
    }
    console.log(`Verified literal search and original evidence in ${sampled} courses.`);
  } finally {
    await client.close();
  }
  console.log(`Verified stdio MCP, ${courses.length} courses and ${courses.reduce((total, item) => total + item.notes, 0)} notes.`);
}

const demo = values.vault ? undefined : await fixture();
try {
  const root = await realpath(values.vault ?? demo!.root);
  if (demo) await demo.write(`${plugin}/data.json`, '{"port":37215,"exclusions":["ignore-*"]}');
  if (demo && values["deployment-check"]) {
    await demo.write(`${defaultConfigDir}/community-plugins.json`, '["course-wiki"]');
  }

  const before = await vaultSnapshot(root);
  try {
    await accept(root, Boolean(demo));
  } finally {
    assert.deepEqual(await vaultSnapshot(root), before, "Read-only acceptance changed the vault");
  }
  console.log(`Read-only snapshot verified for ${before.length} vault entries.`);

  if (values["deployment-check"]) {
    const beforeDeploy = await vaultSnapshot(root, true);
    execFileSync(process.execPath, ["--import", "tsx", "scripts/deploy.ts", "--vault", root], { cwd: project, stdio: "inherit" });
    assert.deepEqual(await vaultSnapshot(root, true), beforeDeploy, "Deployment modified files other than the three plugin assets");
    for (const asset of assets) {
      assert.deepEqual(await readFile(join(root, plugin, asset)), await readFile(join(project, "dist", asset)));
    }
    console.log("All three plugin assets match the build. The rest of the vault is unchanged.");
  }
} finally {
  await demo?.close();
}
