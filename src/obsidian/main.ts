import { SharedContext } from "./context.ts";
import { previewContext } from "./context-preview.ts";
import { Editor, FileSystemAdapter, MarkdownView, Notice, parseLinktext, Platform, Plugin, TFile, TFolder, type WorkspaceLeaf } from "obsidian";
import { CourseWiki } from "../core/course-wiki.ts";
import { compilerReady, compilerSetupIssues, LlmCompiler } from "../core/llm-compiler.ts";
import type { StoredScope } from "../core/citation-scope.ts";
import type { CitationLocation, SearchInput } from "../core/search-engine.ts";
import { hash } from "../core/bytes.ts";
import { courseDisplayName, type VaultChange } from "../core/vault-scanner.ts";
import { vaultPath } from "../core/vault-path.ts";
import type { HttpMcp } from "../mcp/http.ts";
import { errorMessage, Protocol, type ToolActivity } from "../mcp/protocol.ts";
import { bridgeRoot, mcpConfig, type McpConfigFormat } from "../mcp/config.ts";
import { defaults, WikiSettingTab, type WikiSettings } from "./settings.ts";
import { requestChat } from "./chat-request.ts";
import { loadHttpRuntime } from "./desktop-http.ts";
import { ObsidianVaultStore } from "./vault-store.ts";
import { Sidebar, sidebarType } from "./sidebar-view.ts";
import { EvidenceGraphView, graphType } from "./graph-view.ts";
import type { GraphFilter, VerifySnapshot } from "../core/evidence-graph.ts";
import { testMcp } from "../mcp/self-test.ts";

export default class CourseWikiPlugin extends Plugin {
  declare settings: WikiSettings;
  private root?: string;
  private store!: ObsidianVaultStore;
  wiki!: CourseWiki;
  compiling = new Map<string, AbortController>();
  mcpError = "";
  readonly activity: ToolActivity[] = [];
  private server?: HttpMcp;
  private status?: HTMLElement;
  private serverQueue = Promise.resolve();
  private noteQueue = Promise.resolve();
  private refreshTimer?: number;
  private readonly changedPaths = new Map<string, VaultChange>();
  private readonly metadataPaths = new Set<string>();
  private readonly graphSnapshots = new Map<string, { wiki: CourseWiki; snapshot: VerifySnapshot }>();
  private refreshing?: Promise<void>;
  private healthQueue = Promise.resolve();
  private settingsQueue = Promise.resolve();
  private disposed = false;
  private readonly shared = new SharedContext(() => this.renderStatus());
  private preview?: ReturnType<typeof previewContext>;

  private resetSharing() {
    this.preview?.close();
    this.preview = undefined;
    this.shared.clear();
  }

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
      status.setAttribute("aria-label", "Open Evidence Wiki MCP");
      this.registerDomEvent(status, "click", () => { void this.openSidebar(); });
      this.registerDomEvent(status, "keydown", event => {
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); void this.openSidebar(); }
      });
    }
    this.renderStatus();
    this.registerView(sidebarType, (leaf: WorkspaceLeaf) => new Sidebar(leaf, this));
    this.registerView(graphType, (leaf: WorkspaceLeaf) => new EvidenceGraphView(leaf, this));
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
      this.registerEvent(this.app.workspace.on("file-open", () => {
        for (const leaf of this.app.workspace.getLeavesOfType(sidebarType)) {
          if (leaf.view instanceof Sidebar) leaf.view.followActiveCourse();
        }
      }));
    });
    this.addSettingTab(new WikiSettingTab(this.app, this));
    this.addCommand({ id: "open-sidebar", name: "Open sidebar", callback: () => { void this.openSidebar(); } });
    this.addCommand({ id: "focus-course-search", name: "Focus indexed note search", callback: () => {
      void this.openSidebar().then(view => view?.focusSearch()).catch(error => new Notice(errorMessage(error)));
    } });
    this.addCommand({ id: "rebuild-index", name: "Rebuild index", callback: () => { void this.rebuild(); } });
    if (this.desktopMcp) {
      for (const scope of ["selection", "heading", "note"] as const) {
        this.addCommand({
          id: "share-" + scope,
          name: "Preview and share current " + scope,
          editorCallback: (editor, view) => {
            this.preview?.close();
            if (!view.file) return;
            const modal = previewContext(this, this.shared, editor, view.file.path, scope);
            this.preview = modal;
            if (modal) modal.onClose = () => {
              modal.contentEl.empty();
              if (this.preview === modal) this.preview = undefined;
            };
          },
        });
      }
      this.addCommand({ id: "revoke-context", name: "Revoke shared context", callback: () => {
        this.resetSharing();
        new Notice("No editor context is shared.");
      } });
      this.addCommand({ id: "toggle-mcp", name: "Start or stop MCP server", callback: () => { void this.toggleServer(); } });
    }
    this.addCommand({ id: "verify-current-course", name: "Check wiki for current folder", checkCallback: checking => {
      const course = this.activeCourse();
      if (course && !checking) void this.verify(course);
      return Boolean(course);
    } });
    this.addCommand({ id: "open-evidence-graph", name: "Open evidence graph for current folder", checkCallback: checking => {
      const course = this.activeCourse();
      if (course && !checking) void this.openEvidenceGraph(course);
      return Boolean(course);
    } });
    this.addCommand({ id: "compile-current-course", name: "Compile wiki for current folder", checkCallback: checking => {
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
    this.resetSharing();
    this.activity.length = 0;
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

  activeCourse() {
    const path = this.app.workspace.getActiveFile()?.path;
    return path ? this.wiki.activeCourse(path) : undefined;
  }

  async applySettings(change?: "index" | "http") {
    if (change) this.resetSharing();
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
    }).catch(error => { new Notice(`Evidence Wiki MCP: ${errorMessage(error)}`); });
    await this.settingsQueue;
  }

  restartServer() {
    this.serverQueue = this.serverQueue.then(() => this.updateServer());
    return this.serverQueue;
  }

  private async updateServer() {
    const root = this.root;
    if (!Platform.isDesktopApp || !root || this.disposed) return;
    this.resetSharing();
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
        const protocol = new Protocol(this.wiki, () => this.settings.allowMcpWrite, entry => {
          if (this.disposed) return;
          this.activity.unshift(entry);
          if (this.activity.length > 20) this.activity.pop();
          for (const leaf of this.app.workspace.getLeavesOfType(sidebarType)) {
            if (leaf.view instanceof Sidebar) leaf.view.refreshActivity();
          }
        }, () => Promise.resolve(this.shared.take(path => !this.disposed &&
          Boolean(this.app.vault.getFileByPath(path) && this.wiki.activeCourse(path)))));
        const successor = new HttpMcp(protocol, vaultHash, runtime);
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
    if (!this.status) return;
    const online = Boolean(this.mcpUrl);
    this.status.toggleClass("is-online", online);
    this.status.toggleClass("is-stopped", !online);
    this.status.setText(online ? `Evidence MCP :${this.settings.port}${this.shared.active ? " · Context shared" : ""}` : "Evidence MCP stopped");
  }

  async rebuild(notify = true) {
    try {
      await this.wiki.refresh();
      this.updateSidebars();
      if (notify) new Notice("Evidence Wiki MCP index refreshed");
    } catch (error) { new Notice(`Evidence Wiki MCP indexing failed: ${errorMessage(error)}`); }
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
        new Notice(`Evidence Wiki MCP indexing failed: ${errorMessage(error)}`);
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
    if (!affected) this.graphSnapshots.clear();
    else for (const course of affected) this.graphSnapshots.delete(course);
    for (const leaf of this.app.workspace.getLeavesOfType(sidebarType)) {
      if (leaf.view instanceof Sidebar) void leaf.view.refreshHealth(affected);
    }
    for (const leaf of this.app.workspace.getLeavesOfType(graphType)) {
      if (leaf.view instanceof EvidenceGraphView) void leaf.view.refreshIfAffected(affected);
    }
  }

  async getGraphSnapshot(course: string, useCached = true) {
    await this.flushChanges();
    const wiki = this.wiki;
    const cached = useCached ? this.graphSnapshots.get(course) : undefined;
    if (cached && cached.wiki === wiki) return cached.snapshot;
    const snapshot = await wiki.verifyWithGraph(course);
    if (this.wiki === wiki) this.graphSnapshots.set(course, { wiki, snapshot });
    return snapshot;
  }

  async refreshCitationState(course: string) {
    await this.flushChanges();
    const wiki = this.wiki;
    const affected = await wiki.refreshCitationState(course);
    if (wiki === this.wiki) this.updateSidebars(affected);
  }

  async openEvidenceGraph(course: string, options?: { filter?: GraphFilter; focus?: string; useCached?: boolean }) {
    try {
      const snapshot = await this.getGraphSnapshot(course, options?.useCached ?? true);
      let leaf = this.app.workspace.getLeavesOfType(graphType)[0];
      if (!leaf) {
        leaf = this.app.workspace.getLeaf("tab");
        await leaf.setViewState({ type: graphType, active: true });
      }
      await this.app.workspace.revealLeaf(leaf);
      if (leaf.view instanceof EvidenceGraphView) leaf.view.showSnapshot(snapshot, options);
      this.app.workspace.setActiveLeaf(leaf, { focus: true });
      return leaf.view instanceof EvidenceGraphView ? leaf.view : undefined;
    } catch (error) {
      new Notice(`Could not open evidence graph: ${errorMessage(error)}`);
      return undefined;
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
    return leaf.view instanceof Sidebar ? leaf.view : undefined;
  }

  openSettings() {
    const { setting } = this.app as typeof this.app & { setting?: { open(): void; openTabById(id: string): void } };
    if (!setting) { new Notice(`Open settings and select ${this.manifest.name}`); return; }
    setting.open();
    setting.openTabById(this.manifest.id);
  }

  formatConfig(kind: "stdio" | "http", format: McpConfigFormat = "json") {
    if (!this.root) return undefined;
    return mcpConfig(this.settings, this.root, kind, format, this.app.vault.configDir);
  }

  async testMcp() {
    const { root, mcpUrl } = this;
    if (!Platform.isDesktop || !root || !mcpUrl) throw new Error("Local MCP server is stopped. Click Start MCP in the sidebar or enable HTTP server in Settings → Evidence Wiki MCP → MCP server.");
    const vaultHash = hash(bridgeRoot(root, Platform.isWin));
    const runtime = await loadHttpRuntime();
    return testMcp(mcpUrl, vaultHash, runtime.probeRequest(mcpUrl, this.settings.token));
  }

  async jump(path: string, location: CitationLocation, search?: SearchInput, storedScope?: StoredScope, newTab = false) {
    const wiki = this.wiki;
    const current = await wiki.scanner.readFile(path);
    if (!current) { new Notice("Source note has moved or been deleted"); return; }
    if (hash(current) !== location.content_hash) {
      const affected = await wiki.refreshPaths([{ path }]);
      if (wiki !== this.wiki) { new Notice("Indexing settings changed. Search again."); return; }
      this.updateSidebars(affected);
      if (storedScope) {
        const resolved = wiki.resolveScopedLocation(path, storedScope);
        if (resolved.location) {
          location = resolved.location;
          new Notice("Source changed. Opened the updated citation target.");
        } else {
          new Notice(resolved.reason === "anchor_ambiguous"
            ? "Source changed and the cited heading or table is now ambiguous. Refresh and choose the target manually."
            : "Source changed and the cited heading or table is no longer present. Refresh and update the citation.");
          return;
        }
      } else {
        if (!search && location.table_index !== undefined) {
          new Notice("The note changed. Choose a table from the refreshed list.");
          return;
        }
        if (!search && location.heading && !location.block && wiki.hasDuplicateHeading(path, location.heading)) {
          new Notice("The note changed and the heading is ambiguous. Refresh and choose the target manually.");
          return;
        }
        const hits = search ? wiki.search({ ...search, path, limit: 100 }) : undefined;
        const next = hits ? hits.find(hit => hit.heading === location.heading) ?? hits[0] : wiki.sourceLocation(path, location.heading, location.block);
        if (!next) { new Notice("The note changed and the match is no longer available. Search again."); return; }
        location = next;
        new Notice("Source changed. Opened the latest indexed location.");
      }
    }
    await this.openNote(path, location.line_start, location.line_end, newTab);
  }

  openNote(path: string, start?: number, end = start, newTab = false) {
    this.noteQueue = this.noteQueue.then(async () => {
      if (this.disposed) return;
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) { new Notice("Source note has moved or been deleted"); return; }
      const recent = this.app.workspace.getMostRecentLeaf(this.app.workspace.rootSplit);
      const leaf = !newTab && recent && recent.view.getViewType() !== graphType ? recent : this.app.workspace.getLeaf("tab");
      // Selecting a table in Live Preview can make Obsidian reformat and save it.
      await leaf.openFile(file, start === undefined ? { active: true } :
        { active: true, state: { mode: "source", source: true }, eState: { line: start - 1 } });
      if (start !== undefined && leaf.view instanceof MarkdownView) {
        const editor: Editor | undefined = leaf.view.editor;
        if (editor) {
          const from = { line: Math.min(start - 1, editor.lastLine()), ch: 0 };
          const last = Math.min((end ?? start) - 1, editor.lastLine());
          editor.setSelection(from, { line: last, ch: editor.getLine(last).length });
          editor.scrollIntoView({ from, to: from }, true);
        }
      }
    }).catch(error => { new Notice(`Could not open source: ${errorMessage(error)}`); });
    return this.noteQueue;
  }

  async verify(course: string) {
    try {
      await this.refreshCitationState(course);
      const snapshot = await this.getGraphSnapshot(course, false);
      await this.openSidebar();
      for (const leaf of this.app.workspace.getLeavesOfType(sidebarType)) {
        if (leaf.view instanceof Sidebar) leaf.view.showReport(snapshot.report);
      }
    } catch (error) { new Notice(`Evidence Wiki MCP check failed: ${errorMessage(error)}`); }
  }

  async compile(course: string) {
    if (this.compiling.has(course)) return;
    const issues = compilerSetupIssues(this.settings.llm);
    if (issues.length) {
      new Notice(`Built-in compilation needs ${issues.join(", ")} in Settings → Optional LLM compiler (not needed if you compile via an MCP assistant).`, 7000);
      this.openSettings();
      return;
    }
    const controller = new AbortController();
    this.compiling.set(course, controller);
    const progress = new Notice(`Compiling ${courseDisplayName(course)}…`, 0);
    this.updateSidebars(new Set());
    try {
      await this.flushChanges();
      const compiler = new LlmCompiler(this.wiki, { ...this.settings.llm }, requestChat);
      const result = await compiler.compile(course, path => progress.setMessage(`Compiling ${path}…`), controller.signal);
      new Notice(`Evidence Wiki MCP: ${result.compiled.length} compiled, ${result.removed.length} removed, ${result.failed.length} failed. See Coverage.md.`);
    } catch (error) {
      if (!controller.signal.aborted) new Notice(`Evidence Wiki MCP compilation failed: ${errorMessage(error)}`);
    } finally {
      progress.hide();
      this.compiling.delete(course);
      this.updateSidebars(new Set([course]));
    }
  }
}
