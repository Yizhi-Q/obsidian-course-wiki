import { ItemView, type WorkspaceLeaf } from "obsidian";
import { mobileMcpNotice } from "./settings.ts";
import { basename } from "../core/vault-path.ts";
import type CourseWikiPlugin from "./main.ts";
import { compilerReady } from "../core/llm-compiler.ts";
import type { CourseWiki } from "../core/course-wiki.ts";
import type { SearchHit, SearchInput } from "../core/search-engine.ts";
import { missingStdioEntry } from "../mcp/config.ts";
import { errorMessage } from "../mcp/protocol.ts";

export const sidebarType = "course-wiki-sidebar";
type Report = Awaited<ReturnType<CourseWiki["verify"]>>;

export class Sidebar extends ItemView {
  private status!: HTMLElement;
  private courses!: HTMLElement;
  private context!: HTMLElement;
  private contextPath?: string;
  private readonly contextGroups = new Map<string, HTMLDetailsElement>();
  private activityPanel?: HTMLDetailsElement;
  private activityList?: HTMLElement;
  private report!: HTMLElement;
  private searchInput!: HTMLInputElement;
  private searchScope!: HTMLSelectElement;
  private searchCourse!: HTMLSelectElement;
  private searchTag!: HTMLSelectElement;
  private courseSelection = "active";
  private results!: HTMLElement;
  private hitButtons: HTMLButtonElement[] = [];
  private toggle?: HTMLButtonElement;
  private restart?: HTMLButtonElement;
  private format?: HTMLSelectElement;
  private configPanel?: HTMLElement;
  private configKind?: "stdio" | "http";
  private readonly health = new Map<string, Report>();
  private readonly pendingHealth = new Set<string>();
  private healthWiki?: CourseWiki;
  private healthRefresh?: Promise<void>;
  private searchTimer?: number;
  private events?: AbortController;

  constructor(leaf: WorkspaceLeaf, private readonly owner: CourseWikiPlugin) { super(leaf); }
  getViewType() { return sidebarType; }
  getDisplayText() { return "Course Wiki"; }
  getIcon() { return "library"; }

  async onOpen() {
    const root = this.contentEl;
    this.events = new AbortController();
    root.empty();
    root.addClass("course-wiki");
    if (this.owner.desktopMcp) {
      const server = root.createEl("details", { cls: "course-wiki-panel" });
      this.status = server.createEl("summary").createSpan({ attr: { role: "status" } });
      const actions = server.createDiv({ cls: "course-wiki-actions" });
      this.toggle = this.button(actions, "Start MCP", () => this.owner.toggleServer());
      this.restart = this.button(actions, "Restart", () => this.owner.restartServer());
      const testResult = server.createDiv({ cls: "course-wiki-mcp-result", attr: { "aria-live": "polite" } });
      const probe = this.button(actions, "Test MCP", async () => {
        probe.disabled = true;
        const endpoint = this.owner.mcpUrl;
        testResult.setText(endpoint ? `Testing ${endpoint}…` : "Start the local MCP server first");
        try {
          if (!endpoint) return;
          const result = await this.owner.testMcp();
          testResult.empty();
          for (const text of [result.endpoint, `MCP protocol ${result.version}`, "Vault matches", result.canWrite ? "Writes allowed in Wiki/" : "Read-only", `${result.courseCount} indexed courses`]) {
            testResult.createDiv({ text });
          }
        } catch (error) {
          testResult.setText(`${endpoint} · ${errorMessage(error)}`);
        } finally { probe.disabled = false; }
      });
      const configActions = server.createDiv({ cls: "course-wiki-actions" });
      this.format = configActions.createEl("select", { attr: { "aria-label": "MCP configuration format" } });
      this.format.createEl("option", { value: "json", text: "T3 / Claude JSON" });
      this.format.createEl("option", { value: "codex", text: "Codex TOML" });
      this.format.createEl("option", { value: "antigravity", text: "Antigravity JSON" });
      this.format.addEventListener("change", () => {
        if (this.configKind) this.showConfig(this.configKind);
      }, { signal: this.events.signal });
      this.button(configActions, "Stdio config", () => { this.showConfig("stdio"); return Promise.resolve(); });
      this.button(configActions, "HTTP config", () => { this.showConfig("http"); return Promise.resolve(); });
      this.configPanel = server.createDiv({ cls: "course-wiki-config-panel" });
      server.createEl("h4", { text: "Recent tool calls" });
      this.activityList = server.createDiv({ cls: "course-wiki-activity" });
      this.activityPanel = server;
      server.addEventListener("toggle", () => this.refreshActivity(), { signal: this.events.signal });
    }
    const search = root.createDiv({ cls: "course-wiki-panel" });
    this.searchInput = search.createEl("input", { type: "search", placeholder: "Search course notes…", attr: { "aria-label": "Search course notes" } });
    const filters = search.createDiv({ cls: "course-wiki-actions" });
    this.searchScope = filters.createEl("select", { attr: { "aria-label": "Search scope" } });
    for (const label of ["All notes", "Wiki", "Lecture", "Quiz", "Lab", "Revision", "Table"]) {
      this.searchScope.createEl("option", { value: label === "All notes" ? "" : label.toLowerCase(), text: label });
    }
    this.searchCourse = filters.createEl("select", { attr: { "aria-label": "Search course" } });
    this.searchTag = filters.createEl("select", { attr: { "aria-label": "Frontmatter tag" } });
    this.searchScope.addEventListener("change", () => this.search(), { signal: this.events.signal });
    this.searchCourse.addEventListener("change", () => {
      this.courseSelection = this.searchCourse.value;
      this.updateTags();
      this.search();
    }, { signal: this.events.signal });
    this.searchTag.addEventListener("change", () => this.search(), { signal: this.events.signal });
    this.results = search.createDiv({ cls: "course-wiki-results", attr: { "aria-live": "polite" } });
    this.searchInput.addEventListener("input", () => {
      this.results.empty();
      this.hitButtons = [];
      window.clearTimeout(this.searchTimer);
      this.searchTimer = window.setTimeout(() => this.search(), 120);
    }, { signal: this.events.signal });
    this.searchInput.addEventListener("keydown", event => this.navigateResults(event, -1), { signal: this.events.signal });
    this.context = root.createDiv();
    root.createEl("h3", { text: "Course health" });
    this.courses = root.createDiv({ cls: "course-wiki-courses" });
    this.report = root.createDiv({ cls: "course-wiki-report", attr: { "aria-live": "polite" } });
    if (!this.owner.desktopMcp) this.status = root.createEl("p", { text: mobileMcpNotice });
    this.renderContext();
    await this.refreshHealth();
  }

  async onClose() {
    this.activityPanel = undefined;
    this.activityList = undefined;
    this.contextGroups.clear();
    this.health.clear();
    this.pendingHealth.clear();
    this.healthWiki = undefined;
    window.clearTimeout(this.searchTimer);
    this.events?.abort();
    this.contentEl.empty();
  }

  private button(parent: HTMLElement, text: string, action: () => Promise<unknown>) {
    const button = parent.createEl("button", { text, type: "button" });
    button.addEventListener("click", () => { void action().catch(error => { this.status.setText(errorMessage(error)); }); });
    return button;
  }

  private configFormat() {
    const value = this.format?.value;
    return value === "codex" || value === "antigravity" ? value : "json";
  }

  private showConfig(kind: "stdio" | "http") {
    const panel = this.configPanel;
    if (!panel) return;
    const text = this.owner.formatConfig(kind, this.configFormat());
    panel.empty();
    if (!text) { this.configKind = undefined; return; }
    this.configKind = kind;
    if (kind === "stdio" && missingStdioEntry(this.owner.settings.stdioEntry)) {
      panel.createEl("p", { text: "Build with npm ci && npm run build, then set Stdio entry to the full path of dist/course-wiki-mcp.mjs in Course Wiki settings." });
    }
    const header = panel.createDiv({ cls: "course-wiki-config-hint" });
    header.createSpan({ text: "Selected below — press Ctrl+C or Cmd+C to copy." });
    this.button(header, "Hide", () => {
      this.configKind = undefined;
      panel.empty();
      return Promise.resolve();
    });
    const area = panel.createEl("textarea", {
      cls: "course-wiki-config",
      attr: { readonly: "true", rows: "7", "aria-label": "MCP configuration" },
    });
    area.value = text;
    area.focus();
    area.select();
  }

  focusSearch() { this.searchInput.focus(); }

  followActiveCourse() {
    if (!this.events || this.events.signal.aborted) return;
    this.renderContext();
    if (this.courseSelection !== "active") return;
    this.updateFilters();
    this.search();
  }

  refreshActivity() {
    const list = this.activityList;
    if (!list || !this.activityPanel?.open) return;
    list.empty();
    if (!this.owner.activity.length) {
      list.createEl("p", { text: "Waiting for the first tool call" });
      return;
    }
    const rows = list.createEl("ol");
    for (const entry of this.owner.activity) {
      const time = new Date(entry.completed).toLocaleTimeString();
      rows.createEl("li", { text: `${time} · ${entry.tool} · ${entry.ok ? "OK" : "Failed"} · ${entry.duration} ms` });
    }
  }

  private renderContext() {
    const path = this.owner.app.workspace.getActiveFile()?.path;
    const info = path && this.owner.wiki.noteContext(path);
    const expanded = new Map<string, boolean>();
    if (path === this.contextPath) {
      for (const [label, group] of this.contextGroups) expanded.set(label, group.open);
    }
    this.contextPath = path;
    this.contextGroups.clear();
    this.context.empty();
    if (!info) return;
    const card = this.context.createDiv({ cls: "course-wiki-panel course-wiki-note" });
    card.createEl("h3", { text: "This note" });
    card.createDiv({ text: info.path });
    const group = (label: string, count: number) => {
      const details = card.createEl("details");
      details.createEl("summary", { text: `${label} (${count})` });
      details.open = expanded.get(label) ?? count <= 3;
      this.contextGroups.set(label, details);
      return details.createEl("ul");
    };
    if (info.stateError) card.createEl("p", { text: "Citation state is unavailable. Check the course health report." });
    if (info.role === "wiki") {
      if (!info.sources.length && !info.stateError) card.createEl("p", { text: "No registered sources" });
      if (info.sources.length) {
        const list = group("Registered sources", info.sources.length);
        for (const source of info.sources) {
          const row = list.createEl("li");
          const label = `${source.path} · ${source.status}`;
          const location = source.location ?? source.latest;
          if (location) this.button(row, label, () => this.owner.jump(source.path, location));
          else row.setText(label);
        }
      }
    } else {
      const report = this.health.get(info.course);
      if (report && info.role !== "map" && !info.stateError) {
        const labels = [
          ["verified_sources", "Verified"], ["stale_sources", "Stale citation"], ["linked_only_sources", "Linked only"],
          ["unreachable_sources", "Only cited by unreachable pages"], ["uncovered_sources", "Uncovered"],
        ] as const;
        const coverage = labels.find(([key]) => report[key].includes(info.path));
        if (coverage) card.createDiv({ text: `Coverage · ${coverage[1]}` });
      }
      if (info.citingPages.length) {
        const list = group("Cited by", info.citingPages.length);
        for (const page of info.citingPages) this.button(list.createEl("li"), page, () => this.owner.openNote(page));
      }
    }
    if (info.tables.length) {
      const list = group("Tables", info.tables.length);
      for (const table of info.tables) {
        const label = `${table.index}. ${table.title} · lines ${table.location.line_start}–${table.location.line_end}`;
        this.button(list.createEl("li"), label, () => this.owner.jump(info.path, table.location));
      }
    }
  }

  private filterCourse() {
    const value = this.searchCourse.value;
    return value === "active" ? this.owner.activeCourse() : value.startsWith("course:") ? value.slice(7) : undefined;
  }

  private updateFilters() {
    const wiki = this.owner.wiki;
    const active = this.owner.activeCourse();
    this.searchCourse.empty();
    this.searchCourse.createEl("option", { value: "active", text: active ? `Active course · ${wiki.findCourse(active).display_name}` : "Follow active course" });
    this.searchCourse.createEl("option", { value: "all", text: "All courses" });
    const ids = wiki.courseIds();
    for (const id of ids) this.searchCourse.createEl("option", { value: `course:${id}`, text: wiki.findCourse(id).display_name });
    if (this.courseSelection.startsWith("course:") && !ids.includes(this.courseSelection.slice(7))) this.courseSelection = "active";
    this.searchCourse.value = this.courseSelection;
    this.updateTags();
  }

  private updateTags() {
    const previous = this.searchTag.value;
    const tags = this.owner.wiki.tags(this.filterCourse());
    this.searchTag.empty();
    this.searchTag.createEl("option", { value: "", text: "All tags" });
    for (const tag of tags) this.searchTag.createEl("option", { value: tag, text: `#${tag}` });
    this.searchTag.value = tags.includes(previous) ? previous : "";
  }

  private navigateResults(event: KeyboardEvent, index: number) {
    if (!this.hitButtons.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = index < 0 && event.key === "ArrowUp" ? this.hitButtons.length - 1 : index + (event.key === "ArrowDown" ? 1 : -1);
      if (next < 0) this.focusSearch();
      else this.hitButtons[Math.min(next, this.hitButtons.length - 1)].focus();
    } else if (event.key === "Enter") {
      event.preventDefault();
      this.hitButtons[Math.max(index, 0)].click();
    }
  }

  private search() {
    const query = this.searchInput.value.trim();
    this.results.empty();
    this.hitButtons = [];
    if (!query) return;
    try {
      const input: SearchInput = { query, role: (this.searchScope.value || undefined) as SearchInput["role"], course: this.filterCourse(), tag: this.searchTag.value || undefined, limit: 12 };
      const hits = this.owner.wiki.search(input);
      if (!hits.length) this.results.createEl("p", { text: "No matches" });
      for (const [index, hit] of hits.entries()) {
        const item = this.results.createDiv({ cls: "course-wiki-result" });
        const link = this.button(item, basename(hit.path), () => this.owner.jump(hit.path, hit, input));
        this.hitButtons.push(link);
        link.addEventListener("keydown", event => this.navigateResults(event, index));
        link.addClass("course-wiki-hit");
        link.createSpan({ text: `${hit.course} · ${hit.role} · line ${hit.line_start}${hit.heading ? ` · ${hit.heading}` : ""}${hit.freshness === "stale" ? " · stale" : ""}` });
        this.highlight(link.createSpan({ cls: "course-wiki-excerpt" }), hit);
        for (const source of hit.cited_sources ?? []) {
          const label = `${basename(source.path)} · ${source.status === "stale" ? "Open current source (changed)" : source.status}`;
          const location = source.location ?? source.latest;
          if (location) this.button(item, label, () => this.owner.jump(source.path, location)).addClass("course-wiki-source");
          else item.createDiv({ text: label });
        }
      }
    } catch (error) { this.results.createEl("p", { text: errorMessage(error) }); }
  }

  private highlight(parent: HTMLElement, hit: SearchHit) {
    let offset = 0;
    const ranges: { start: number; end: number }[] = [];
    const spans = [...hit.matches].sort((a, b) => a.start - b.start);
    for (const { start, end } of spans) {
      const previous = ranges.at(-1);
      if (previous && previous.end >= start) previous.end = Math.max(previous.end, end);
      else ranges.push({ start, end });
    }
    for (const { start, end } of ranges) {
      parent.createSpan({ text: hit.excerpt.slice(offset, start) });
      parent.createSpan({ text: hit.excerpt.slice(start, end), cls: "course-wiki-match" });
      offset = end;
    }
    parent.createSpan({ text: hit.excerpt.slice(offset) });
  }

  refreshHealth(affected?: ReadonlySet<string>) {
    if (!this.events || this.events.signal.aborted) return Promise.resolve();
    const url = this.owner.mcpUrl;
    if (this.toggle && this.restart) {
      this.status.setText(this.owner.mcpError || (url ? `MCP · ${url}` : "MCP stopped"));
      this.toggle.setText(url ? "Stop MCP" : "Start MCP");
      this.restart.disabled = !url;
    }
    const wiki = this.owner.wiki;
    const courses = wiki.courseIds();
    if (wiki !== this.healthWiki) {
      this.healthWiki = wiki;
      this.health.clear();
      this.pendingHealth.clear();
    }
    for (const course of this.health.keys()) if (!courses.includes(course)) this.health.delete(course);
    for (const course of courses) {
      if (!affected || affected.has(course) || !this.health.has(course)) this.pendingHealth.add(course);
    }
    return this.healthRefresh ??= this.loadHealth().finally(() => { this.healthRefresh = undefined; });
  }

  private async loadHealth() {
    const signal = this.events?.signal;
    try {
      while (this.pendingHealth.size && !signal?.aborted) {
        const wiki = this.owner.wiki;
        const [course] = this.pendingHealth;
        this.pendingHealth.delete(course);
        const report = await this.owner.queueHealth(async () =>
          !signal?.aborted && wiki === this.owner.wiki && wiki.courseIds().includes(course) ? wiki.verify(course) : undefined);
        if (report && !signal?.aborted && wiki === this.healthWiki && wiki.courseIds().includes(course)) this.health.set(course, report);
      }
      if (signal?.aborted) return;
      const health = this.owner.wiki.courseIds().flatMap(course => this.health.get(course) ?? []);
      this.renderContext();
      this.courses.empty();
      if (!health.length) {
        this.courses.createEl("p", { text: "No courses indexed" });
        this.button(this.courses, "Configure course folders", async () => { this.owner.openSettings(); });
      }
      for (const item of health) {
        const card = this.courses.createDiv({ cls: "course-wiki-panel" });
        card.createEl("h4", { text: item.display_name });
        card.createDiv({ text: `${item.notes} notes · ${item.concept_pages} concepts` });
        card.createDiv({ text: `${item.uncovered_sources.length} uncovered · ${item.source_changed.length} source changes · ${item.page_edited.length} edited pages · ${item.broken_links.length} broken links` });
        const actions = card.createDiv({ cls: "course-wiki-actions" });
        this.button(actions, "Check wiki", () => this.owner.verify(item.course));
        for (const [label, path] of [["Open Index", item.index_path], ["Open Coverage", item.coverage_path]] as const) {
          const button = this.button(actions, label, async () => { if (path) await this.owner.openNote(path); });
          button.disabled = !path;
          if (!path) button.title = "This page has not been created yet";
        }
        const compiling = this.owner.compiling.has(item.course);
        const ready = compilerReady(this.owner.settings.llm);
        const compile = this.button(actions, compiling ? "Compiling…" : ready ? "Compile changes" : "Configure BYOK to compile", () => this.owner.compile(item.course));
        compile.disabled = compiling;
      }
      this.updateFilters();
      this.search();
    } catch (error) {
      if (!signal?.aborted) {
        this.courses.empty();
        this.courses.createEl("p", { text: errorMessage(error) });
      }
    }
  }

  showReport(report: Report) {
    this.report.empty();
    this.report.createEl("h3", { text: report.display_name });
    if (report.state_error) this.report.createEl("p", { text: report.state_error });
    if (!report.index_path) this.report.createEl("p", { text: "Wiki Index is missing" });
    const noteLinks = (paths: string[]) => paths.map(path => ({ path, line: undefined, label: path }));
    const sections: [string, { path: string; line?: number; label: string }[]][] = [
      ["Broken links", report.broken_links.map(link => ({ path: link.source, line: link.line, label: `${link.source}:${link.line} · ${link.target}` }))],
      ["Orphan concepts", noteLinks(report.orphan_pages)], ["Pages with changed sources", noteLinks(report.source_changed)], ["Manually edited pages", noteLinks(report.page_edited)],
      ["Stale sources", noteLinks(report.stale_sources)], ["Linked-only sources", noteLinks(report.linked_only_sources)],
      ["Unreachable sources", noteLinks(report.unreachable_sources)], ["Uncovered sources", noteLinks(report.uncovered_sources)],
    ];
    for (const [title, paths] of sections) {
      const details = this.report.createEl("details");
      details.createEl("summary", { text: `${title} (${paths.length})` });
      if (paths.length) {
        const list = details.createEl("ul");
        for (const { path, line, label } of paths) this.button(list.createEl("li"), label, () => this.owner.openNote(path, line));
      }
    }
  }
}
