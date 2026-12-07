# Evidence Wiki MCP

English | [简体中文](README.zh-CN.md)

**Evidence Wiki MCP** *(formerly Course Wiki, plugin ID `course-wiki`)* indexes Markdown notes in Obsidian, verifies line-level evidence and complete tables, and exposes the same local index through the Model Context Protocol (MCP). Use the tabbed sidebar (**Search**, **This note**, **Courses**) to jump straight to exact lines in original Markdown or connect desktop assistants such as T3 Code, Claude Code, Codex, Antigravity, and Claude Desktop.

By default, each top-level folder containing Markdown is a course or workspace root. In **Settings → Evidence Wiki MCP → Course folders**, click **Browse folders**. Type to filter the folders at each level, open a folder, and choose **Use this folder**. Repeat to add another folder, or paste one vault-relative path per line. Review the preview and click **Apply course folders**. The preview shows each name, path, note count and Wiki output folder. When you set folders, only those roots are indexed. Each root writes to its own `<root>/Wiki/` folder. Clear the list to restore automatic discovery. The index uses paths, filenames, and frontmatter to classify notes, uses headings for section location, and flags evidence when its source changes. Open **Evidence Wiki MCP: Open sidebar** from the command palette to search notes in English or Chinese, filter results to tables, inspect active-note evidence, and review coverage progress bars. On desktop, the collapsible MCP header also offers connection testing, recent tool activity, and client configuration.

The **Search** tab follows the active note's folder by default. Choose any folder or **All courses**, then narrow by Wiki, Lecture, Quiz, Lab, Revision, Table, or frontmatter tag. Use **Evidence Wiki MCP: Focus course search** from the command palette or assign it a hotkey. Results show headings and highlight matching terms. Use the arrow keys and Enter to jump. Evidence Wiki MCP checks the source version before opening a result and refreshes moved matches. Wiki hits link directly to registered evidence, including the latest original for stale citations. In the **Courses** tab, cards show verified coverage progress bars, semantic status badges, **Open Index** and **Open Coverage** shortcuts, and clickable health reports that hide empty sections.

### Read a note in the This note tab

Open a lecture and look under **This note**. The coverage label uses the same rules as the course health report. **Cited by** opens Wiki pages with a registered citation to the note. **Tables** selects the full table in the source editor, including its header. If the file changed since the list was drawn, choose the table again after the list refreshes.

On a Wiki page, expand **Registered sources**. A current or stale source opens the latest indexed note at the linked heading or block when available. Missing sources appear with their paths. The card follows the open note even when search is pinned to a different course. It appears only for indexed notes.

`auto` and `keyword` match terms across lines in the same paragraph, headings, tables, and bilingual `aliases`. They recognise explicit abbreviations, phrase initials, and math equivalents such as `λ` / `\lambda` and `∇` / `\nabla`. `mode: "exact"` finds case-sensitive literal text at its original 1-based line numbers. The index updates when notes change, move, or are deleted.

When paging through a long line or table, send the previous page’s `content_hash` or `evidence_id` with any nonzero `char_offset` or `row_start`. If the source has changed, start again from the current version.

MCP clients can distinguish `source_changed` from `page_edited`. Pass the target page's current `content_hash` as `expected_page_hash` when writing an existing page, or pass `null` for a new page. A conflicting edit stops the write until the client re-reads and merges the page.

## Platform support

| Platform | Search, tables, source navigation and health checks | Optional BYOK compilation | Local MCP |
| --- | --- | --- | --- |
| macOS, Windows, Linux | Yes | Yes | Loopback HTTP and Node.js stdio |
| iPadOS, iOS, Android | Yes | Yes | Desktop only |

## Privacy and network access

- Course Wiki has zero telemetry and zero cloud sync. Indexing, search, evidence reads, and health checks run locally.
- Course Wiki never reads or writes the system clipboard. Clicking **HTTP config** or **Stdio config** displays the snippet in a selected read-only box in the sidebar so you can copy it manually with `Ctrl+C` or `Cmd+C`.
- The desktop Streamable HTTP MCP server binds only to the loopback address `127.0.0.1`. It is enabled by default and can be disabled in Course Wiki settings. Configure a bearer token to restrict access by local clients. MCP access is read-only by default.
- Expand the desktop MCP status row to see **Recent tool calls**. It keeps the last 20 completed calls to known tools on the built-in server in memory, including calls forwarded by the stdio bridge. Each entry contains only the completion time, tool name, success or failure, and elapsed milliseconds. The history clears when the plugin unloads. Standalone CLI calls stay outside this log.
- Bring-your-own-key (BYOK) compilation is disabled by default. Enter an OpenAI-compatible API base URL, API key, and model in Course Wiki settings, then explicitly run **Compile changes** or **Course Wiki: Compile wiki for current course**. Only this action sends the Markdown and vault-relative paths of the source notes being compiled, plus their note roles and the compilation prompt, to the provider you configured. The key is stored in the plugin's local settings. The plugin uses [Obsidian's native `requestUrl` API](https://docs.obsidian.md/Reference/TypeScript%20API/requestUrl) for these provider requests on every platform. It bypasses browser CORS restrictions. Use the final HTTPS API base URL because Obsidian handles redirects. HTTP is accepted for loopback providers only.
- An MCP client can receive note content through the local connection. Its own model provider and privacy settings govern how it uses that content. If you enable **Allow MCP writes**, the write tool can update Markdown and dependency state within an indexed course's `Wiki/` folder.

## Install

Requires Obsidian 1.8.0 or newer on a supported platform.

### Community plugins (recommended)

1. Open **Settings → Community plugins** in Obsidian (turn off Restricted mode if needed).
2. Click **Browse**, search for **Evidence Wiki MCP**, and select **Install**.
3. Enable **Evidence Wiki MCP**.

You can also open the listing directly via [obsidian://show-plugin?id=course-wiki](obsidian://show-plugin?id=course-wiki). Existing `Course Wiki` installations update seamlessly with all settings and MCP configs preserved.

### Manual installation

Download `main.js`, `manifest.json`, and `styles.css` from [GitHub Releases](https://github.com/Yizhi-Q/obsidian-course-wiki/releases). Place them in the `plugins/course-wiki/` folder inside your vault's Obsidian configuration folder (`.obsidian` by default). Reload Obsidian and enable **Evidence Wiki MCP** under **Settings → Community plugins**.

### Build from source

Use Node.js 20 or newer and npm. In the repository, run:

```sh
npm ci
npm run build
npm run deploy:vault -- --vault "/path/to/Vault"
```

The build places all release files in `dist/`. The deployment script also accepts `OBSIDIAN_VAULT` and uses the default `.obsidian` configuration folder. For a custom configuration folder, copy the three plugin files there manually. Reload Obsidian after updating an existing installation.

## Connect an MCP client

Run the MCP connection from a desktop machine.

### Streamable HTTP

With Obsidian and Course Wiki running, use the built-in endpoint at `http://127.0.0.1:37215/mcp` from a client on the same machine. HTTP requires no Node.js install or separate bridge. The sidebar shows the active endpoint and offers **HTTP config**. If you set a bearer token, configure the client's `Authorization: Bearer <token>` header or its equivalent token setting.

| Client | Configuration |
| --- | --- |
| T3 Code | Add a server called `course-wiki` to the local environment's MCP servers with the URL above, then start a new agent session. See the [T3 Code MCP guide](https://t3code.atomgit.com/en/user/tools.html). |
| Claude Code | Run `claude mcp add --transport http course-wiki http://127.0.0.1:37215/mcp`, then check `/mcp`. See the [Claude Code MCP guide](https://code.claude.com/docs/en/mcp). |
| Codex | Run `codex mcp add course-wiki --url http://127.0.0.1:37215/mcp`. For a token, use `--bearer-token-env-var COURSE_WIKI_TOKEN` and set that environment variable. |
| Google Antigravity | Select **Antigravity JSON** and **HTTP config** in the Course Wiki sidebar. Merge the `course-wiki` entry into `mcpServers` in Antigravity's `mcp_config.json`. Replace `YOUR_COURSE_WIKI_TOKEN` if the snippet includes it. [Antigravity MCP guide](https://antigravity.google/docs/ide/mcp) |
| Claude Desktop | Use the local stdio configuration below to reach this loopback server. |

### Local stdio bridge and headless mode

For a stdio bridge or the headless CLI, run `npm ci && npm run build` from the source checkout to produce `dist/course-wiki-mcp.mjs`. Keep it at a stable path and run it with Node.js 20 or newer. Set **Stdio entry** in Course Wiki settings to that absolute path before using **Stdio config**.

For **Google Antigravity**, select **Antigravity JSON** and **Stdio config** for the `command` and `args` entry. Merge it into `mcpServers` in `mcp_config.json`. In Antigravity IDE, open **MCP Servers → Manage MCP Servers → View raw config**. [Antigravity MCP guide](https://antigravity.google/docs/ide/mcp)

On desktop, **Test MCP** checks the running HTTP endpoint with read-only requests and shows the negotiated protocol, Vault match, write permission, and indexed course count. The stdio bridge forwards the negotiated protocol version to Obsidian. If **Stdio entry** is empty or still an example, **Stdio config** shows the template and how to set the path.

The entry checks for a running Obsidian MCP endpoint serving the same vault when it starts. If found, it bridges requests to Obsidian. Otherwise it indexes the vault directly in headless mode. Pass `--config-dir <vault-relative directory>` if your vault uses a custom configuration folder. The CLI defaults to `.obsidian`, and **Stdio config** uses the folder configured in Obsidian. Pass `--standalone` to always run headless. Headless mode reads **Course folders** from the plugin's `data.json`. You can pass `--course <Vault-relative folder>` repeatedly to override the saved roots and run headless. Headless mode is read-only unless explicitly started with `--allow-write`. If the Obsidian endpoint requires a token, supply it through the stdio client's `COURSE_WIKI_TOKEN` environment variable.

For **T3 Code**, use the following `command` and `args` in the local environment's MCP configuration. For **Claude Desktop**, merge the entry into `claude_desktop_config.json` via **Settings → Developer → Edit Config**, then fully restart Claude Desktop. Use an absolute path to the Node.js executable if the desktop app's `PATH` cannot find `node`.

```json
{
  "mcpServers": {
    "course-wiki": {
      "command": "node",
      "args": ["/path/to/course-wiki-mcp.mjs", "--vault", "/path/to/Vault"]
    }
  }
}
```

On Windows, set **Stdio entry** to a path such as `C:\Tools\course-wiki-mcp.mjs`. Use `node` if it is on the MCP client's `PATH`, or enter the full path to `node.exe` under **Node executable**. **Stdio config** escapes Windows paths and passes paths with spaces as individual arguments.

For **Claude Code** or **Codex**, choose the corresponding command:

```sh
claude mcp add --transport stdio course-wiki -- node /path/to/course-wiki-mcp.mjs --vault "/path/to/Vault"
codex mcp add course-wiki -- node /path/to/course-wiki-mcp.mjs --vault "/path/to/Vault"
```

The MCP server exposes eight tools for listing courses, searching, reading evidence and tables, finding related notes, scanning changes, writing wiki pages, and running health checks. Two companion skills are included for compatible clients:

- [course-wiki](skill/course-wiki/SKILL.md): evidence-first course queries, complete table reads, and authorized Wiki compilation through Course Wiki MCP.
- [course-wiki-organizer](skill/course-wiki-organizer/SKILL.md): read-only by default Vault audit and user-confirmed source-note organization (course roots, exclusions, Properties, headings, simple tables, and plan-only move/rename checklists). Uses the client's local file access on the user-approved Vault scope without requiring MCP, **Allow MCP writes**, or BYOK; with Course Wiki MCP alone, it can still audit indexed courses and recommend settings.

## Evidence and table pagination

- Wiki search hits include `cited_sources` with each path, cited hash, and `current`, `stale`, or `missing` status. Read `location.evidence_id` for current citations or `latest.evidence_id` for the current original behind a stale citation. Links to original headings provide a more precise location.
- Call `wiki_read_table` with an `evidence_id` or a `path` and 1-based `table_index`. The default page holds up to 40 rows, so small tables usually return all rows and the source Markdown in one call. Pass `next_row` as the next 0-based `row_start` together with `content_hash`. Continue until there is no `next_row`. Set `limit` to cap rows per call, up to 200. Larger responses carry JSON in `content[0].text`. Small responses also provide `structuredContent`.
- A table marked `structure: "ambiguous"` or `"html_table"` is available as original Markdown with physical line numbers. Use `wiki_read_evidence` for an `oversized_header` or `oversized_row`, whose values are physical line numbers. Inspect the complete table before making a claim about it.
- For a long evidence line, read the same line with `content_hash` and pass `next_char_offset` as `char_offset`. Offsets use UTF-16 units and `max_chars` sets the slice budget. Restart pagination if the source version changes.

## Coverage and multi-lecture concepts

`wiki_verify` and the BYOK-generated `Coverage.md` separate sources into five groups. Navigation starts at the Wiki Index. Links in the Coverage report itself do not count toward reachability or coverage.

| Field | Meaning |
| --- | --- |
| `verified_sources` | A reachable page cites the current source hash |
| `stale_sources` | Reachable pages cite only older versions of the source |
| `unreachable_sources` | Only orphan concept pages register a citation to the source |
| `linked_only_sources` | A reachable page links to the source without a registered citation, such as a same-week quiz |
| `uncovered_sources` | No registered citation or link from a reachable page |

BYOK tracks lecture pages in `Wiki/Compiled/` separately from citations registered by an external MCP client. It updates managed blocks and preserves handwritten content outside them. Existing managed blocks still work. BYOK flags edits inside managed blocks for review.

To update one lecture's section on a shared concept page, call `wiki_write_page` with a stable `section_id`, optional `section_title`, that section's `cited_sources`, and the current `expected_page_hash` (or `null` for a new file). Each section records its own source versions. To opt a concept page into BYOK updates, put the source paths in its frontmatter, for example `course_wiki_sources: ["Courses/CS101/Lecture 1.md", "Courses/CS101/Lecture 2.md"]`. BYOK writes one `source-<SHA-256 of Vault-relative source path>` section per source. An external client can use the same ID to share that section or choose a separate ID.

## Development

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run acceptance:vault -- --deployment-check
```

CI runs on Ubuntu and Windows with Node.js 20 and 24. The tests exercise CRLF evidence, Windows path handling, and the built plugin in a simulated mobile environment without Node APIs. Acceptance creates a temporary sample vault, exercises the bundled stdio server, verifies complete source-table retrieval, and checks for unintended file changes. To check indexing and MCP against your own vault in read-only mode, run `npm run acceptance:vault -- --vault "/path/to/Vault"` after building.

See [CONTRIBUTING.md](CONTRIBUTING.md) for architecture rules, Obsidian review standards, and pull request guidelines.

## License and credits

Course Wiki is licensed under [Apache License 2.0](LICENSE). It is an independent TypeScript implementation inspired by the Apache-2.0 project [jonex-wiki](https://github.com/yuezhiai/jonex-wiki). See [NOTICE](NOTICE) for attribution.
