import { ItemView, setIcon, type WorkspaceLeaf } from "obsidian";
import { mobileMcpNotice } from "./settings.ts";
import { basename, wikiDirectory } from "../core/vault-path.ts";
import { courseDisplayName, indexTitle } from "../core/vault-scanner.ts";
import type CourseWikiPlugin from "./main.ts";
import { compilerReady, compilerSetupIssues } from "../core/llm-compiler.ts";
import type { CourseWiki } from "../core/course-wiki.ts";
import type { SearchHit, SearchInput } from "../core/search-engine.ts";
import { missingStdioEntry } from "../mcp/config.ts";
import { errorMessage } from "../mcp/protocol.ts";
import { addReviewPrompt, formatCitationLabel, renderReviewList, ReviewPagination } from "./citation-review.ts";

export const sidebarType = "course-wiki-sidebar";
type Report = Awaited<ReturnType<CourseWiki["verify"]>>;
type TabId = "search" | "note" | "courses";

function statusTone(status: string) {
  if (status === "current" || status === "verified") return "is-ok";
  if (status === "stale") return "is-warn";
  if (status === "missing" || status === "broken") return "is-danger";
  if (status === "linked") return "is-info";
  return "is-muted";
}

export class Sidebar extends ItemView {
  private status!: HTMLElement;
  private statusDot?: HTMLElement;
  private modeBadge?: HTMLElement;
  private courses!: HTMLElement;
  private context!: HTMLElement;
  private contextPath?: string;
  private readonly contextGroups = new Map<string, HTMLDetailsElement>();
  private readonly contextPagination = new Map<string, ReviewPagination>();
  private activityPanel?: HTMLDetailsElement;
  private activityList?: HTMLElement;
  private report!: HTMLElement;
  private reportCourse?: string;
  private reportPagination = new ReviewPagination();
  private searchInput!: HTMLInputElement;
  private searchClear?: HTMLButtonElement;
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
  private activeTab: TabId = "search";
  private readonly tabButtons = new Map<TabId, HTMLButtonElement>();
  private readonly tabPanels = new Map<TabId, HTMLElement>();
  private noteTabBadge?: HTMLElement;
  private coursesTabBadge?: HTMLElement;
  private readonly health = new Map<string, Report>();
  private readonly pendingHealth = new Set<string>();
  private healthWiki?: CourseWiki;
  private healthRefresh?: Promise<void>;
  private searchTimer?: number;
  private events?: AbortController;

  constructor(leaf: WorkspaceLeaf, private readonly owner: CourseWikiPlugin) { super(leaf); }
  getViewType() { return sidebarType; }
  getDisplayText() { return "Evidence Wiki MCP"; }
  getIcon() { return "library"; }

  async onOpen() {
    const root = this.contentEl;
    this.events = new AbortController();
    this.tabButtons.clear();
    this.tabPanels.clear();
    root.empty();
    root.addClass("course-wiki");

    if (this.owner.desktopMcp) {
      const server = root.createEl("details", { cls: "course-wiki-panel course-wiki-mcp" });
      const summary = server.createEl("summary", { cls: "course-wiki-mcp-summary" });
      this.statusDot = summary.createSpan({ cls: "course-wiki-dot is-stopped", attr: { "aria-hidden": "true" } });
      this.status = summary.createSpan({ cls: "course-wiki-mcp-status", attr: { role: "status" } });
      this.modeBadge = summary.createSpan({ cls: "course-wiki-pill is-muted" });
      const actions = server.createDiv({ cls: "course-wiki-actions" });
      this.toggle = this.button(actions, "Start MCP", () => this.owner.toggleServer());
      this.restart = this.button(actions, "Restart", () => this.owner.restartServer());
      const testResult = server.createDiv({ cls: "course-wiki-mcp-result", attr: { "aria-live": "polite" } });
      const probe = this.button(actions, "Test MCP", async () => {
        probe.disabled = true;
        const endpoint = this.owner.mcpUrl;
        testResult.setText(endpoint ? `Testing ${endpoint}…` : "Local MCP server is stopped. Click Start MCP above, or enable HTTP server in Settings → Evidence Wiki MCP → MCP server.");
        try {
          if (!endpoint) return;
          const result = await this.owner.testMcp();
          testResult.empty();
          const lines = [
            result.endpoint,
            `MCP protocol ${result.version}`,
            "Vault matches",
            result.canWrite ? "Writes allowed in Wiki/" : "Read-only",
            `${result.courseCount} indexed courses`,
          ];
          for (const text of lines) testResult.createDiv({ cls: "course-wiki-mcp-check", text });
        } catch (error) {
          testResult.setText(`${endpoint} · ${errorMessage(error)}`);
        } finally { probe.disabled = false; }
      });
      const configActions = server.createDiv({ cls: "course-wiki-actions" });
      this.format = configActions.createEl("select", { cls: "course-wiki-select-grow", attr: { "aria-label": "MCP configuration format" } });
      this.format.createEl("option", { value: "json", text: "T3 / Claude JSON" });
      this.format.createEl("option", { value: "codex", text: "Codex TOML" });
      this.format.createEl("option", { value: "antigravity", text: "Antigravity JSON" });
      this.format.addEventListener("change", () => {
        if (this.configKind) this.showConfig(this.configKind);
      }, { signal: this.events.signal });
      this.button(configActions, "Stdio config", () => { this.showConfig("stdio"); return Promise.resolve(); });
      this.button(configActions, "HTTP config", () => { this.showConfig("http"); return Promise.resolve(); });
      this.configPanel = server.createDiv({ cls: "course-wiki-config-panel" });
      const activityHeader = server.createDiv({ cls: "course-wiki-section-head" });
      activityHeader.createEl("h4", { text: "Recent tool calls" });
      this.activityList = server.createDiv({ cls: "course-wiki-activity" });
      this.activityPanel = server;
      server.addEventListener("toggle", () => this.refreshActivity(), { signal: this.events.signal });
    }

    const tabs = root.createDiv({ cls: "course-wiki-tabs", attr: { role: "tablist", "aria-label": "Evidence Wiki sections" } });
    const addTab = (id: TabId, label: string, icon: string) => {
      const btn = tabs.createEl("button", {
        cls: "course-wiki-tab",
        attr: { type: "button", role: "tab", "aria-selected": "false" },
      });
      const iconEl = btn.createSpan({ cls: "course-wiki-tab-icon", attr: { "aria-hidden": "true" } });
      setIcon(iconEl, icon);
      btn.createSpan({ text: label });
      btn.addEventListener("click", () => this.selectTab(id), { signal: this.events!.signal });
      this.tabButtons.set(id, btn);
      return btn;
    };
    addTab("search", "Search", "search");
    const noteTabBtn = addTab("note", "This note", "file-text");
    this.noteTabBadge = noteTabBtn.createSpan({ cls: "course-wiki-tab-dot is-hidden", attr: { "aria-hidden": "true" } });
    const coursesTabBtn = addTab("courses", "Folders", "folder");
    this.coursesTabBadge = coursesTabBtn.createSpan({ cls: "course-wiki-tab-count is-hidden" });

    const searchPanel = root.createDiv({ cls: "course-wiki-tabpanel", attr: { role: "tabpanel" } });
    const search = searchPanel.createDiv({ cls: "course-wiki-panel course-wiki-search-card" });
    const inputWrap = search.createDiv({ cls: "course-wiki-search-wrap" });
    const searchGlyph = inputWrap.createSpan({ cls: "course-wiki-search-glyph", attr: { "aria-hidden": "true" } });
    setIcon(searchGlyph, "search");
    this.searchInput = inputWrap.createEl("input", { type: "search", placeholder: "Search notes, formulas, tables…", attr: { "aria-label": "Search indexed notes" } });
    this.searchClear = inputWrap.createEl("button", {
      cls: "course-wiki-clear-btn is-hidden",
      attr: { type: "button", "aria-label": "Clear search" },
    });
    setIcon(this.searchClear, "x");
    this.searchClear.addEventListener("click", () => {
      this.searchInput.value = "";
      this.updateClearButton();
      this.results.empty();
      this.hitButtons = [];
      this.focusSearch();
    }, { signal: this.events.signal });

    const filters = search.createDiv({ cls: "course-wiki-filter-grid" });
    this.searchCourse = filters.createEl("select", { cls: "course-wiki-filter-full", attr: { "aria-label": "Search folder" } });
    this.searchScope = filters.createEl("select", { attr: { "aria-label": "Search scope" } });
    for (const label of ["All notes", "Wiki", "Lecture", "Quiz", "Lab", "Revision", "Table"]) {
      this.searchScope.createEl("option", { value: label === "All notes" ? "" : label.toLowerCase(), text: label });
    }
    this.searchTag = filters.createEl("select", { attr: { "aria-label": "Frontmatter tag" } });
    this.searchScope.addEventListener("change", () => this.search(), { signal: this.events.signal });
    this.searchCourse.addEventListener("change", () => {
      this.courseSelection = this.searchCourse.value;
      this.updateTags();
      this.search();
    }, { signal: this.events.signal });
    this.searchTag.addEventListener("change", () => this.search(), { signal: this.events.signal });
    this.results = searchPanel.createDiv({ cls: "course-wiki-results", attr: { "aria-live": "polite" } });
    this.searchInput.addEventListener("input", () => {
      this.updateClearButton();
      this.results.empty();
      this.hitButtons = [];
      window.clearTimeout(this.searchTimer);
      this.searchTimer = window.setTimeout(() => this.search(), 120);
    }, { signal: this.events.signal });
    this.searchInput.addEventListener("keydown", event => this.navigateResults(event, -1), { signal: this.events.signal });
    this.tabPanels.set("search", searchPanel);

    const notePanel = root.createDiv({ cls: "course-wiki-tabpanel", attr: { role: "tabpanel" } });
    this.context = notePanel.createDiv();
    this.tabPanels.set("note", notePanel);

    const coursesPanel = root.createDiv({ cls: "course-wiki-tabpanel", attr: { role: "tabpanel" } });
    this.courses = coursesPanel.createDiv({ cls: "course-wiki-courses" });
    this.report = coursesPanel.createDiv({ cls: "course-wiki-report", attr: { "aria-live": "polite" } });
    this.tabPanels.set("courses", coursesPanel);

    if (!this.owner.desktopMcp) this.status = root.createEl("p", { cls: "course-wiki-mobile-notice", text: mobileMcpNotice });

    this.selectTab(this.activeTab);
    this.renderContext();
    await this.refreshHealth();
  }

  async onClose() {
    this.activityPanel = undefined;
    this.activityList = undefined;
    this.contextGroups.clear();
    this.tabButtons.clear();
    this.tabPanels.clear();
    this.health.clear();
    this.pendingHealth.clear();
    this.healthWiki = undefined;
    this.reportCourse = undefined;
    window.clearTimeout(this.searchTimer);
    this.events?.abort();
    this.contentEl.empty();
  }

  private selectTab(tab: TabId) {
    this.activeTab = tab;
    for (const [id, button] of this.tabButtons) {
      const selected = id === tab;
      button.toggleClass("is-active", selected);
      button.setAttribute("aria-selected", String(selected));
    }
    for (const [id, panel] of this.tabPanels) {
      panel.toggleClass("is-hidden", id !== tab);
    }
  }

  private updateClearButton() {
    this.searchClear?.toggleClass("is-hidden", !this.searchInput.value);
  }

  private button(parent: HTMLElement, text: string, action: () => Promise<unknown>, icon?: string) {
    const button = parent.createEl("button", { text: icon ? undefined : text, type: "button" });
    if (icon) {
      const glyph = button.createSpan({ cls: "course-wiki-btn-icon", attr: { "aria-hidden": "true" } });
      setIcon(glyph, icon);
      button.createSpan({ text });
    }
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
      panel.createEl("p", { cls: "course-wiki-muted", text: "Set Stdio entry to npx for the npm package when available, or enter the full path to a local course-wiki-mcp.mjs file." });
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

  focusSearch() {
    this.selectTab("search");
    this.searchInput.focus();
  }

  private searchCourseRoot(course: string) {
    this.courseSelection = `course:${course}`;
    this.updateFilters();
    this.selectTab("search");
    this.searchInput.focus();
  }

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
      list.createEl("p", { cls: "course-wiki-muted", text: "Waiting for the first tool call" });
      return;
    }
    const rows = list.createEl("ol", { cls: "course-wiki-activity-list" });
    for (const entry of this.owner.activity) {
      const time = new Date(entry.completed).toLocaleTimeString();
      const li = rows.createEl("li", { cls: "course-wiki-activity-row", text: `${time} · ${entry.tool} · ${entry.ok ? "OK" : "Failed"} · ${entry.duration} ms` });
      li.toggleClass("is-failed", !entry.ok);
    }
  }

  private renderContext() {
    const path = this.owner.app.workspace.getActiveFile()?.path;
    const info = path && this.owner.wiki.noteContext(path);
    const expanded = new Map<string, boolean>();
    if (path === this.contextPath) {
      for (const [label, group] of this.contextGroups) expanded.set(label, group.open);
    } else this.contextPagination.clear();
    this.contextPath = path;
    this.contextGroups.clear();
    this.context.empty();
    let hasStale = false;
    if (!info) {
      this.noteTabBadge?.toggleClass("is-hidden", true);
      const empty = this.context.createDiv({ cls: "course-wiki-empty" });
      empty.createDiv({ cls: "course-wiki-empty-title", text: "No active indexed note" });
      empty.createDiv({ cls: "course-wiki-muted", text: "Open an indexed note to inspect its citations, coverage, and tables." });
      return;
    }
    const card = this.context.createDiv({ cls: "course-wiki-panel course-wiki-note" });
    const head = card.createDiv({ cls: "course-wiki-card-head" });
    head.createEl("h3", { text: basename(info.path) });
    head.createSpan({ cls: `course-wiki-pill ${statusTone(info.role === "wiki" ? "linked" : "muted")}`, text: info.role });
    card.createDiv({ cls: "course-wiki-path", text: info.path });
    const noteActions = card.createDiv({ cls: "course-wiki-actions" });
    const reviewItems = info.role === "wiki" ? info.pageReferences : info.citingReferences;
    const reviewIssues = reviewItems.filter(entry => entry.status !== "current");
    addReviewPrompt(noteActions, card, info.course, reviewIssues);
    this.button(noteActions, "Trace this note", () => this.owner.openEvidenceGraph(info.course, { focus: info.path }));

    const group = (label: string, count: number, defaultOpen = count <= 3) => {
      const details = card.createEl("details", { cls: "course-wiki-group" });
      details.createEl("summary", { text: `${label} (${count})` });
      details.open = expanded.get(label) ?? defaultOpen;
      this.contextGroups.set(label, details);
      return details;
    };
    const reviewGroup = (label: string, items: typeof reviewItems, perspective: "registered" | "source", open: boolean) => {
      const pagination = this.contextPagination.get(label) ?? new ReviewPagination();
      this.contextPagination.set(label, pagination);
      renderReviewList(group(label, items.length, open), this.owner, items, perspective, pagination);
    };
    if (info.stateError) card.createEl("p", { cls: "course-wiki-alert", text: "Citation state is unavailable. Check the folder health report." });
    if (info.role === "wiki") {
      if (!reviewItems.length && !info.stateError) card.createEl("p", { cls: "course-wiki-muted", text: "No registered sources" });
      if (reviewItems.length) {
        hasStale = reviewIssues.length > 0;
        if (hasStale) {
          card.createDiv({
            cls: "course-wiki-pill course-wiki-coverage-pill is-warn",
            text: `Needs review · ${reviewIssues.length} ${reviewIssues.length === 1 ? "citation" : "citations"}`,
          });
        }
        reviewGroup("Registered sources", reviewItems, "registered", hasStale || reviewItems.length <= 3);
      }
    } else {
      const report = this.health.get(info.course);
      if (report && info.role !== "map" && !info.stateError) {
        const labels = [
          ["verified_sources", "Verified", "verified"],
          ["stale_sources", "Stale citation", "stale"],
          ["linked_only_sources", "Linked only", "linked"],
          ["unreachable_sources", "Only cited by unreachable pages", "stale"],
          ["uncovered_sources", "Uncovered", "muted"],
        ] as const;
        const coverage = labels.find(([key]) => report[key].includes(info.path));
        if (coverage) {
          if (coverage[2] === "stale") hasStale = true;
          card.createDiv({ cls: `course-wiki-pill course-wiki-coverage-pill ${statusTone(coverage[2])}`, text: `Coverage · ${coverage[1]}` });
        }
      }
      if (!info.stateError && reviewIssues.length) {
        hasStale = true;
        card.createDiv({
          cls: "course-wiki-pill course-wiki-coverage-pill is-warn",
          text: `Needs review · ${info.reviewSummary.issues} ${info.reviewSummary.issues === 1 ? "citation" : "citations"} in ${info.reviewSummary.affectedPages} ${info.reviewSummary.affectedPages === 1 ? "Wiki page" : "Wiki pages"}`,
        });
        reviewGroup("Needs review", reviewIssues, "source", true);
      }
      const currentRefs = info.citingReferences.filter(entry => entry.status === "current");
      if (currentRefs.length) {
        reviewGroup("Current citations", currentRefs, "source", !reviewIssues.length && currentRefs.length <= 3);
      }
    }
    if (info.tables.length) {
      const list = group("Tables", info.tables.length).createEl("ul", { cls: "course-wiki-list" });
      for (const table of info.tables) {
        const label = `${table.index}. ${table.title} · lines ${table.location.line_start}–${table.location.line_end}`;
        const btn = this.button(list.createEl("li"), label, () => this.owner.jump(info.path, table.location));
        btn.addClass("course-wiki-list-row");
      }
    }
    this.noteTabBadge?.toggleClass("is-hidden", !hasStale);
  }

  private filterCourse() {
    const value = this.searchCourse.value;
    return value === "active" ? this.owner.activeCourse() : value.startsWith("course:") ? value.slice(7) : undefined;
  }

  private updateFilters() {
    const wiki = this.owner.wiki;
    const active = this.owner.activeCourse();
    this.searchCourse.empty();
    this.searchCourse.createEl("option", { value: "active", text: active ? `Active folder · ${wiki.findCourse(active).display_name}` : "Follow active folder" });
    this.searchCourse.createEl("option", { value: "all", text: "All folders" });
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
      if (!hits.length) {
        this.results.createEl("p", { cls: "course-wiki-muted course-wiki-empty-inline", text: "No matches" });
        return;
      }
      for (const [index, hit] of hits.entries()) {
        const item = this.results.createDiv({ cls: "course-wiki-result" });
        const link = this.button(item, basename(hit.path), () => this.owner.jump(hit.path, hit, input));
        this.hitButtons.push(link);
        link.addEventListener("keydown", event => this.navigateResults(event, index));
        link.addClass("course-wiki-hit");
        link.createSpan({
          cls: "course-wiki-hit-meta",
          text: `${courseDisplayName(hit.course)} · ${hit.role} · line ${hit.line_start}${hit.heading ? ` · ${hit.heading}` : ""}${hit.freshness === "stale" ? " · stale" : ""}`,
        });
        this.highlight(link.createSpan({ cls: "course-wiki-excerpt" }), hit);
        for (const source of hit.cited_sources ?? []) {
          const label = formatCitationLabel(source, "search");
          const location = source.location ?? source.latest;
          if (location) {
            const scope = this.owner.wiki.scopeForCitation(source);
            const btn = this.button(item, label, () => this.owner.jump(source.path, location, undefined, scope));
            btn.addClass("course-wiki-source");
            btn.addClass(statusTone(source.status));
            btn.title = source.path;
          } else {
            const el = item.createDiv({ cls: `course-wiki-source-static ${statusTone(source.status)}`, text: label });
            el.title = source.path;
          }
        }
      }
    } catch (error) { this.results.createEl("p", { cls: "course-wiki-alert", text: errorMessage(error) }); }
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
      this.statusDot?.toggleClass("is-online", Boolean(url && !this.owner.mcpError));
      this.statusDot?.toggleClass("is-stopped", !url && !this.owner.mcpError);
      this.statusDot?.toggleClass("is-error", Boolean(this.owner.mcpError));
      this.modeBadge?.setText(this.owner.settings.allowMcpWrite ? "Wiki write" : "Read-only");
      this.modeBadge?.toggleClass("is-info", this.owner.settings.allowMcpWrite);
      this.modeBadge?.toggleClass("is-muted", !this.owner.settings.allowMcpWrite);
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
    if (this.reportCourse && !courses.includes(this.reportCourse)) {
      this.report.empty();
      this.reportCourse = undefined;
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
        if (report && !signal?.aborted && wiki === this.healthWiki && wiki.courseIds().includes(course)) {
          this.health.set(course, report);
          if (this.reportCourse === course && !this.pendingHealth.has(course)) this.renderReport(report);
        }
      }
      if (signal?.aborted) return;
      const health = this.owner.wiki.courseIds().flatMap(course => this.health.get(course) ?? []);
      if (this.coursesTabBadge) {
        this.coursesTabBadge.setText(String(health.length));
        this.coursesTabBadge.toggleClass("is-hidden", !health.length);
      }
      this.renderContext();
      this.courses.empty();
      if (!health.length) {
        const empty = this.courses.createDiv({ cls: "course-wiki-empty" });
        empty.createEl("p", { text: "No folders indexed" });
        empty.createEl("p", { cls: "course-wiki-muted", text: "Add Markdown notes to your vault, or choose folders and exclusions in settings." });
        this.button(empty, "Configure indexed folders", async () => { this.owner.openSettings(); }).addClass("mod-cta");
      }
      for (const item of health) {
        const card = this.courses.createDiv({ cls: "course-wiki-panel course-wiki-course-card" });
        const head = card.createDiv({ cls: "course-wiki-card-head" });
        head.createEl("h4", { text: item.display_name });
        head.createSpan({ cls: "course-wiki-muted course-wiki-meta-right", text: `${item.notes} notes · ${item.concept_pages} concepts` });

        const totalSources = item.verified_sources.length + item.stale_sources.length +
          item.linked_only_sources.length + item.unreachable_sources.length + item.uncovered_sources.length;
        if (item.state_error) {
          card.createDiv({ cls: "course-wiki-alert", text: "Citation state is unavailable. Check wiki for details." });
        } else if (totalSources > 0) {
          const progressRow = card.createDiv({ cls: "course-wiki-progress-row" });
          const pct = Math.round((item.verified_sources.length / totalSources) * 100);
          progressRow.createSpan({ cls: "course-wiki-muted", text: `Sources with current citations · ${item.verified_sources.length} / ${totalSources} (${pct}%)` });
          progressRow.createEl("progress", {
            cls: "course-wiki-progress",
            attr: { max: String(totalSources), value: String(item.verified_sources.length), "aria-label": `${item.display_name} sources with current citations` },
          });
          progressRow.createSpan({
            cls: "course-wiki-helper",
            text: "A source counts when a Wiki page reachable from the index cites its current version.",
          });
        }

        if (item.wiki_pages === 0 && totalSources > 0) {
          const guide = card.createDiv({ cls: "course-wiki-onboarding" });
          guide.createEl("p", {
            cls: "course-wiki-onboarding-text",
            text: "Your notes are searchable now. Create your first Wiki page when you're ready.",
          });
          const guideActions = guide.createDiv({ cls: "course-wiki-actions" });
          this.button(guideActions, "Search this folder", () => {
            this.searchCourseRoot(item.course);
            return Promise.resolve();
          });
          const promptBox = guide.createDiv({ cls: "course-wiki-config-panel is-hidden" });
          const promptBtn = this.button(guideActions, "First-compile prompt", () => {
            const opening = promptBox.hasClass("is-hidden");
            promptBox.toggleClass("is-hidden", !opening);
            if (!opening) { promptBox.empty(); return Promise.resolve(); }
            promptBox.empty();
            if (this.owner.desktopMcp && !this.owner.settings.allowMcpWrite) {
              promptBox.createEl("p", {
                cls: "course-wiki-helper",
                text: "MCP is read-only right now — your assistant can draft pages first, or enable Allow MCP writes in Settings → MCP server.",
              });
              const mcpActions = promptBox.createDiv({ cls: "course-wiki-actions" });
              this.button(mcpActions, "Open MCP settings", () => { this.owner.openSettings(); return Promise.resolve(); });
            }
            const hint = promptBox.createDiv({ cls: "course-wiki-config-hint" });
            hint.createSpan({ text: "Selected below — press Ctrl+C or Cmd+C to copy." });
            const area = promptBox.createEl("textarea", {
              cls: "course-wiki-config course-wiki-prompt-box",
              attr: { readonly: "true", rows: "4", "aria-label": `First-compile prompt for ${item.display_name}` },
            });
            const indexFile = `${indexTitle(item.course)}.md`;
            area.value = `Using the course-wiki MCP tools, compile the source notes in ${JSON.stringify(item.course)} into ${wikiDirectory(item.course)}/. Start with wiki_scan_changes, read source notes and complete tables with wiki_read_evidence/wiki_read_table, create ${JSON.stringify(indexFile)} linking concept pages with registered cited_sources, then run wiki_verify.`;
            area.focus();
            area.select();
            return Promise.resolve();
          });
          promptBtn.title = "Show a ready-to-copy prompt for your MCP assistant";
        }

        const metrics = card.createDiv({ cls: "course-wiki-badges" });
        const badges: [number, string, string][] = [
          [item.state_error ? 0 : item.uncovered_sources.length, "uncovered", "is-muted"],
          [item.stale_sources.length, "stale sources", "is-warn"],
          [item.linked_only_sources.length, "linked only", "is-info"],
          [item.unreachable_sources.length, "unreachable sources", "is-warn"],
          [item.orphan_pages.length, "orphan concepts", "is-warn"],
          [item.source_changed.length, "source changes", "is-warn"],
          [item.page_edited.length, "edited pages", "is-info"],
          [item.broken_links.length, "broken links", "is-danger"],
        ];
        const shown = badges.filter(([count]) => count > 0);
        if (!shown.length && totalSources > 0 && item.index_path && !item.state_error) {
          metrics.createSpan({ cls: "course-wiki-pill is-ok", text: "All clear" });
        } else {
          for (const [count, label, tone] of shown) {
            metrics.createSpan({ cls: `course-wiki-pill ${tone}`, text: `${count} ${label}` });
          }
        }

        const actions = card.createDiv({ cls: "course-wiki-actions" });
        this.button(actions, "Check wiki", () => this.owner.verify(item.course));
        this.button(actions, "View graph", () => this.owner.openEvidenceGraph(item.course));
        for (const [label, path, hint] of [
          ["Open Index", item.index_path, "No Index yet — ask your MCP assistant to compile this folder or run Compile changes."],
          ["Open Coverage", item.coverage_path, "No Coverage.md yet — generated when compiling or auditing this folder."],
        ] as const) {
          const button = this.button(actions, label, async () => { if (path) await this.owner.openNote(path); });
          button.disabled = !path;
          if (!path) button.title = hint;
        }
        const compiling = this.owner.compiling.has(item.course);
        const llmIssues = compilerSetupIssues(this.owner.settings.llm);
        const ready = compilerReady(this.owner.settings.llm);
        const compile = this.button(actions, compiling ? "Compiling…" : ready ? "Compile changes" : "Configure BYOK to compile", () => this.owner.compile(item.course));
        compile.disabled = compiling;
        if (!ready) compile.title = `Missing: ${llmIssues.join(", ")}. Click to open Settings, or compile via MCP without an API key.`;
        if (ready && !compiling) compile.addClass("mod-cta");
      }
      this.updateFilters();
      this.search();
    } catch (error) {
      if (!signal?.aborted) {
        this.courses.empty();
        this.courses.createEl("p", { cls: "course-wiki-alert", text: errorMessage(error) });
      }
    }
  }

  showReport(report: Report) {
    this.selectTab("courses");
    if (this.reportCourse !== report.course) this.reportPagination = new ReviewPagination();
    this.reportCourse = report.course;
    this.renderReport(report);
  }

  private renderReport(report: Report) {
    this.report.empty();
    const card = this.report.createDiv({ cls: "course-wiki-panel course-wiki-report-card" });
    const head = card.createDiv({ cls: "course-wiki-card-head" });
    head.createEl("h3", { text: report.display_name });
    this.button(head, "Close", () => {
      this.reportCourse = undefined;
      this.report.empty();
      return Promise.resolve();
    });
    const reportActions = card.createDiv({ cls: "course-wiki-actions" });
    const graphBtn = this.button(reportActions, "View evidence graph", () => this.owner.openEvidenceGraph(report.course, { useCached: true }));
    graphBtn.addClass("mod-cta");
    const issues = report.state_error ? [] : this.owner.wiki.citationReview(report.course, { issuesOnly: true }).items;
    addReviewPrompt(reportActions, card, report.course, issues);
    if (report.state_error) card.createEl("p", { cls: "course-wiki-alert", text: report.state_error });
    if (!report.index_path) card.createEl("p", { cls: "course-wiki-muted", text: "Wiki Index is missing" });
    const noteLinks = (paths: string[]) => paths.map(path => ({ path, line: undefined, label: path }));
    const sections: [string, string, { path: string; line?: number; label: string }[]][] = [
      ["Broken links", "is-danger", report.broken_links.map(link => ({ path: link.source, line: link.line, label: `${link.source}:${link.line} · ${link.target}` }))],
      ["Orphan concepts", "is-warn", noteLinks(report.orphan_pages)],
      ["Pages with changed sources", "is-warn", noteLinks(report.source_changed)],
      ["Manually edited pages", "is-info", noteLinks(report.page_edited)],
      ["Stale sources", "is-warn", noteLinks(report.stale_sources)],
      ["Linked-only sources", "is-info", report.state_error ? [] : noteLinks(report.linked_only_sources)],
      ["Unreachable sources", "is-warn", noteLinks(report.unreachable_sources)],
      ["Uncovered sources", "is-muted", report.state_error ? [] : noteLinks(report.uncovered_sources)],
    ];
    const nonEmpty = sections.filter(([, , items]) => items.length > 0);
    if (!nonEmpty.length && !issues.length && !report.state_error && report.index_path) {
      card.createDiv({ cls: "course-wiki-pill is-ok", text: "All checks passed" });
      return;
    }
    if (issues.length) {
      const details = card.createEl("details", { cls: "course-wiki-group" });
      details.open = true;
      const summary = details.createEl("summary");
      summary.createSpan({ text: "Citations needing review" });
      summary.createSpan({ cls: "course-wiki-pill is-warn", text: String(issues.length) });
      renderReviewList(details, this.owner, issues, "report", this.reportPagination);
    }
    for (const [title, tone, paths] of nonEmpty) {
      const details = card.createEl("details", { cls: "course-wiki-group" });
      details.open = tone === "is-danger" || paths.length <= 5;
      const summary = details.createEl("summary");
      summary.createSpan({ text: title });
      summary.createSpan({ cls: `course-wiki-pill ${tone}`, text: String(paths.length) });
      const list = details.createEl("ul", { cls: "course-wiki-list" });
      for (const { path, line, label } of paths) {
        const btn = this.button(list.createEl("li"), label, () => this.owner.openNote(path, line));
        btn.addClass("course-wiki-list-row");
        btn.title = path;
      }
    }
  }
}
