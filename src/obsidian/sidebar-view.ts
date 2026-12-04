import { ItemView, type WorkspaceLeaf } from "obsidian";
import { mobileMcpNotice } from "./settings.ts";
import { basename } from "../core/vault-path.ts";
import type CourseWikiPlugin from "./main.ts";
import { compilerReady } from "../core/llm-compiler.ts";
import type { CourseWiki } from "../core/course-wiki.ts";
import { errorMessage } from "../mcp/protocol.ts";

export const sidebarType = "course-wiki-sidebar";
type Report = Awaited<ReturnType<CourseWiki["verify"]>>;

export class Sidebar extends ItemView {
  private status!: HTMLElement;
  private courses!: HTMLElement;
  private report!: HTMLElement;
  private searchInput!: HTMLInputElement;
  private searchScope!: HTMLSelectElement;
  private results!: HTMLElement;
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
    const server = root.createDiv({ cls: "course-wiki-panel" });
    this.status = server.createDiv({ attr: { role: "status" } });
    if (this.owner.desktopMcp) {
      const actions = server.createDiv({ cls: "course-wiki-actions" });
      this.toggle = this.button(actions, "Start MCP", () => this.owner.toggleServer());
      this.restart = this.button(actions, "Restart", () => this.owner.restartServer());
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
    } else {
      this.status.setText(mobileMcpNotice);
    }
    const search = root.createDiv({ cls: "course-wiki-panel" });
    this.searchInput = search.createEl("input", { type: "search", placeholder: "Search course notes…", attr: { "aria-label": "Search course notes" } });
    this.searchScope = search.createEl("select", { cls: "course-wiki-search-scope", attr: { "aria-label": "Search scope" } });
    this.searchScope.createEl("option", { value: "all", text: "All notes" });
    this.searchScope.createEl("option", { value: "table", text: "Tables" });
    this.searchScope.addEventListener("change", () => this.search(), { signal: this.events.signal });
    this.results = search.createDiv({ cls: "course-wiki-results", attr: { "aria-live": "polite" } });
    this.searchInput.addEventListener("input", () => {
      this.results.empty();
      window.clearTimeout(this.searchTimer);
      this.searchTimer = window.setTimeout(() => this.search(), 120);
    }, { signal: this.events.signal });
    root.createEl("h3", { text: "Course health" });
    this.courses = root.createDiv({ cls: "course-wiki-courses" });
    this.report = root.createDiv({ cls: "course-wiki-report", attr: { "aria-live": "polite" } });
    await this.refreshHealth();
  }

  async onClose() {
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

  private search() {
    const query = this.searchInput.value.trim();
    this.results.empty();
    if (!query) return;
    try {
      const role = this.searchScope.value === "table" ? "table" : undefined;
      const hits = this.owner.wiki.search({ query, role, limit: 12 });
      if (!hits.length) this.results.createEl("p", { text: "No matches" });
      for (const hit of hits) {
        const link = this.button(this.results, basename(hit.path), () => this.owner.jump(hit));
        link.addClass("course-wiki-hit");
        link.createSpan({ text: `${hit.course} · ${hit.role} · line ${hit.line_start}${hit.freshness === "stale" ? " · stale" : ""}` });
        link.createSpan({ text: hit.excerpt.replace(/\s+/g, " ") });
      }
    } catch (error) { this.results.createEl("p", { text: errorMessage(error) }); }
  }

  refreshHealth(affected?: ReadonlySet<string>) {
    if (!this.events || this.events.signal.aborted) return Promise.resolve();
    const url = this.owner.mcpUrl;
    if (this.toggle && this.restart) {
      this.status.setText(this.owner.mcpError || url || "MCP stopped");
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
      this.courses.empty();
      if (!health.length) this.courses.createEl("p", { text: "No courses indexed" });
      for (const item of health) {
        const card = this.courses.createDiv({ cls: "course-wiki-panel" });
        card.createEl("h4", { text: item.display_name });
        card.createDiv({ text: `${item.notes} notes · ${item.concept_pages} concepts` });
        card.createDiv({ text: `${item.uncovered_sources.length} uncovered · ${item.source_changed.length} source changes · ${item.page_edited.length} edited pages · ${item.broken_links.length} broken links` });
        const actions = card.createDiv({ cls: "course-wiki-actions" });
        this.button(actions, "Check wiki", () => this.owner.verify(item.course));
        const compiling = this.owner.compiling.has(item.course);
        const compile = this.button(actions, compiling ? "Compiling…" : "Compile changes", () => this.owner.compile(item.course));
        compile.disabled = compiling || !compilerReady(this.owner.settings.llm);
        if (!compiling && compile.disabled) compile.title = "Configure the LLM in Course Wiki settings";
      }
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
    const sections: [string, string[]][] = [
      ["Broken links", report.broken_links.map(link => `${link.source}:${link.line} · ${link.target}`)],
      ["Orphan concepts", report.orphan_pages], ["Pages with changed sources", report.source_changed], ["Manually edited pages", report.page_edited], ["Uncovered sources", report.uncovered_sources],
    ];
    for (const [title, paths] of sections) {
      const details = this.report.createEl("details");
      details.createEl("summary", { text: `${title} (${paths.length})` });
      if (paths.length) {
        const list = details.createEl("ul");
        for (const path of paths) list.createEl("li", { text: path });
      }
    }
  }
}
