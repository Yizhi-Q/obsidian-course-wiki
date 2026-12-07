---
name: course-wiki-organizer
description: Read-only audit and user-confirmed organization of an Obsidian Vault for Course Wiki (course roots, exclusions, Properties, headings, simple tables, and plan-only move/rename checklists). Use only when the user explicitly asks to organize course notes, diagnose course discovery, or improve role filtering and searchability—not for routine course Q&A or Wiki compilation (use course-wiki for those).
---

## Permissions and tool modes

- **Read-only by default.** Never modify files until the user approves the exact target files and diffs.
- **No elevated Course Wiki permissions required.** Never require **Allow MCP writes** or BYOK.
- Operate honestly based on available tools:
  - **Local file access + Course Wiki MCP:** Run full directory/file audit, generate diffs, and verify via MCP (`wiki_list_courses`, `wiki_scan_changes`, `wiki_verify`, search).
  - **Local file access only (no MCP):** Run full directory/file audit, generate diffs, and provide concrete Obsidian sidebar queries to verify; list MCP-only checks as unverified.
  - **Course Wiki MCP only (no local file access):** Audit indexed courses and recommend settings only; explicitly mark unindexed folders, Vault-root notes, binary attachments, and unreadable files as unchecked.
- **Never read, edit, or print `.obsidian/plugins/course-wiki/data.json`** (or equivalent custom config-dir plugin data). It may contain API keys or bearer tokens, and external writes race with Obsidian's in-memory `saveData` queue and bypass runtime re-indexing. Always provide paste-ready values for **Settings → Course Wiki**.

## Course Wiki mechanics (do not assume otherwise)

- **Course ownership is path-based, not frontmatter-based.** Setting **Course folders** indexes only those roots (with more specific nested roots winning). Loose `.md` files at Vault root will not join a course if you add `course: ...`. If multiple courses share one folder, settings alone cannot split them—report this explicitly. **Additional excluded directories** matches directory names case-insensitively with `*` globs; always preview all same-named folders affected.
- **Role classification (`classify()`)** uses path, filename, and frontmatter `type` (`wiki`, `map`, `cheatsheet`, `revision`, `quiz`, `lab`, `lecture`, `other`). **Body headings locate sections and do not classify roles.** Path/filename rules can override `type` (e.g., `Wiki/` is always `wiki`; `Review/` or `Revision/` yields `revision` even with `type: lecture`; `quiz`/`lab` folders override `type`). `other` notes remain full-text searchable and eligible for BYOK compilation—keep legitimate `other` notes as `other` instead of forcing artificial roles.
- **Properties:** `tags` powers sidebar tag filters; `aliases` is indexed for search; `course` does not affect course discovery. The parser reads `aliases` before legacy `alias` (`aliases ?? alias`), so never add `aliases` without preserving or merging an existing `alias`. Invalid YAML still allows body indexing, so empty parsed metadata does not prove a file lacks Properties.
- **Hash and dependency sensitivity:** Sources are tracked by Vault-relative path and full-file byte SHA-256. Any edit (including YAML or headings) shifts 1-based line numbers and can mark already-cited Wiki references `stale`. Renaming or moving registered sources reports the old path `deleted` and new path `added`, and breaks `course_wiki_sources` and path-derived `section_id` bindings even when Obsidian updates clickable wikilinks.

## Hard guardrails (active in every step)

1. **Protect `Wiki/` everywhere.** Never edit or delete files inside any current or previous course's `Wiki/` folder or `.wiki_state.json`, and never trigger automatic recompilation.
2. **Preserve original knowledge and syntax.** Never alter body facts, formulas, code blocks, `%%` comments, callouts, block IDs (`^id`), existing heading/block anchors, or line endings (`\r\n` vs `\n`).
3. **Preserve language and existing conventions.** Only add evidence-backed Properties that solve a concrete filtering or retrieval need. Write `type` as a single role string (`lecture`, `quiz`, `lab`, `revision`, `cheatsheet`, `map`) and `tags`/`aliases` as YAML string lists. Do not bulk-generate bilingual translations. Skip files with type conflicts, duplicate keys, or YAML that cannot be edited losslessly.
4. **Stay idempotent.** Re-running must never duplicate YAML keys, tags, aliases, headings, or Course Maps.
5. **Moves and renames are plan-only.** Never move or rename files automatically.

## Workflow

### 1. Read-only audit

Confirm the Vault path, user-authorized course scope, and available tools. Inspect the folder tree and file types first, then sample or read only the Markdown files needed. Report:
- Candidate **Course folders** and which currently indexed folders would drop out once applied.
- Suggested **Additional excluded directories** and every same-named directory they would match.
- Shared multi-course folders that settings cannot split.
- Concrete classification issues (noting any path/filename rule that would override `type`), long headingless notes, HTML or ambiguous tables, and **separate counts** for binary attachments (PDFs, images) vs Markdown notes that only embed attachments (never imply an indexed wrapper `.md` makes attachment text searchable).
- Explicit scope labels for every number: **full count**, **sampled count** (with denominator), or **unchecked**. Never cite `wiki_list_courses` for role distribution (it reports note, table, and change counts only).

### 2. Proposal and settings first

Start with settings-only fixes when possible. Show current values (if user-provided), proposed values, and impact scope for the user to apply in **Settings → Course Wiki** (click **Apply course folders** for course roots; exclusion edits save on change).

**Stop condition:** If representative queries and filters work after applying settings, stop here with zero source-file edits.

If source edits are still needed, present per-file diffs, reasons, path-override warnings, and potential stale-citation impact (check `wiki_scan_changes` / `wiki_related` when MCP is available). Wait for explicit user approval of both files and edits.

### 3. Bounded, approved writes

Re-check each target file's current content hash before writing; if the file changed since audit, re-read and regenerate the diff first. Apply only approved edits:
- **Properties:** Add/merge approved `type`, `tags`, or `aliases` (merging any legacy `alias` cleanly; skipping unsafe YAML).
- **Headings:** Insert approved section headings in long unstructured notes without breaking existing anchors or line endings.
- **Simple tables:** Convert to standard Markdown tables only when headers, rows, units, and every cell can be verified losslessly. Leave merged cells, ambiguous columns, or complex math-pipe delimiters as-is—Course Wiki already reads raw table lines via `wiki_read_evidence` / `wiki_read_table`.
- **Course Map:** Create `00 - <Course> Course Map.md` only when separately approved and the file does not already exist.

If folder reorganization or file renaming is needed, output a **migration checklist only** listing: old and new paths, external backlinks, relative attachment paths, duplicate-filename ambiguities, Wiki dependencies (`.wiki_state.json`, `course_wiki_sources`, path-based `section_id`), any protected `Wiki/` or out-of-scope files affected, and rollback steps.

### 4. Verification and handoff

Verify content and references separately against the pre-edit baseline:
- **Diff & idempotency:** Confirm only approved files and lines changed and a second pass would make no duplicate edits.
- **Task-based retrieval:** Test concrete user queries (e.g., role-filtered lookup of a casually named lecture, an alias lookup, and ordinary full-text search on a retained `other` note), via MCP or exact Obsidian sidebar steps.
- **Citations & links:** With MCP, run `wiki_scan_changes` to list expected `stale` / `source_changed` items and `wiki_verify` for Wiki health. Remember that `wiki_verify`'s `broken_links` covers **Wiki outgoing links only**—separately check wikilinks, Markdown relative links, attachments, and heading/block anchors in edited source notes. Never claim "zero broken links across the vault" when no Wiki exists or only `wiki_verify` ran.
- Report expected stale citations, any unexpected diffs, and everything unverified. Hand off Wiki compilation or stale-citation repair to `course-wiki`.

## Audit output example

```text
Audit scope: /path/to/Vault (local FS + Course Wiki MCP; read-only)
Authorized scope: Courses/CS101, Courses/ML202 (full directory scan; 6/24 Markdown notes sampled)
Unchecked: Personal/, Daily Notes/ (outside authorized scope)

1. Settings proposal (apply in Settings → Course Wiki):
- Course folders:
  Courses/CS101
  Courses/ML202
  Impact: Drops top-level Inbox/ and Templates/ from indexing; 2 loose Vault-root .md files remain unindexed.
- Additional excluded directories:
  slides-raw
  Collision check: Matches Courses/CS101/slides-raw only (0 other folders matched).

2. Classification & structure findings (sampled 6/24 notes in Courses/CS101):
- 3 casually named Chinese lecture notes (e.g., Courses/CS101/第3周梯度下降.md) classify as `other` -> candidate for `type: lecture` + verified `aliases`.
- Courses/CS101/Review/第3周回顾.md: parent folder `Review/` classifies as `revision` even if `type: lecture` is set (keep as `revision`).
- Courses/CS101/课程安排.md: syllabus/admin note -> keep as `other` (still full-text searchable).
- 1 HTML table in Courses/CS101/实验1.md (merged cells -> keep raw HTML; readable by line range).
- Attachments (full count): 14 binary files (11 PDF, 3 PNG); 2 wrapper .md notes embed PDFs only (wrapper notes are indexed, PDF text is not).

3. Next step:
Apply the settings above and test sidebar/MCP search first. Only approve per-file diffs if role filtering or alias lookup still misses target notes.
```
