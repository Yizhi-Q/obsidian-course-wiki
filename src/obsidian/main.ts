import { Editor, FileSystemAdapter, MarkdownView, Notice, parseLinktext, Platform, Plugin, TFile, TFolder, type WorkspaceLeaf } from "obsidian";
import { CourseWiki } from "../core/course-wiki.ts";
import { compilerReady, LlmCompiler } from "../core/llm-compiler.ts";
import type { SearchHit } from "../core/search-engine.ts";
import { hash } from "../core/bytes.ts";
import type { VaultChange } from "../core/vault-scanner.ts";
import { vaultPath } from "../core/vault-path.ts";
import type { HttpMcp } from "../mcp/http.ts";
import { errorMessage, Protocol } from "../mcp/protocol.ts";
import { bridgeRoot, mcpConfig, type McpConfigFormat } from "../mcp/config.ts";
import { defaults, WikiSettingTab, type WikiSettings } from "./settings.ts";
import { requestChat } from "./chat-request.ts";
import { loadHttpRuntime } from "./desktop-http.ts";
import { ObsidianVaultStore } from "./vault-store.ts";
import { Sidebar, sidebarType } from "./sidebar-view.ts";

export default class CourseWikiPlugin extends Plugin {
  declare settings: WikiSettings;
  private root?: string;
  private store!: ObsidianVaultStore;
  wiki!: CourseWiki;
  compiling = new Map<string, AbortController>();
  mcpError = "";
  private server?: HttpMcp;
  private status?: HTMLElement;
  private serverQueue = Promise.resolve();
  private refreshTimer?: number;
  private readonly changedPaths = new Map<string, VaultChange>();
  private readonly metadataPaths = new Set<string>();
  private refreshing?: Promise<void>;
  private healthQueue = Promise.resolve();
  private settingsQueue = Promise.resolve();
  private disposed = false;

  get desktopMcp() { return this.root !== undefined; }

  get mcpUrl() { return this.server?.url; }

  async onload() {
    const { vault, fileManager } = this.app;
    const adapter = vault.adapter;
    const data = await this.loadData() as Partial<WikiSettings> | null;
    if (this.disposed) return;
    this.settings = { ...defaults, ...data, llm: { ...defaults.llm, ...data?.llm } };
    if (Platform.isDesktopApp && adapter instanceof FileSystemAdapter) {
      this.root = adapter.getBasePath();
    }
    this.store = new ObsidianVaultStore(vault, fileManager);
    this.wiki = this.createWiki();
    if (this.desktopMcp) {
      const status = this.addStatusBarItem();
      this.status = status;
      status.addClass("course-wiki-status");
      status.setAttribute("role", "button");
      status.setAttribute("tabindex", "0");
      status.setAttribute("aria-label", "Open Course Wiki");
      this.registerDomEvent(status, "click", () => { void this.openSidebar(); });
      this.registerDomEvent(status, "keydown", event => {
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); void this.openSidebar(); }
      });
    }
    this.renderStatus();
    this.registerView(sidebarType, (leaf: WorkspaceLeaf) => new Sidebar(leaf, this));
    this.app.workspace.onLayoutReady(() => {
      if (this.disposed) return;
      const changed = (path: string, subtree: boolean, removed = false) => {
        this.changedPaths.delete(path);
        this.changedPaths.set(path, { path, subtree, removed });
        this.scheduleRefresh();
      };
      this.registerEvent(vault.on("create", file => changed(file.path, file instanceof TFolder)));
      this.registerEvent(vault.on("modify", file => changed(file.path, file instanceof TFolder)));
      this.registerEvent(vault.on("delete", file => changed(file.path, file instanceof TFolder, true)));
      this.registerEvent(vault.on("rename", (file, oldPath) => {
        changed(oldPath, file instanceof TFolder, true);
        changed(file.path, file instanceof TFolder);
      }));
      this.registerEvent(this.app.metadataCache.on("resolve", file => this.metadataPaths.add(file.path)));
      this.registerEvent(this.app.metadataCache.on("resolved", () => {
        if (this.metadataPaths.size) this.scheduleRefresh();
      }));
    });
    this.addSettingTab(new WikiSettingTab(this.app, this));
    this.addCommand({ id: "open-sidebar", name: "Open sidebar", callback: () => { void this.openSidebar(); } });
    this.addCommand({ id: "rebuild-index", name: "Rebuild index", callback: () => { void this.rebuild(); } });
    if (this.desktopMcp) {
      this.addCommand({ id: "toggle-mcp", name: "Start or stop MCP server", callback: () => { void this.toggleServer(); } });
    }
    this.addCommand({ id: "verify-current-course", name: "Check wiki for current course", checkCallback: checking => {
      const course = this.activeCourse();
      if (course && !checking) void this.verify(course);
      return Boolean(course);
    } });
    this.addCommand({ id: "compile-current-course", name: "Compile wiki for current course", checkCallback: checking => {
      const course = this.activeCourse();
      const available = Boolean(course && compilerReady(this.settings.llm));
      if (available && !checking) void this.compile(course!);
      return available;
    } });
    await this.rebuild(false);
    if (this.desktopMcp && this.settings.mcpEnabled && !this.disposed) await this.restartServer();
  }

  onunload() {
    this.disposed = true;
    for (const controller of this.compiling.values()) controller.abort();
    window.clearTimeout(this.refreshTimer);
    void this.serverQueue.then(() => this.server?.stop()).catch(console.error);
  }

  private createWiki() {
    const cache = this.app.metadataCache;
    return new CourseWiki(this.store, this.settings.exclusions, {
      destination: (link, source) => cache.getFirstLinkpathDest(link.target, source)?.path,
      outgoing: source => {
        const file = this.app.vault.getAbstractFileByPath(source);
        const references = file instanceof TFile ? cache.getFileCache(file) : null;
        if (!references) return [];
        return [references.links ?? [], references.embeds ?? []].flatMap((items, index) => items.map(item => {
          const { path, subpath } = parseLinktext(item.link);
          const anchor = subpath.slice(1);
          return {
            target: vaultPath(path),
            heading: anchor && !anchor.startsWith("^") ? anchor : undefined,
            block: anchor.startsWith("^") ? anchor.slice(1) : undefined,
            line: item.position.start.line + 1,
            alias: item.displayText,
            embed: index === 1,
          };
        }));
      },
    }, this.app.vault.configDir, this.settings.courseFolders);
  }

  private activeCourse() {
    const path = this.app.workspace.getActiveFile()?.path;
    return path ? this.wiki.activeCourse(path) : undefined;
  }

  async applySettings(change?: "index" | "http") {
    const saved = JSON.parse(JSON.stringify(this.settings)) as WikiSettings;
    this.settingsQueue = this.settingsQueue.then(async () => {
      if (this.disposed) return;
      await this.saveData(saved);
      if (change === "index") {
        this.wiki = this.createWiki();
        await this.rebuild(false);
      }
      if (this.desktopMcp && (change === "http" || (change === "index" && this.settings.mcpEnabled))) await this.restartServer();
      this.updateSidebars(change === "index" ? undefined : new Set());
    }).catch(error => { new Notice(`Course Wiki: ${errorMessage(error)}`); });
    await this.settingsQueue;
  }

  restartServer() {
    this.serverQueue = this.serverQueue.then(() => this.updateServer());
    return this.serverQueue;
  }

  private async updateServer() {
    const root = this.root;
    if (!Platform.isDesktopApp || !root || this.disposed) return;
    const predecessor = this.server;
    this.mcpError = "";
    try {
      await predecessor?.stop();
      if (this.disposed) return;
      this.server = undefined;
      if (Platform.isDesktop && this.settings.mcpEnabled) {
        const { HttpMcp } = await import("../mcp/http.ts");
        const runtime = await loadHttpRuntime();
        if (this.disposed) return;
        const vaultHash = hash(bridgeRoot(root, Platform.isWin));
        const successor = new HttpMcp(new Protocol(this.wiki, () => this.settings.allowMcpWrite), vaultHash, runtime);
        this.server = successor;
        await successor.start(this.settings.port, this.settings.token);
        if (this.disposed) await successor.stop();
      }
    } catch (error) {
      if (!this.disposed) {
        this.mcpError = errorMessage(error);
        new Notice(this.mcpError);
      }
    }
    this.renderStatus();
    this.updateSidebars(new Set());
  }

  async toggleServer() {
    if (!this.desktopMcp) return;
    this.settings.mcpEnabled = !this.mcpUrl;
    await this.applySettings("http");
  }

  private renderStatus() {
    this.status?.setText(this.mcpUrl ? `Wiki MCP :${this.settings.port}` : "Wiki MCP stopped");
  }

  async rebuild(notify = true) {
    try {
      await this.wiki.refresh();
      this.updateSidebars();
      if (notify) new Notice("Course Wiki index refreshed");
    } catch (error) { new Notice(`Course Wiki indexing failed: ${errorMessage(error)}`); }
  }

  private scheduleRefresh() {
    window.clearTimeout(this.refreshTimer);
    this.refreshTimer = window.setTimeout(() => { void this.flushChanges(); }, 220);
  }

  private flushChanges() {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.consumeChanges().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private async consumeChanges() {
    const affected = new Set<string>();
    while (!this.disposed && (this.changedPaths.size || this.metadataPaths.size)) {
      const wiki = this.wiki;
      const changes = [...this.changedPaths.values()];
      const metadata = [...this.metadataPaths];
      this.changedPaths.clear();
      this.metadataPaths.clear();
      try {
        if (changes.length) {
          for (const course of await wiki.refreshPaths(changes)) affected.add(course);
        }
        for (const course of wiki.refreshLinks(metadata)) affected.add(course);
      } catch (error) {
        new Notice(`Course Wiki indexing failed: ${errorMessage(error)}`);
      }
    }
    if (!this.disposed) this.updateSidebars(affected);
  }

  queueHealth<T>(check: () => Promise<T>) {
    const result = this.healthQueue.then(check);
    this.healthQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  updateSidebars(affected?: ReadonlySet<string>) {
    for (const leaf of this.app.workspace.getLeavesOfType(sidebarType)) {
      if (leaf.view instanceof Sidebar) void leaf.view.refreshHealth(affected);
    }
  }

  async openSidebar() {
    let leaf = this.app.workspace.getLeavesOfType(sidebarType)[0];
    if (!leaf) {
      const right = this.app.workspace.getRightLeaf(false);
      if (!right) return;
      leaf = right;
      await leaf.setViewState({ type: sidebarType, active: true });
    }
    await this.app.workspace.revealLeaf(leaf);
  }

  formatConfig(kind: "stdio" | "http", format: McpConfigFormat = "json") {
    if (!this.root) return undefined;
    return mcpConfig(this.settings, this.root, kind, format, this.app.vault.configDir);
  }

  async jump(hit: SearchHit) {
    const file = this.app.vault.getAbstractFileByPath(hit.path);
    if (!(file instanceof TFile)) { new Notice("Source note has moved or been deleted"); return; }
    try {
      const leaf = this.app.workspace.getMostRecentLeaf(this.app.workspace.rootSplit) ?? this.app.workspace.getLeaf("tab");
      await leaf.openFile(file, { active: true, state: { mode: "source" }, eState: { line: hit.line_start - 1 } });
      if (leaf.view instanceof MarkdownView) {
        const editor: Editor | undefined = leaf.view.editor;
        if (editor) {
          const from = { line: Math.min(hit.line_start - 1, editor.lastLine()), ch: 0 };
          const last = Math.min(hit.line_end - 1, editor.lastLine());
          editor.setSelection(from, { line: last, ch: editor.getLine(last).length });
          editor.scrollIntoView({ from, to: from }, true);
        }
      }
    } catch (error) { new Notice(`Could not open source: ${errorMessage(error)}`); }
  }

  async verify(course: string) {
    try {
      await this.flushChanges();
      const report = await this.wiki.verify(course);
      await this.openSidebar();
      for (const leaf of this.app.workspace.getLeavesOfType(sidebarType)) {
        if (leaf.view instanceof Sidebar) leaf.view.showReport(report);
      }
    } catch (error) { new Notice(`Course Wiki check failed: ${errorMessage(error)}`); }
  }

  async compile(course: string) {
    if (this.compiling.has(course)) return;
    if (!compilerReady(this.settings.llm)) { new Notice("Configure the Course Wiki LLM endpoint, key and model"); return; }
    const controller = new AbortController();
    this.compiling.set(course, controller);
    const progress = new Notice(`Compiling ${course}…`, 0);
    this.updateSidebars(new Set());
    try {
      await this.flushChanges();
      const compiler = new LlmCompiler(this.wiki, { ...this.settings.llm }, requestChat);
      const result = await compiler.compile(course, path => progress.setMessage(`Compiling ${path}…`), controller.signal);
      new Notice(`Course Wiki: ${result.compiled.length} compiled, ${result.removed.length} removed, ${result.failed.length} failed. See Coverage.md.`);
    } catch (error) {
      if (!controller.signal.aborted) new Notice(`Course Wiki compilation failed: ${errorMessage(error)}`);
    } finally {
      progress.hide();
      this.compiling.delete(course);
      this.updateSidebars(new Set([course]));
    }
  }
}
