# Contributing to Evidence Wiki MCP

Thank you for your interest in contributing to **Evidence Wiki MCP** *(plugin ID `course-wiki`)*! Whether you are reporting a bug, improving documentation or companion skills, or submitting code, this guide explains how the repository is structured and what checks every change must pass.

## Ways to contribute

- **Report a bug**: Open a GitHub issue with your OS (macOS / Windows / Linux / iPadOS / iOS / Android), Obsidian version, plugin version, steps to reproduce, and expected vs. actual behavior. If the issue involves an MCP client (T3 Code, Claude Code, Codex, Antigravity, Claude Desktop), include the transport (`http` or `stdio`) and Node.js version.
- **Propose a feature**: Open an issue describing the workflow problem you want to solve before starting a large implementation so we can align on scope and keep the plugin focused.
- **Improve docs or skills**: Updates to `README.md`, `README.zh-CN.md`, or the companion skills under `skill/` are always welcome.
- **Submit a pull request**: Follow the setup, architecture rules, and checklist below.

## Repository layout

| Path | Purpose | Runtime constraints |
| --- | --- | --- |
| `src/core/` | Course discovery, Markdown/table parser, bilingual BM25 & exact search, evidence reader, Wiki manager, BYOK compiler | Pure TypeScript, zero Obsidian or Node.js imports |
| `src/mcp/` | MCP JSON-RPC protocol, prompts, config helpers, desktop loopback HTTP server | Shared across desktop plugin and CLI; desktop Node dynamic imports guarded by `Platform.isDesktop` |
| `src/obsidian/` | Obsidian plugin entrypoint, sidebar workbench, folder picker, settings tab, Vault store adapter | Runs on desktop **and** mobile (`isDesktopOnly: false`) |
| `cli/` | Standalone Node.js `stdio` bridge and headless MCP CLI (`*.mts`) | Built to `dist/course-wiki-mcp.mjs`; kept outside `src/` so Obsidian's mobile plugin scanner does not flag CLI-only Node imports |
| `skill/` | Companion client skills (`course-wiki`, `course-wiki-organizer`) | Markdown workflows aligned with MCP tool schemas |
| `test/`, `scripts/` | Automated test suites, esbuild bundler, acceptance & deployment scripts | Node.js 20+ |

## Local development

Requires **Node.js 20+** and **npm**.

```sh
git clone https://github.com/Yizhi-Q/obsidian-course-wiki.git
cd obsidian-course-wiki
npm ci
```

Run the full verification suite before pushing:

```sh
npm run typecheck
npm run lint
npm test
npm run acceptance:vault -- --deployment-check
```

To test your local build in a **disposable** Obsidian vault:

```sh
npm run deploy:vault -- --vault "/path/to/TestVault"
```

Then reload Obsidian and enable **Course Wiki** under **Settings → Community plugins**. Avoid running experimental builds directly against your only copy of important notes without a backup.

To run read-only indexing and stdio MCP verification against a real vault without modifying any files:

```sh
npm run build
npm run acceptance:vault -- --vault "/path/to/Vault"
```

## Non-negotiable engineering & Obsidian review standards

Course Wiki is published in the official Obsidian Community Plugins directory with zero review warnings. All pull requests must preserve these invariants:

1. **Zero ESLint warnings or exemptions**
   - `npm run lint` runs `eslint --max-warnings 0 .` with `eslint-plugin-obsidianmd` and `@typescript-eslint`.
   - Do **not** add `eslint-disable` comments in `src/` or relax rules in `eslint.config.mjs`.
2. **Mobile compatibility (`isDesktopOnly: false`)**
   - Never add static `node:*` imports, `import type` from `node:*`, or hand-written `require()` calls anywhere under `src/`.
   - Any desktop-only Node built-in dynamic `import("node:...")` must be guarded directly inside `if (Platform.isDesktop)`.
   - Keep CLI-only Node modules under `cli/*.mts`.
   - Keep mobile touch targets (`44px` minimum height) and narrow-screen sidebar layouts intact.
3. **Obsidian API & security hygiene**
   - Use Obsidian's Vault / FileManager APIs for vault files (`FileManager.trashFile()`, never `Vault.delete()`).
   - Never hardcode `.obsidian`; always use `app.vault.configDir` (or `--config-dir` in the CLI).
   - Use Obsidian's `requestUrl` for plugin network requests, never raw `fetch`.
   - Never use `innerHTML` or `outerHTML`; build DOM safely with `createEl`, `createDiv`, and `createSpan`.
   - Never read or write the system clipboard (`navigator.clipboard`, `execCommand("copy")`).
   - Avoid unbounded full-vault scans such as `vault.getAllLoadedFiles()`.
   - Keep `PluginSettingTab.getSettingDefinitions()` synchronized with `display()` (Obsidian 1.13+ settings search) while maintaining `minAppVersion: 1.8.0` compatibility.
4. **Data safety & cross-platform fidelity**
   - Never modify user source notes or overwrite handwritten content outside managed Wiki blocks.
   - Preserve optimistic concurrency checks (`expected_page_hash`), `Wiki/`-only write containment, POSIX Vault-relative paths, and Windows CRLF line-number accuracy.
   - Never introduce telemetry, third-party tracking, personal filesystem paths, or private fixture data.

## Pull request guidelines

- Branch from `main` and keep each PR focused on a single bug fix or feature.
- Use clear, concise commit messages (e.g., `feat: ...`, `fix: ...`, `docs: ...`, `test: ...`, `refactor: ...`).
- Add or update tests in `test/core.test.ts`, `test/mcp.test.ts`, or `test/platforms.test.ts` covering your change—including mobile sandbox or Windows CRLF cases when relevant.
- Update both `README.md` and `README.zh-CN.md` (and `skill/` if MCP schemas or workflows change) whenever user-facing behavior changes.
- Do **not** bump versions in `manifest.json`, `package.json`, or `versions.json` in feature/fix PRs; maintainers handle version bumps and tagged releases.

## Release process (maintainers)

1. Update version numbers in `manifest.json`, `package.json`, `package-lock.json`, and `versions.json`.
2. Verify `typecheck`, `lint`, `test`, and `acceptance:vault -- --deployment-check` pass locally.
3. Push `main` and push a matching semver tag without a `v` prefix (for example `1.1.1`).
4. `.github/workflows/release.yml` builds and publishes `main.js`, `manifest.json`, and `styles.css` with GitHub Artifact Attestations.

## License

By contributing to Course Wiki, you agree that your contributions will be licensed under the [Apache License 2.0](LICENSE).
