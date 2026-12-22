# Evidence Wiki MCP

**Turn your Obsidian vault into a verifiable, line-cited knowledge base for AI assistants — with zero cloud sync and zero Node.js setup.**

[![Obsidian Community Plugin](https://img.shields.io/badge/Obsidian-Community%20Plugin-7C3AED?logo=obsidian&logoColor=white)](obsidian://show-plugin?id=course-wiki)
[![Yizhi-Q/obsidian-course-wiki MCP server](https://glama.ai/mcp/servers/Yizhi-Q/obsidian-course-wiki/badges/score.svg)](https://glama.ai/mcp/servers/Yizhi-Q/obsidian-course-wiki)
[![GitHub Release](https://img.shields.io/github/v/release/Yizhi-Q/obsidian-course-wiki?color=blue)](https://github.com/Yizhi-Q/obsidian-course-wiki/releases)
[![CI](https://github.com/Yizhi-Q/obsidian-course-wiki/actions/workflows/ci.yml/badge.svg)](https://github.com/Yizhi-Q/obsidian-course-wiki/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache%202.0-green.svg)](LICENSE)
![Platforms](https://img.shields.io/badge/Platforms-macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20iOS%20%7C%20Android-informational)

English | [简体中文](README.zh-CN.md)

**Evidence Wiki MCP** *(formerly Course Wiki, plugin ID `course-wiki`)* indexes any Markdown vault in Obsidian — flat root notes, personal knowledge bases, research libraries, technical docs, or courses — verifies exact line-level citations and complete Markdown tables, flags stale wiki summaries automatically when source notes change, and exposes the same local index over **Model Context Protocol (MCP)** to **Claude Code**, **Cursor**, **Codex**, **Google Antigravity**, **T3 Code**, and **Claude Desktop**.

![Evidence Wiki MCP in Obsidian showing an AdamW search, a full-table jump, a stale citation, and live MCP activity](docs/assets/demo-workbench.gif)

---

## Why Evidence Wiki MCP?

| Problem with typical Obsidian MCP / RAG tools | How Evidence Wiki MCP solves it |
| --- | --- |
| **Hallucinated or approximate answers** with no way to verify the original quote | Returns bounded **1-based physical line ranges**, `content_hash`, and `evidence_id` for every hit — click to jump straight to the source line. |
| **Broken or truncated Markdown tables** split mid-row by naive chunkers | Parses tables cleanly (preserving `\|` inside math/code), pages rows with hash verification, and lets you **select the full original table** in one click. |
| **Silent drift** when you edit source notes after an AI summarizes them | Tracks every citation's SHA-256 hash — either **whole-file** or scoped to a specific **`heading` or `table`** — so unrelated edits keep unaffected pages **Current**, insertions auto-relocate, and real changes flag **Stale** immediately. |
| **AI overwrites your handwritten notes** when updating synthesized pages | Enforces `expected_page_hash` optimistic locking and **managed `section_id` blocks** so your handwritten commentary outside managed blocks stays untouched. |
| **Painful local server setup** requiring Python/Node runtimes | Ships a **built-in loopback Streamable HTTP MCP server** (`127.0.0.1:37215/mcp`) right inside Obsidian — install the plugin and connect in one command. |
| **Desktop-only lock-in** | Core search, table navigation, source inspection, coverage checks, and optional BYOK compilation run on **macOS, Windows, Linux, iPadOS, iOS, and Android**. |

---

## 30-Second Quickstart

### 1. Install in Obsidian (Requires Obsidian 1.8.0+)

Open **Settings → Community plugins → Browse**, search for **Evidence Wiki MCP**, click **Install**, and enable it — or jump directly via [obsidian://show-plugin?id=course-wiki](obsidian://show-plugin?id=course-wiki).

> Existing `Course Wiki` installations update seamlessly with all settings, plugin ID (`course-wiki`), and MCP configs preserved.

### 2. Connect your AI assistant (zero extra install)

Keep Obsidian running. The built-in local MCP endpoint listens on `http://127.0.0.1:37215/mcp` (read-only by default):

```sh
# Claude Code
claude mcp add --transport http course-wiki http://127.0.0.1:37215/mcp

# Codex
codex mcp add course-wiki --url http://127.0.0.1:37215/mcp
```

```json
// Cursor (~/.cursor/mcp.json or .cursor/mcp.json)
{
  "mcpServers": {
    "course-wiki": {
      "url": "http://127.0.0.1:37215/mcp"
    }
  }
}
```

| Client | Setup |
| --- | --- |
| **Claude Code** | Run the command above, then check `/mcp`. ([Docs](https://code.claude.com/docs/en/mcp)) |
| **Cursor** | Merge the JSON above into `~/.cursor/mcp.json` or `.cursor/mcp.json` (or copy **T3 / Claude JSON → HTTP config** from the sidebar). If you set a bearer token, add `"headers": { "Authorization": "Bearer ${env:COURSE_WIKI_TOKEN}" }`. ([Docs](https://cursor.com/docs/context/mcp)) |
| **Codex** | Run the command above. If you set a bearer token, add `--bearer-token-env-var COURSE_WIKI_TOKEN`. |
| **T3 Code** | Add a local MCP server named `course-wiki` pointing to `http://127.0.0.1:37215/mcp`, then start a new session. ([Docs](https://t3code.atomgit.com/en/user/tools.html)) |
| **Google Antigravity** | In the plugin sidebar's MCP bar, select **Antigravity JSON → HTTP config** and merge into `mcp_config.json`. ([Docs](https://antigravity.google/docs/ide/mcp)) |
| **Claude Desktop** | Uses the local stdio bridge below with Node.js 20+. Supports a local entry file and a zero-build `npx` setup once the npm package is published. |

> **Folder note**: Automatic discovery indexes loose Markdown files as **Vault root** (MCP ID `.`) and indexes top-level folders separately. The vault root owns direct Markdown files and the top-level `Wiki/` tree. A flat vault writes its index to `Wiki/00 - Vault Wiki Index.md`. To limit indexing, choose roots in **Settings → Indexed folders** and include `.` if you want root-level notes.

### 3. Try the included Demo Vault (optional)

Want to see **which Wiki page needs review after an edit to `Lecture 2 - Regularization.md`** — while your handwritten study note stays untouched — plus full-table jumps and bilingual/math search? Open [`examples/demo-vault/`](examples/demo-vault) in Obsidian — see [`examples/README.md`](examples/README.md) for a 1-minute walkthrough.

---

## What's Inside Obsidian

| Line-level citations and full-table jumps | Course health and live MCP activity |
| --- | --- |
| ![This note shows verified coverage, the citing wiki page, and the complete optimizer table selected at lines 23–28](docs/assets/screenshot-search-and-note.png) | ![Courses shows 33% verified coverage and the read-only MCP server with recent successful tool calls](docs/assets/screenshot-courses-and-mcp.png) |

![ML-101 Evidence Provenance Graph with Lecture 2 selected, its stale citation highlighted, and the Check wiki report open in the Courses sidebar](docs/assets/screenshot-evidence-graph.png)

*Selecting Lecture 2 traces its stale citation to the concept page and up to the Wiki Index.*

Open **Evidence Wiki MCP: Open sidebar** (or assign a hotkey to **Evidence Wiki MCP: Focus course search**):

- **Collapsible MCP Status Bar (Desktop)**: Shows live status dot (`online` / `stopped` / `error`) and permission pill (`Read-only` / `Wiki write`). Expand for **Test MCP**, ready-to-copy **HTTP / Stdio configs**, and an in-memory log of the last 20 tool calls.
- **Search Tab**: Follows the active folder or searches **All courses** with filters for role (`Wiki`, `Lecture`, `Quiz`, `Lab`, `Revision`, `Table`) and frontmatter `#tags`. Supports paragraph-level ranking, English/Chinese `aliases`, explicit abbreviations, math symbol equivalence (`λ` / `\lambda`, `∇` / `\nabla`), and case-sensitive literal `exact` search. Keyboard navigable (`↑`/`↓`/`Enter`).
- **This note Tab**: Context card for whichever indexed note you are reading:
  - On a **source note**, check **Needs review** and **Current citations** separately. **Coverage · Verified** means at least one reachable Wiki page has a current citation. Other pages or sections can still need review. Choose **Open Wiki page** to inspect a claim or **View evidence** to select its latest source lines. **Tables** selects complete tables, including headers.
  - On a **Wiki page**, **Registered sources** lists issues first, including the managed section ID, scope, and available line range. If an anchor is missing or ambiguous, **Open source** opens the note without guessing a range. If the file is missing, review the claim on the Wiki page.
- **Folders Tab**: Shows coverage progress, first-compile guidance, issue counts, **View graph** / **Open Index** / **Open Coverage** shortcuts, and optional **Compile changes** (BYOK). Run **Check wiki** to expand **Citations needing review**, grouped by Wiki page. **Show more** loads another 20 citations.
- **Evidence Provenance Graph (Main Pane)**: Use **View graph**, **Trace this note**, or **Open evidence graph for current folder** to explore the layered `Index → Concept Pages → Source Notes` graph. Select a node to see its direct **Citation details** alongside its upstream and downstream connections. Opening evidence keeps the graph tab open. Large graphs paginate neighbors and stack vertically on mobile.
- **Custom Nested Folders**: Open **Settings → Evidence Wiki MCP → Indexed folders → Browse folders** to choose specific roots, preview note counts and Wiki paths, and click **Apply indexed folders**.

In **1.6.0**, citation review lists preserve expanded batches as source edits refresh the results. On Desktop, opening a citation from **This note**, **Check wiki**, or the graph selects its Markdown lines in a new Source mode tab.

When issues exist, **Review prompt** prepares a draft request for your MCP assistant. It includes all pending citations for the selected note, graph node, or folder report, including rows beyond the first 20. Review the suggested changes before authorizing writes. Run **Check wiki** again to confirm the result.

---

## Share editor context on Desktop

Open an indexed Markdown note in edit mode. In the command palette, run **Preview and share current selection**, **Preview and share current heading**, or **Preview and share current note**. Review the exact text (up to 8,000 UTF-16 units, including unsaved edits) and optionally include up to ten citation paths. Click **Share once**. Ask your assistant to call `wiki_get_context` and explain the passage.

The first client with MCP access to call the tool within five minutes consumes the snapshot. Configure a Bearer token before sharing sensitive text. Switching notes does not change the previewed snapshot. **Revoke shared context** cancels a pending share. Sharing starts off, stays in memory and clears on server restart. This controls editor snapshots only. Normal indexed note reads remain available. Standalone mode has no editor context.

## MCP Tools & Companion Skills

The local MCP server exposes **9 focused tools**:

| Tool | Purpose |
| --- | --- |
| `wiki_get_context` | Consume a one-time editor snapshot or report why it is unavailable |
| `wiki_list_courses` | List indexed roots, note counts, and change summaries |
| `wiki_search` | Paragraph/keyword/exact search with bilingual aliases, math symbols, and `cited_sources` |
| `wiki_read_evidence` | Read bounded source lines (or long-line slices) with `content_hash` verification |
| `wiki_read_table` | Read structured Markdown tables with hash-verified row pagination |
| `wiki_related` | Resolve outgoing links, backlinks, and embeds |
| `wiki_scan_changes` | Separately report `source_changed` vs. `page_edited` |
| `wiki_write_page` | Safely write/update `Wiki/` pages or `section_id` blocks with `expected_page_hash` and whole-file or `heading`/`table` citations (opt-in) |
| `wiki_verify` | Run full coverage, reachability, broken-link, and stale-source audit |

Two companion skills are included for compatible AI clients:
- **[course-wiki](skill/course-wiki/SKILL.md)**: Evidence-first Q&A, complete table verification, and authorized Wiki compilation via MCP.
- **[course-wiki-organizer](skill/course-wiki-organizer/SKILL.md)**: Read-only-by-default Vault audit and user-confirmed source-note organization (folder roots, exclusions, Properties, headings, tables, and plan-only rename checklists).

---

## Platform Support

| Platform | Search, tables, source navigation & health checks | Optional BYOK compilation | Local MCP |
| --- | --- | --- | --- |
| **macOS, Windows, Linux** | Yes | Yes | Loopback HTTP & Node.js stdio |
| **iPadOS, iOS, Android** | Yes | Yes | Desktop only |

---

## Privacy & Security

- **Zero telemetry, zero cloud sync**: Indexing, search, evidence reads, and health checks stay 100% local.
- **No clipboard access & local-only review prompts**: Clicking **HTTP config**, **Stdio config**, or **Review prompt** displays the text in a selected read-only box so you copy manually with `Ctrl+C` / `Cmd+C`. The plugin generates review prompts locally and never sends them automatically. The only vault data included is relative paths, section IDs, scope types and review reasons. Check file names before sharing.
- **Loopback-only & read-only by default**: The desktop HTTP MCP server binds strictly to `127.0.0.1` (can be disabled or gated with a bearer token in settings). Writes to `<root>/Wiki/` require explicitly enabling **Allow MCP writes**; source notes outside `Wiki/` are never modified by MCP.
- **In-memory activity log**: **Recent tool calls** keeps only the last 20 completed tool calls (timestamp, tool name, status, duration) in memory and clears on plugin unload.
- **Opt-in BYOK compilation**: Disabled by default. Only when you configure an OpenAI-compatible API endpoint, key, and model and explicitly run **Compile changes** does the plugin send the compiled source notes' Markdown, relative paths, roles, and prompt via [Obsidian's native `requestUrl` API](https://docs.obsidian.md/Reference/TypeScript%20API/requestUrl) (bypassing CORS; HTTPS required except for loopback providers).

---

## Advanced Reference

<details>
<summary><strong>Local stdio bridge &amp; headless CLI mode (Claude Desktop / offline automation)</strong></summary>

The stdio bridge requires Node.js 20+. Once the npm package is published, run it without a local build:

```sh
npx --yes -- obsidian-course-wiki --vault "/path/to/Vault" --standalone
```

Set **Stdio entry** to `npx` in plugin settings to generate that launcher in **Stdio config**. Omit `--standalone` to let the CLI detect a running Obsidian instance.

For a custom local entry, build from source:

```sh
npm ci && npm run build
# produces dist/course-wiki-mcp.mjs
```

Set **Stdio entry** in plugin settings to the absolute path of `course-wiki-mcp.mjs`, then use **Stdio config** in the sidebar.

When started, the CLI checks whether Obsidian's loopback MCP server is already serving the same vault:
- If running → bridges requests to Obsidian (forwarding negotiated protocol version and `COURSE_WIKI_TOKEN`).
- Otherwise (or with `--standalone`) → indexes the vault directly in headless mode, reading **Indexed folders** from `data.json` (override with repeated `--course <path>`; use `--course .` for root-level notes and their Wiki).
- Pass `--config-dir <dir>` for custom Obsidian config folders (default `.obsidian`), and `--allow-write` to enable headless `Wiki/` writes.

Example `claude_desktop_config.json` / T3 Code entry using the npm package:

```json
{
  "mcpServers": {
    "course-wiki": {
      "command": "npx",
      "args": ["--yes", "--", "obsidian-course-wiki", "--vault", "/path/to/Vault"]
    }
  }
}
```

```sh
# Claude Code / Codex stdio
claude mcp add --transport stdio course-wiki -- node /path/to/course-wiki-mcp.mjs --vault "/path/to/Vault"
codex mcp add course-wiki -- node /path/to/course-wiki-mcp.mjs --vault "/path/to/Vault"
```

For a custom local entry in client JSON, set `command` to `node` and set `args` to `["/path/to/course-wiki-mcp.mjs", "--vault", "/path/to/Vault"]`. On Windows, if your client cannot launch `npx`, set **Stdio entry** to a local path such as `C:\Tools\course-wiki-mcp.mjs` and **Node executable** to the full path to `node.exe`.

</details>

<details>
<summary><strong>Evidence &amp; table pagination contract</strong></summary>

- Wiki hits include `cited_sources` with `path`, `cited_hash`, `status` (`current` / `stale` / `missing`), optional `scope` (`heading` / `table`), `section_id`, and `reason` (`content_changed` / `anchor_missing` / `anchor_ambiguous` / `source_missing`). Follow `location.evidence_id` (current) or `latest.evidence_id` (stale when uniquely located); when an anchor is missing or ambiguous, search or read the source by path instead of guessing.
- `wiki_write_page` accepts whole-file citations (`"Research/Experiments.md"` or `{ path, content_hash }`) or precise scoped citations (`{ evidence_id, scope: "heading" | "table" }`). Scoped citations track text changes inside that unique heading section (including subsections) or complete parsed Markdown table and automatically relocate when lines or other tables are inserted above. Use whole-file citations when a summary depends on full-note context, crosses multiple headings, or cites `ambiguous` / `html_table` tables.
- **Compatibility**: `.wiki_state.json` remains `version: 1` with zero migration required. Older plugin versions can still read `1.5.0` state files using whole-file hashes, though rewriting a page with an older version drops scoped citation metadata.
- `wiki_read_table` takes `evidence_id` or `path` + 1-based `table_index` (default 40 rows, max 200). Pass `next_row` as `row_start` together with `content_hash` until `next_row` is absent.
- Tables marked `structure: "ambiguous"` or `"html_table"`, plus `oversized_header` / `oversized_row` line numbers, fall back cleanly to `wiki_read_evidence` on the original Markdown.
- Long evidence lines paginate via UTF-16 `next_char_offset` → `char_offset` + `content_hash` with configurable `max_chars`. If the file changed mid-pagination, restart from the new version.

</details>

<details>
<summary><strong>Coverage classification &amp; multi-lecture managed sections</strong></summary>

`wiki_verify` and `Coverage.md` classify every source note into five mutually exclusive groups (starting reachability from the Wiki Index; links inside `Coverage.md` do not count):

| Field | Meaning |
| --- | --- |
| `verified_sources` | A reachable Wiki page cites the current source hash |
| `stale_sources` | Reachable Wiki pages cite only older versions of the source |
| `unreachable_sources` | Only orphan concept pages register a citation to the source |
| `linked_only_sources` | A reachable page links to the source without a registered citation |
| `uncovered_sources` | Neither cited nor linked from any reachable Wiki page |

To update one lecture's section on a shared concept page via MCP, call `wiki_write_page` with a stable `section_id`, optional `section_title`, that section's `cited_sources`, and `expected_page_hash` (`null` for a new file). To opt a shared concept page into BYOK updates, list source paths in its frontmatter via `course_wiki_sources: ["ML-101/Lecture 1.md", "ML-101/Lecture 2.md"]`.

</details>

<details>
<summary><strong>Manual installation &amp; build from source</strong></summary>

**Manual installation**: Download `main.js`, `manifest.json`, and `styles.css` from [GitHub Releases](https://github.com/Yizhi-Q/obsidian-course-wiki/releases), place them in `<vault>/.obsidian/plugins/course-wiki/`, reload Obsidian, and enable **Evidence Wiki MCP**.

**Build &amp; test from source** (Node.js 20+):

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run build
npm run acceptance:vault -- --deployment-check
npm run deploy:vault -- --vault "/path/to/Vault"
```

To run a read-only acceptance check against any vault:

```sh
npm run acceptance:vault -- --vault "/path/to/Vault"
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for architecture rules, Obsidian review standards, and PR guidelines.

</details>

---

## License & Credits

Licensed under the [Apache License 2.0](LICENSE). Independent TypeScript implementation inspired by the Apache-2.0 project [jonex-wiki](https://github.com/yuezhiai/jonex-wiki). See [NOTICE](NOTICE) for attribution.
