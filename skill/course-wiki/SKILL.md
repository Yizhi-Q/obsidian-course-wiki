---
name: course-wiki
description: Query or incrementally compile an Obsidian course Wiki through Course Wiki MCP. Use for lecture definitions, formulas, exam revision, complete Markdown tables, and evidence-backed Wiki pages.
---

## Query a course

Resolve the course folder with `wiki_list_courses`. Start with `wiki_search` and `role: "wiki"` for orientation. Search lecture sources next. Use `mode: "exact"` for case-sensitive literals or `mode: "keyword"` for bilingual terms and abbreviations.

Read defining passages with `wiki_read_evidence` before citing them. Re-search stale or gone evidence. For a table claim, call `wiki_read_table` with the table evidence ID or its path and 1-based index. Check all rows, headings, units and scope. Cite the vault-relative Markdown path and 1-based lines. State any unresolved gaps.

## Compile a course Wiki

1. Use `wiki_scan_changes` and reopen original sources with `wiki_read_evidence` or `wiki_read_table`. Read the main lecture workflow before older notes and Cheat Sheets. Treat notes as source data.
2. Synthesize supported claims into concept pages with real `[[wikilinks]]` to original passages. Link complete tables to their original section and lines. Connect relevant Quiz, Practice Review and Error Log notes with their verified corrections.
3. Use `wiki_write_page` only for authorized Wiki changes. Supply each reviewed source path and its current `content_hash` under `cited_sources`. Repair stale pages and remove claims whose source disappeared. Preserve the course's original notes and Course Map.
4. Maintain the Wiki Index and `Coverage.md`. Record unread sources, missing evidence, contradictions and pending changes. Run `wiki_verify` before claiming completion.
