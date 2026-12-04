# Course Wiki

English | [简体中文](README.zh-CN.md)

Course Wiki indexes course notes in Obsidian. Use the sidebar to search lectures, labs, revision notes, and wiki pages, then jump to the matching lines in the original Markdown. The same local index is available to assistants through the Model Context Protocol (MCP). Clients can read source evidence with line numbers and retrieve complete Markdown tables.

By default, each top-level folder containing Markdown is a course. In **Settings → Course Wiki → Course folders**, enter one Vault-relative path per line, such as `Courses/CS101` or `2026/CS101`, then click **Apply course folders**. The preview shows each course name, path, note count and Wiki output folder. When you set course folders, only those roots are indexed. Each course writes to its own `<courseRoot>/Wiki/` folder. Clear the list to restore automatic discovery. The index uses paths, headings, and frontmatter to classify notes, and flags evidence when its source changes. Open **Course Wiki: Open sidebar** from the command palette to search notes in English or Chinese, filter results to tables, and review course health. On desktop, the sidebar also offers MCP configuration.

Version 0.3.0 updates the index incrementally when notes change, move or are deleted. BYOK compilation replaces only the content between `<!-- course-wiki:start -->` and `<!-- course-wiki:end -->`. Keep personal notes and comments outside those markers. If a source is deleted, the compiler removes its generated claims and keeps personal notes. Older generated pages with manual edits are preserved and flagged for review in `Coverage.md`.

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
- Bring-your-own-key (BYOK) compilation is disabled by default. Enter an OpenAI-compatible API base URL, API key, and model in Course Wiki settings, then explicitly run **Compile changes** or **Course Wiki: Compile wiki for current course**. Only this action sends the Markdown and vault-relative paths of the source notes being compiled, plus their note roles and the compilation prompt, to the provider you configured. The key is stored in the plugin's local settings. The plugin uses [Obsidian's native `requestUrl` API](https://docs.obsidian.md/Reference/TypeScript%20API/requestUrl) for these provider requests on every platform. It bypasses browser CORS restrictions. Use the final HTTPS API base URL because Obsidian handles redirects. HTTP is accepted for loopback providers only.
- An MCP client can receive note content through the local connection. Its own model provider and privacy settings govern how it uses that content. If you enable **Allow MCP writes**, the write tool can update Markdown and dependency state within an indexed course's `Wiki/` folder.

## Install

Requires Obsidian 1.8.0 or newer on a supported platform.

### Community plugins (recommended)

1. Open **Settings → Community plugins** in Obsidian (turn off Restricted mode if needed).
2. Click **Browse**, search for **Course Wiki**, and select **Install**.
3. Enable **Course Wiki**.

You can also open the listing directly via [obsidian://show-plugin?id=course-wiki](obsidian://show-plugin?id=course-wiki).

### Manual installation

Download `main.js`, `manifest.json`, and `styles.css` from [GitHub Releases](https://github.com/Yizhi-Q/obsidian-course-wiki/releases). Place them in the `plugins/course-wiki/` folder inside your vault's Obsidian configuration folder (`.obsidian` by default). Reload Obsidian and enable **Course Wiki** under **Settings → Community plugins**.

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

The MCP server exposes eight tools for listing courses, searching, reading evidence and tables, finding related notes, scanning changes, writing wiki pages, and running health checks. The included [course-wiki skill](skill/course-wiki/SKILL.md) provides an evidence-first workflow for compatible clients.

## Development

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run acceptance:vault -- --deployment-check
```

CI runs on Ubuntu and Windows with Node.js 20 and 24. The tests exercise CRLF evidence, Windows path handling, and the built plugin in a simulated mobile environment without Node APIs. Acceptance creates a temporary sample vault, exercises the bundled stdio server, verifies complete source-table retrieval, and checks for unintended file changes. To check indexing and MCP against your own vault in read-only mode, run `npm run acceptance:vault -- --vault "/path/to/Vault"` after building.

## License and credits

Course Wiki is licensed under [Apache License 2.0](LICENSE). It is an independent TypeScript implementation inspired by the Apache-2.0 project [jonex-wiki](https://github.com/yuezhiai/jonex-wiki). See [NOTICE](NOTICE) for attribution.
