import { Editor, FileSystemAdapter, MarkdownView, Notice, parseLinktext, Platform, Plugin, TFile, type WorkspaceLeaf } from "obsidian";
import { CourseWiki } from "../core/course-wiki.ts";
import { compilerReady, LlmCompiler } from "../core/llm-compiler.ts";
import type { SearchHit } from "../core/search-engine.ts";
import { hash } from "../core/bytes.ts";
import { vaultPath } from "../core/vault-path.ts";
import type { VaultStore } from "../core/vault-store.ts";
import type { HttpMcp } from "../mcp/http.ts";
import type { NodeVaultStore } from "../node/vault-store.ts";
import { errorMessage, Protocol } from "../mcp/protocol.ts";
import { mcpConfig } from "../mcp/config.ts";
import { defaults, WikiSettingTab, type WikiSettings } from "./settings.ts";
import { requestChat } from "./chat-request.ts";
import { ObsidianVaultStore } from "./vault-store.ts";
import { Sidebar, sidebarType } from "./sidebar-view.ts";

export default class CourseWikiPlugin extends Plugin {
  declare settings: WikiSettings;
  private root?: string;
  private store!: VaultStore;
  private desktopStore?: NodeVaultStore;
  private desktopRootKey?: (root: string) => string;
  wiki!: CourseWiki;
  compiling = new Map<string, AbortController>();
  mcpError = "";
  private server?: HttpMcp;
  private status?: HTMLElement;
  private serverQueue = Promise.resolve();
  private refreshTimer?: number;
  private settingsQueue = Promise.resolve();
  private disposed = false;

  get desktopMcp() { return this.desktopStore !== undefined; }

  get mcpUrl() { return this.server?.url; }

  async onload() {
    const { vault } = this.app;
    const adapter = vault.adapter;
    const data = await this.loadData() as Partial<WikiSettings> | null;
    if (this.disposed) return;
    this.settings = { ...defaults, ...data, llm: { ...defaults.llm, ...data?.llm } };
    if (Platform.isDesktopApp && adapter instanceof FileSystemAdapter) {
      const { NodeVaultStore, bridgeRoot } = await import("../node/vault-store.ts");
      if (this.disposed) return;
      this.root = adapter.getBasePath();
      this.desktopStore = new NodeVaultStore(this.root, vault.getName());
      this.desktopRootKey = bridgeRoot;
    }
    this.store = this.desktopStore ?? new ObsidianVaultStore(vault);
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
    const changed = () => {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = window.setTimeout(() => { void this.rebuild(false); }, 220);
    };
    this.app.workspace.onLayoutReady(() => {
      if (this.disposed) return;
      this.registerEvent(this.app.vault.on("create", changed));
      this.registerEvent(this.app.vault.on("modify", changed));
      this.registerEvent(this.app.vault.on("delete", changed));
      this.registerEvent(this.app.vault.on("rename", changed));
      this.registerEvent(this.app.metadataCache.on("resolved", changed));
      changed();
    });
    this.addSettingTab(new WikiSettingTab(this.app, this));
    this.addCommand({ id: "open-sidebar", name: "Open sidebar", callback: () => { void this.openSidebar(); } });
    this.addCommand({ id: "rebuild-index", name: "Rebuild index", callback: () => { void this.rebuild(); } });
    if (this.desktopMcp) {
      this.addCommand({ id: "toggle-mcp", name: "Start or stop MCP server", callback: () => { void this.toggleServer(); } });
      for (const kind of ["stdio", "http"] as const) {
        this.addCommand({ id: `copy-${kind}-config`, name: `Copy MCP ${kind === "http" ? "HTTP" : "stdio"} configuration`, callback: () => { void this.copyConfig(kind); } });
      }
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
    });
  }

  private activeCourse() {
    const path = this.app.workspace.getActiveFile()?.path;
    const course = path?.split("/")[0];
    return this.wiki.list().find(item => item.course === course)?.course;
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
      this.updateSidebars();
    }).catch(error => { new Notice(`Course Wiki: ${errorMessage(error)}`); });
    await this.settingsQueue;
  }

  restartServer() {
    this.serverQueue = this.serverQueue.then(() => this.updateServer());
    return this.serverQueue;
  }

  private async updateServer() {
    const store = this.desktopStore;
    if (!Platform.isDesktopApp || !store || !this.desktopRootKey || this.disposed) return;
    const predecessor = this.server;
    this.mcpError = "";
    try {
      await predecessor?.stop();
      if (this.disposed) return;
      this.server = undefined;
      if (this.settings.mcpEnabled) {
        const { HttpMcp } = await import("../mcp/http.ts");
        const rootKey = this.desktopRootKey(await store.canonicalRoot());
        if (this.disposed) return;
        const successor = new HttpMcp(new Protocol(this.wiki, () => this.settings.allowMcpWrite), hash(rootKey));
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
    this.updateSidebars();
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

  updateSidebars() {
    for (const leaf of this.app.workspace.getLeavesOfType(sidebarType)) {
      if (leaf.view instanceof Sidebar) void leaf.view.refreshHealth();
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

  async copyConfig(kind: "stdio" | "http", format: "json" | "codex" = "json") {
    if (!this.root) return;
    try {
      await navigator.clipboard.writeText(mcpConfig(this.settings, this.root, kind, format));
      new Notice("Course Wiki MCP configuration copied");
    } catch (error) { new Notice(`Could not copy configuration: ${errorMessage(error)}`); }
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
      await this.wiki.refresh();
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
    this.updateSidebars();
    try {
      const compiler = new LlmCompiler(this.wiki, { ...this.settings.llm }, requestChat);
      const result = await compiler.compile(course, path => progress.setMessage(`Compiling ${path}…`), controller.signal);
      new Notice(`Course Wiki: ${result.compiled.length} compiled, ${result.removed.length} removed, ${result.failed.length} failed. See Coverage.md.`);
    } catch (error) {
      if (!controller.signal.aborted) new Notice(`Course Wiki compilation failed: ${errorMessage(error)}`);
    } finally {
      progress.hide();
      this.compiling.delete(course);
      this.updateSidebars();
    }
  }
}
