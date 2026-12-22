import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { hash } from "../src/core/bytes.ts";
import { CourseWiki } from "../src/core/course-wiki.ts";
import { decodeEvidence } from "../src/core/evidence-reader.ts";
import { defaultPort, mcpConfig } from "../src/mcp/config.ts";
import { readHttpJson, requestHttp } from "../cli/http-client.mts";
import { NodeVaultStore } from "../cli/vault-store.mts";
import type CourseWikiPlugin from "../src/obsidian/main.ts";
import { captureContext } from "../src/obsidian/context.ts";
import { fixture, lab, lecture, original } from "./fixture.ts";

void test("context capture preserves note and selection text with 1-based inclusive source lines", () => {
  const source = "First\r\n例🧪 Alpha\rNext line\nLast";
  const from = { line: 1, ch: 1 };
  const to = { line: 2, ch: 4 };
  assert.deepEqual(captureContext(source, "note", from, to), {
    scope: "note", text: "First\n例🧪 Alpha\nNext line\nLast", line_start: 1, line_end: 4, truncated: false,
  });
  assert.deepEqual(captureContext(source, "selection", from, to), {
    scope: "selection", text: "🧪 Alpha\nNext", line_start: 2, line_end: 3, truncated: false,
  });
  assert.deepEqual(captureContext(source, "selection", { line: 1, ch: 4 }, { line: 1, ch: 9 }), {
    scope: "selection", text: "Alpha", line_start: 2, line_end: 2, truncated: false,
  });
  assert.deepEqual(captureContext(source, "selection", from, { line: 2, ch: 0 }), {
    scope: "selection", text: "🧪 Alpha\n", line_start: 2, line_end: 2, truncated: false,
  });
  assert.equal(captureContext(source, "selection", from, from), undefined);
  assert.equal(captureContext(source, "selection", to, from), undefined);
  assert.equal(captureContext(source, "selection", from, { line: 4, ch: 0 }), undefined);
  assert.equal(captureContext(" \n\t", "note", { line: 0, ch: 0 }, { line: 1, ch: 1 }), undefined);
});

void test("heading context uses the innermost Markdown section at the start of the selection", () => {
  const source = ["Introduction", "# Parent", "Parent body", "## Child", "```md", "# Example", "```", "Child body", "## Sibling", "Sibling body"].join("\n");
  const to = { line: 9, ch: 3 };
  assert.deepEqual(captureContext(source, "heading", { line: 5, ch: 2 }, to), {
    scope: "heading", text: "## Child\n```md\n# Example\n```\nChild body", line_start: 4, line_end: 8, truncated: false,
  });
  assert.equal(captureContext(source, "heading", { line: 0, ch: 0 }, to), undefined);
});

void test("quoted heading context stops at the end of its block and cannot be captured from outside", () => {
  const quoted = "> ## Quoted\n> Quoted body\n>> Nested quote";
  const source = `${quoted}\n\nOutside paragraph\n\n> Separate quote`;
  const inside = { line: 1, ch: 2 };
  const outside = { line: 4, ch: 0 };
  assert.deepEqual(captureContext(source, "heading", inside, outside), {
    scope: "heading", text: quoted, line_start: 1, line_end: 3, truncated: false,
  });
  assert.equal(captureContext(source, "heading", outside, outside), undefined);
  const separateQuote = { line: 6, ch: 2 };
  assert.equal(captureContext(source, "heading", separateQuote, separateQuote), undefined);
});

void test("context capture caps text at 8000 characters and reports the last captured line", () => {
  const cursor = { line: 0, ch: 0 };
  const exact = "x".repeat(8000);
  assert.deepEqual(captureContext(exact, "note", cursor, cursor), {
    scope: "note", text: exact, line_start: 1, line_end: 1, truncated: false,
  });

  const continuation = "x".repeat(7993);
  const source = `Before\nstart\n${continuation}🧪\nAfter`;
  assert.deepEqual(captureContext(source, "selection", { line: 1, ch: 0 }, { line: 3, ch: 5 }), {
    scope: "selection", text: `start\n${continuation}`, line_start: 2, line_end: 3, truncated: true,
  });
});

void test("CRLF and Windows paths keep exact lines, table bytes, links and evidence consistent", async t => {
  const data = await fixture();
  t.after(data.close);
  const crlf = original.replaceAll("\n", "\r\n");
  await data.write(lecture, crlf);
  const nodeHash = createHash("sha256").update(crlf).digest("hex");
  assert.equal(hash(crlf), nodeHash);
  assert.equal(hash(await readFile(join(data.root, lecture))), nodeHash);
  assert.equal(hash(new Uint8Array([0, 255, 128, 192])), createHash("sha256").update(new Uint8Array([0, 255, 128, 192])).digest("hex"));
  const wiki = new CourseWiki(new NodeVaultStore(data.root));
  await wiki.refresh();
  const query = "# Vision\r\nCNN使用卷积";
  const exact = wiki.search({ query, mode: "exact" })[0];
  assert.equal(exact.content_hash, nodeHash);
  assert.deepEqual([exact.line_start, exact.line_end, exact.excerpt], [7, 8, "# Vision\nCNN使用卷积"]);
  assert.equal(exact.path, lecture);
  assert.equal(new URL(exact.obsidian_uri).searchParams.get("file"), lecture);
  assert.equal(decodeEvidence(exact.evidence_id).path, lecture);
  const backslashes = lecture.replaceAll("/", "\\");
  assert.equal(exact.evidence_id, Buffer.from(JSON.stringify([lecture, nodeHash, 7, 8, null])).toString("base64url"));
  assert.equal(decodeEvidence(Buffer.from(JSON.stringify([backslashes, nodeHash, 7, 8, null])).toString("base64url")).path, lecture);
  const evidence = await wiki.reader.read({ evidence_id: exact.evidence_id, path: backslashes });
  assert.ok("text" in evidence && evidence.text === "# Vision\nCNN使用卷积，ViT uses attention.");
  const row = wiki.search({ query: "| Swin | 98 | best |\r\n| CNN", role: "table", mode: "exact" })[0];
  assert.deepEqual([row.line_start, row.line_end], [15, 16]);
  const table = await wiki.reader.table({ evidence_id: row.evidence_id });
  assert.ok("markdown" in table);
  assert.equal(table.markdown, original.split("\n").slice(11, 16).join("\n"));
  assert.deepEqual(table.rows[0], ["ViT", "96", "$a \\| b$"]);
  const written = await wiki.writePage("DEMO101", "Nested\\Concept.md",
    "# Concept\r\n[[DEMO101\\Lab 10#Experiments|lab]]\r\n", [backslashes]);
  assert.equal(written.path, "DEMO101/Wiki/Nested/Concept.md");
  assert.equal(await readFile(join(data.root, written.path), "utf8"), "# Concept\r\n[[DEMO101/Lab 10#Experiments|lab]]\r\n");
  assert.equal((await wiki.related(written.path.replaceAll("/", "\\"))).outgoing[0].path, lab);
  const statePath = join(data.root, "DEMO101/Wiki/.wiki_state.json");
  const state = await readFile(statePath, "utf8");
  assert.ok(!state.includes("\\"));
  await data.write("DEMO101/Wiki/.wiki_state.json", state
    .replaceAll(JSON.stringify(written.path), JSON.stringify(written.path.replaceAll("/", "\\")))
    .replaceAll(JSON.stringify(lecture), JSON.stringify(backslashes)));
  assert.deepEqual((await wiki.scanner.readState("DEMO101")).pages[written.path].sources, { [lecture]: nodeHash });
  await wiki.writePage("DEMO101", "Nested/Concept.md", "# Updated", [backslashes]);
  assert.ok(!(await readFile(statePath, "utf8")).includes("\\"));
  for (const path of ["..\\Source.md", "Nested\\..\\..\\Source.md", "\\\\server\\share\\Source.md", "C:Source.md", "CON.md", "Wiki.\\Outside.md", "note.md:stream"]) {
    await assert.rejects(wiki.writePage("DEMO101", path, "unsafe"), /Invalid|visible Markdown/, path);
  }
  if (process.platform === "win32") {
    await assert.rejects(wiki.writePage("DEMO101", "nested/Concept.md", "unsafe"), /name does not match/);
    await assert.rejects(wiki.writePage("DEMO101", "Nested/concept.md", "unsafe"), /name does not match/);
    assert.equal(await new NodeVaultStore(data.root).existingFile(lecture.toLowerCase()), lecture);
  }
  assert.equal(await readFile(join(data.root, lecture), "utf8"), crlf);
  assert.equal(await readFile(join(data.root, written.path), "utf8"), "# Updated");
});

void test("Windows MCP configurations preserve executable and vault paths as individual arguments", () => {
  const root = String.raw`C:\Course Notes\Vault`;
  const nodeCommand = String.raw`C:\Program Files\nodejs\node.exe`;
  const stdioEntry = String.raw`D:\Local Tools\course-wiki-mcp.mjs`;
  const settings = { port: defaultPort, token: "", nodeCommand, stdioEntry };
  const expected = [stdioEntry, "--vault", root, "--port", "37215"];
  const parse = (config: string) => (JSON.parse(config) as { mcpServers: { "course-wiki": unknown } }).mcpServers["course-wiki"];
  const stdio = parse(mcpConfig(settings, root, "stdio", "json"));
  assert.deepEqual(stdio, { type: "stdio", command: nodeCommand, args: expected });
  assert.deepEqual(parse(mcpConfig({ ...settings, stdioEntry: "npx" }, root, "stdio", "json", "Custom Config")), {
    type: "stdio", command: "npx", args: ["--yes", "--", "obsidian-course-wiki", "--vault", root, "--port", "37215", "--config-dir", "Custom Config"],
  });
  assert.ok(mcpConfig(settings, root, "stdio", "codex").includes(`args = ${JSON.stringify(expected)}`));
  assert.deepEqual(parse(mcpConfig({ ...settings, nodeCommand: "" }, root, "stdio", "json", "Custom Config")),
    { type: "stdio", command: "node", args: [...expected, "--config-dir", "Custom Config"] });
  assert.deepEqual(parse(mcpConfig(settings, root, "http", "json")), { type: "http", url: "http://127.0.0.1:37215/mcp" });
  assert.deepEqual(parse(mcpConfig(settings, root, "http", "antigravity")), { serverUrl: "http://127.0.0.1:37215/mcp" });
  const authenticated = { ...settings, token: "test-private-token" };
  assert.deepEqual(parse(mcpConfig(authenticated, root, "http", "antigravity")), {
    serverUrl: "http://127.0.0.1:37215/mcp", headers: { Authorization: "Bearer YOUR_COURSE_WIKI_TOKEN" },
  });
  assert.deepEqual(parse(mcpConfig(authenticated, root, "stdio", "antigravity", "Custom Config")), {
    command: nodeCommand, args: [...expected, "--config-dir", "Custom Config"], env: { COURSE_WIKI_TOKEN: "YOUR_COURSE_WIKI_TOKEN" },
  });
});

type ElementOptions = { text?: string; value?: string; cls?: string | string[]; attr?: Record<string, string> };
type Listener = () => void;
type FixtureEvent = { key: string; preventDefault(): void };

class Element {
  readonly children: Element[] = [];
  readonly classes = new Set<string>();
  value = "";
  text: string;
  title = "";
  selected = false;
  open = false;
  disabled = false;
  focused = false;
  private readonly events = new Map<string, (event?: FixtureEvent) => void>();

  constructor(readonly tag = "div", readonly options: ElementOptions = {}) {
    this.text = options.text ?? "";
    this.value = options.value ?? "";
    const rawCls = Array.isArray(options.cls) ? options.cls : (options.cls ?? "").split(/\s+/);
    for (const name of rawCls.filter(Boolean)) this.classes.add(name);
  }
  empty() { this.children.length = 0; }
  addClass(...names: string[]) { for (const name of names) for (const part of name.split(/\s+/).filter(Boolean)) this.classes.add(part); }
  toggleClass(name: string, enabled: boolean) { if (enabled) this.classes.add(name); else this.classes.delete(name); }
  hasClass(name: string) { return this.classes.has(name); }
  setAttribute() {}
  focus() { this.focused = true; }
  click() { if (!this.disabled) this.dispatch("click"); }
  select() { this.selected = true; }
  setText(text: string) { this.text = text; }
  readonly style = { setProperty() {} };
  createEl(tag: string, options?: ElementOptions) {
    const child = new Element(tag, options);
    this.children.push(child);
    return child;
  }
  createSvg(tag: string, options?: ElementOptions) {
    // Match Obsidian Desktop's SVGElement.createSvg: cls passed as a string with whitespace throws InvalidCharacterError.
    if (typeof options?.cls === "string" && /\s/.test(options.cls)) {
      throw new Error(`InvalidCharacterError: SVG class token contains whitespace: "${options.cls}"`);
    }
    if (Array.isArray(options?.cls) && options.cls.some(token => /\s/.test(token))) {
      throw new Error("InvalidCharacterError: SVG class token contains whitespace");
    }
    return this.createEl(tag, options);
  }
  createDiv(options?: ElementOptions) { return this.createEl("div", options); }
  createSpan(options?: ElementOptions) { return this.createEl("span", options); }
  addEventListener(event: string, handler: (event?: FixtureEvent) => void) { this.events.set(event, handler); }
  dispatch(event: string, key?: string) { this.events.get(event)?.(key ? { key, preventDefault() {} } : undefined); }
  descendants(): Element[] { return this.children.flatMap(child => [child, ...child.descendants()]); }
}

class TFile {
  constructor(readonly path: string) {}
}

class TFolder {
  constructor(readonly path: string, private readonly getChildren: () => (TFile | TFolder)[] = () => [], readonly parent?: TFolder) {}
  get name() { return this.path.split("/").at(-1)!; }
  isRoot() { return !this.path; }
  get children() { return this.getChildren(); }
}

class FileSystemAdapter {
  getBasePath() { return "/path/to/Vault"; }
}

type ContextEditor = {
  getValue(): string;
  getCursor(which: "from" | "to" | "head"): { line: number; ch: number };
};

class MarkdownView {
  constructor(private readonly lines: (path: string) => string[]) {}
  private get source() { return this.lines(this.opened?.file.path ?? ""); }
  opened?: { file: TFile; options: unknown };
  selection?: { from: { line: number }; to: { line: number } };
  readonly editor = {
    lastLine: () => this.source.length - 1,
    getLine: (line: number) => this.source[line],
    setSelection: (from: { line: number }, to: { line: number }) => { this.selection = { from, to }; },
    scrollIntoView() {},
  };
}

function fixtureApp(desktop = false, courseFolders: string[] = []) {
  const files = new Map<string, Uint8Array>();
  const folders = new Set(["", "DEMO101", "Custom Config"]);
  const listeners = new Map<string, (file: TFile | TFolder, oldPath?: string) => unknown>();
  const metadata = new Map<string, (file?: TFile) => unknown>();
  const reads: string[] = [];
  const listings: string[] = [];
  let readHook: ((path: string) => Promise<void>) | undefined;
  const notices: string[] = [];
  const commands: string[] = [];
  let stateRenameFails = false;
  const timers = new Map<number, Listener>();
  let timer = 0;
  const setTimer = (callback: Listener) => { timers.set(++timer, callback); return timer; };
  const clearTimer = (key: number) => { timers.delete(key); };
  const flushTimers = () => {
    for (const [key, callback] of timers) { timers.delete(key); callback(); }
  };

  class ItemView {
    readonly contentEl = new Element();
    getViewType() { return ""; }
    async onOpen() {}
    async onClose() {}
  }
  const viewFactories = new Map<string, () => ItemView>();
  const note = new MarkdownView(path => new TextDecoder().decode(files.get(path)).split(/\r\n|\n|\r/));
  const sidebar = {
    view: undefined as ItemView | undefined,
    setViewState: async (state?: { type?: string }) => {
      const type = state?.type ?? "course-wiki-sidebar";
      sidebar.view = viewFactories.get(type)!();
      await sidebar.view.onOpen();
    },
  };
  const graphLeaves: {
    view?: ItemView;
    setViewState(state: { type: string }): Promise<void>;
    openFile(file: TFile, options: unknown): Promise<void>;
  }[] = [];
  const activatedLeaves: unknown[] = [];
  let openFileHook: ((file: TFile) => Promise<void>) | undefined;
  const openFile = async (file: TFile, options: unknown) => {
    await openFileHook?.(file);
    note.opened = { file, options };
  };
  let mostRecentLeaf: { view: { getViewType?: () => string }; openFile(file: TFile, options: unknown): Promise<void> } = {
    view: Object.assign(note, { getViewType: () => "markdown" }),
    openFile,
  };
  let activeFile = lecture;
  const workspaceEvents = new Map<string, Listener>();
  const workspace = {
    onLayoutReady: (callback: Listener) => callback(),
    on: (event: string, callback: Listener) => workspaceEvents.set(event, callback),
    getLeavesOfType: (type?: string) => {
      if (type === "course-wiki-graph") return graphLeaves.filter(leaf => leaf.view);
      return sidebar.view ? [sidebar] : [];
    },
    getRightLeaf: () => sidebar,
    getLeaf: () => {
      const leaf = {
        view: undefined as ItemView | undefined,
        setViewState: async (state: { type: string }) => {
          leaf.view = viewFactories.get(state.type)!();
          await leaf.view.onOpen();
          mostRecentLeaf = leaf as unknown as typeof mostRecentLeaf;
        },
        openFile,
      };
      graphLeaves.push(leaf);
      return leaf;
    },
    revealLeaf: async (leaf: unknown) => {
      const typed = leaf as { view?: { getViewType?: () => string }; openFile?: (file: TFile, options: unknown) => Promise<void> };
      if (typed.view?.getViewType?.() === "course-wiki-graph") {
        mostRecentLeaf = { view: typed.view, openFile: typed.openFile ?? (async () => {}) };
      }
    },
    setActiveLeaf: (leaf: unknown) => { activatedLeaves.push(leaf); },
    getActiveFile: () => new TFile(activeFile),
    getMostRecentLeaf: () => mostRecentLeaf,
  };
  const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
  const folderAt = (path: string): TFolder => new TFolder(path, () => [
    ...[...files.keys()].filter(child => parent(child) === path).map(child => new TFile(child)),
    ...[...folders].filter(child => child && parent(child) === path).map(folderAt),
  ], path ? folderAt(parent(path)) : undefined);
  const write = (path: string, data: ArrayBuffer) => {
    assert.ok(folders.has(parent(path)), `Missing parent for ${path}`);
    files.set(path, new Uint8Array(data));
  };
  const vault = {
    configDir: "Custom Config",
    getRoot: () => folderAt(""),
    adapter: Object.assign(new FileSystemAdapter(), {
      list: async (path: string) => {
        listings.push(path);
        return {
        files: [...files.keys()].filter(child => parent(child) === path),
        folders: [...folders].filter(child => child && parent(child) === path),
        };
      },
      stat: async (path: string) => files.has(path) ? { type: "file" } : folders.has(path) ? { type: "folder" } : null,
      exists: async (path: string) => files.has(path) || folders.has(path),
      readBinary: async (path: string) => {
        reads.push(path);
        const bytes = files.get(path)!.slice().buffer;
        await readHook?.(path);
        return bytes;
      },
      writeBinary: async (path: string, data: ArrayBuffer) => write(path, data),
      rename: async (path: string, target: string) => {
        assert.ok(!files.has(target), "Mobile adapter fixture refuses rename-over-existing");
        if (stateRenameFails && target.endsWith("/.wiki_state.json")) {
          stateRenameFails = false;
          throw new Error("Simulated state write failure");
        }
        write(target, files.get(path)!.buffer as ArrayBuffer);
        files.delete(path);
      },
      remove: async (path: string) => { files.delete(path); },
    }),
    getName: () => "Fixture Vault",
    getFileByPath: (path: string) => files.has(path) ? new TFile(path) : null,
    getAbstractFileByPath: (path: string) => files.has(path) ? new TFile(path) : folders.has(path) ? folderAt(path) : null,
    on: (event: string, handler: (file: TFile | TFolder, oldPath?: string) => unknown) => listeners.set(event, handler),
    createFolder: async (path: string) => {
      assert.ok(folders.has(parent(path)) && !folders.has(path));
      folders.add(path);
      listeners.get("create")?.(new TFolder(path));
    },
    createBinary: async (path: string, data: ArrayBuffer) => {
      assert.ok(!files.has(path));
      write(path, data);
      listeners.get("create")?.(new TFile(path));
      return new TFile(path);
    },
    modifyBinary: async (file: TFile, data: ArrayBuffer) => {
      write(file.path, data);
      listeners.get("modify")?.(file);
    },
    process: async (file: TFile, update: (source: string) => string) => {
      const content = update(new TextDecoder("utf-8", { ignoreBOM: true }).decode(files.get(file.path)));
      write(file.path, new TextEncoder().encode(content).buffer);
      listeners.get("modify")?.(file);
      return content;
    },
    delete: async (file: TFile) => { files.delete(file.path); },
  };
  write(lecture, new TextEncoder().encode(original.replaceAll("\n", "\r\n")).buffer);
  write(lab, new TextEncoder().encode("# Experiments\nCompare 卷积 and 过拟合.\n").buffer);
  write("Custom Config/Hidden example.md", new TextEncoder().encode("# Excluded config note").buffer);
  let settingsTab: { display(): void; containerEl: Element; getSettingDefinitions(): { items: { name: string }[] }[] };
  const openedSettings: string[] = [];
  const commandActions = new Map<string, Listener>();
  const editorCommands = new Map<string, (editor: ContextEditor, view: { file: TFile }) => void>();
  class Plugin {
    readonly manifest = { id: "course-wiki" };
    readonly app = {
      vault, workspace,
      setting: { open() {}, openTabById(id: string) { openedSettings.push(id); } },
      fileManager: { trashFile: async (file: TFile) => { files.delete(file.path); } },
      metadataCache: { on: (event: string, handler: (file?: TFile) => unknown) => metadata.set(event, handler), getFileCache: () => null, getFirstLinkpathDest: () => null },
    };
    async saveData() {}
    async loadData() {
      return {
        mcpEnabled: true,
        courseFolders,
        port: desktop ? 0 : defaultPort,
        llm: { baseUrl: "https://example.invalid/v1", model: "fixture", apiKey: "demo-key" },
      };
    }
    registerView(type: string, callback: () => ItemView) { viewFactories.set(type, callback); }
    addStatusBarItem() {
      assert.ok(desktop, "Desktop status bar on mobile");
      return new Element();
    }
    registerDomEvent() {}
    registerEvent() {}
    addSettingTab(tab: typeof settingsTab) { settingsTab = tab; }
    addCommand(command: {
      id: string;
      callback?: Listener;
      checkCallback?: (checking: boolean) => boolean;
      editorCallback?: (editor: ContextEditor, view: { file: TFile }) => void;
    }) {
      commands.push(command.id);
      if (command.callback) commandActions.set(command.id, command.callback);
      else if (command.checkCallback) commandActions.set(command.id, () => { command.checkCallback!(false); });
      else if (command.editorCallback) editorCommands.set(command.id, command.editorCallback);
    }
  }
  class PluginSettingTab {
    readonly containerEl = new Element();
  }
  class Setting {
    get settingEl() { return this.el; }
    readonly descEl: Element;
    constructor(private readonly el: Element) { this.descEl = el.createDiv(); }
    setName(text: string) { this.el.createEl("label", { text }); return this; }
    setHeading() { return this; }
    setDesc() { return this; }
    addToggle(configure: (toggle: { setValue(value: boolean): unknown; onChange(fn: (value: boolean) => void): unknown }) => void) {
      const el = this.el.createEl("input", { attr: { type: "checkbox" } });
      const toggle = {
        setValue(value: boolean) { el.selected = value; return toggle; },
        onChange(fn: (value: boolean) => void) {
          el.addEventListener("click", () => { el.selected = !el.selected; fn(el.selected); });
          return toggle;
        },
      };
      configure(toggle);
      return this;
    }
    addText() { return this; }
    addTextArea(callback: (text: { inputEl: Element; setValue(value: string): void; onChange(): void; setPlaceholder(): unknown }) => void) {
      const inputEl = this.el.createEl("textarea");
      const text = { inputEl, setValue(value: string) { inputEl.value = value; return text; }, onChange() {}, setPlaceholder() { return text; } };
      callback(text);
      return this;
    }
    addButton(configure: (button: { setButtonText(label: string): unknown; onClick(fn: Listener): unknown }) => void) {
      const el = this.el.createEl("button");
      const button = {
        setButtonText(label: string) { el.text = label; return button; },
        onClick(fn: Listener) { el.addEventListener("click", fn); return button; },
        setCta() { return button; },
      };
      configure(button);
      return this;
    }
  }
  class Notice {
    constructor(text: string) { notices.push(text); }
    setMessage() {}
    hide() {}
  }
  const modals: Modal[] = [];
  class Modal {
    readonly contentEl = new Element();
    isOpen = false;
    constructor() { modals.push(this); }
    setTitle() {}
    open() { this.isOpen = true; }
    close() { this.isOpen = false; }
  }
  const requests: string[] = [];
  const pickers: FuzzySuggestModal[] = [];
  class FuzzySuggestModal {
    readonly modalEl = new Element();
    constructor(readonly app: unknown) {}
    getItems(): TFolder[] { return []; }
    getItemText(item: TFolder) { return item.name; }
    onChooseItem(_folder: TFolder) {}
    setPlaceholder() {}
    open() { pickers.push(this); }
  }
  const obsidian = {
    FuzzySuggestModal,
    ItemView, FileSystemAdapter, MarkdownView, Modal, Notice, Plugin, PluginSettingTab, Setting, TFile, TFolder,
    setIcon() {},
    Platform: { isDesktop: desktop, isDesktopApp: desktop, isWin: false },
    requestUrl: async ({ url, method, body, headers }: { url: string; method: string; body: string; headers: Record<string, string> }) => {
      assert.equal(url, "https://example.invalid/v1/chat/completions");
      assert.equal(method, "POST");
      assert.equal(headers.Authorization, "Bearer demo-key");
      const request = JSON.parse(body) as { messages: { content: string }[] };
      const source = JSON.parse(request.messages[1].content) as { source: string; text: string };
      assert.ok(source.text.includes("1: "));
      assert.ok(!source.source.includes("\\"));
      requests.push(source.source);
      return {
        status: 200,
        text: JSON.stringify({ choices: [{ message: { content: "Compiled evidence from this source." }, finish_reason: "stop" }] }),
      };
    },
  };
  const imports: string[] = [];
  const require = createRequire(import.meta.url);
  const module = { exports: {} as { default: new () => CourseWikiPlugin } };
  const context = {
    module, exports: module.exports, console,
    require: (id: string) => {
      imports.push(id);
      if (id === "obsidian") return obsidian;
      assert.ok(desktop && ["node:crypto", "node:http", "node:timers"].includes(id), `Bundle attempted to load ${id}`);
      const dependency: unknown = require(id);
      return dependency;
    },
    Buffer: desktop ? Buffer : undefined,
    window: { setTimeout: setTimer, clearTimeout: clearTimer, crypto: {} },
    AbortController, AbortSignal, TextEncoder, TextDecoder, URL, Headers, atob, btoa, setTimeout, clearTimeout,
  };
  return {
    context, module, commands, files, notices, imports, requests, sidebar, graphLeaves, note, vault, flushTimers, reads, listings, listeners, metadata,
    setActiveFile: (path: string) => { activeFile = path; workspaceEvents.get("file-open")?.(); },
    openedSettings, commandActions, editorCommands, activatedLeaves, modals, picker: () => pickers.at(-1)!,
    setOpenFileHook: (hook?: (file: TFile) => Promise<void>) => { openFileHook = hook; },
    setReadHook: (hook?: (path: string) => Promise<void>) => { readHook = hook; },
    settings: () => settingsTab, failNextStateWrite: () => { stateRenameFails = true; },
  };
}

void test("bundled plugin loads and runs the mobile workflow without Node modules or globals", async () => {
  const app = fixtureApp();
  const bundle = await readFile(new URL("../dist/main.js", import.meta.url), "utf8");
  assert.doesNotMatch(bundle, /node:fs|\b(?:__)?require\s*\(\s*["'`]fs(?:\/[^"'`]*)?["'`]\s*\)/);
  runInNewContext(bundle, app.context, { filename: "main.js" });
  const plugin = new app.module.exports.default();
  try {
    await plugin.onload();
    assert.ok(app.commands.includes("open-sidebar") && app.commands.includes("compile-current-course"));
    assert.ok(!app.commands.some(command => /mcp|copy-/.test(command)));
    await plugin.restartServer();
    assert.equal(plugin.mcpUrl, undefined);
    assert.deepEqual(Array.from(plugin.wiki.list(), ({ course, notes }) => [course, notes]), [["DEMO101", 2]]);
    assert.ok(!(await plugin.wiki.scanner.linkablePaths()).includes("Custom Config/Hidden example.md"));
    await plugin.openSidebar();
    app.settings().display();
    const sidebar = app.sidebar.view!.contentEl;
    for (const element of [sidebar, app.settings().containerEl]) {
      assert.ok(element.descendants().some(item => item.text.includes("Local MCP server runs on desktop")));
      assert.ok(!element.descendants().some(item => /Loopback port|Stdio entry|Start MCP/.test(item.text)));
    }

    const english = plugin.wiki.search({ query: "Vision Transformer", mode: "exact" })[0];
    const chinese = plugin.wiki.search({ query: "CNN使用卷积", mode: "exact" })[0];
    assert.equal(english.path, lecture);
    assert.equal(chinese.line_start, 8);
    const search = sidebar.descendants().find(item => item.tag === "input")!;
    search.value = "CNN使用卷积";
    search.dispatch("input");
    app.flushTimers();
    const hit = sidebar.descendants().find(item => item.tag === "button" && item.text === "Week 10 - Vision.md")!;
    hit.dispatch("click");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(app.note.opened?.file.path, lecture);
    assert.equal(app.note.selection?.from.line, 7);
    const scope = sidebar.descendants().find(item => item.tag === "select")!;
    scope.value = "table";
    search.value = "Swin";
    scope.dispatch("change");
    assert.ok(sidebar.descendants().some(item => item.text.includes("· table · line 12")));
    const proof = await plugin.wiki.reader.read({ evidence_id: chinese.evidence_id });
    assert.ok("text" in proof && proof.text.includes("卷积"));
    const match = plugin.wiki.search({ query: "Swin", mode: "exact", role: "table" })[0];
    const table = await plugin.wiki.reader.table({ evidence_id: match.evidence_id });
    assert.ok("rows" in table && table.rows.length === 3);
    assert.deepEqual([table.line_start, table.line_end], [12, 16]);

    await assert.rejects(plugin.wiki.writePage("DEMO101", "..\\Outside.md", "unsafe"), /Invalid/);
    const page = await plugin.wiki.writePage("DEMO101", "Concepts\\Vision.md", "# Vision\n[[Missing note]]", [lecture]);
    assert.ok(app.files.has(page.path));
    app.failNextStateWrite();
    await assert.rejects(plugin.wiki.writePage("DEMO101", "Concepts/Vision.md", "# Failed edit"), /Simulated state write failure/);
    assert.equal(new TextDecoder().decode(app.files.get(page.path)), "# Vision\n[[Missing note]]");
    app.listings.length = 0;
    assert.equal((await plugin.wiki.verify("DEMO101")).broken_links[0].target, "Missing note");
    assert.deepEqual(app.listings, []);

    await app.vault.modifyBinary(new TFile(lecture), new TextEncoder().encode(original + "\nNew bilingual evidence 更新").buffer);
    app.flushTimers();
    await plugin["flushChanges"]();
    assert.equal(plugin.wiki.search({ query: "更新", mode: "exact" })[0].path, lecture);
    assert.equal((await plugin.wiki.verify("DEMO101")).stale_pages[0], page.path);
    await plugin.compile("DEMO101");
    assert.deepEqual(app.requests, [lecture, lab]);
    assert.ok(app.files.has("DEMO101/Wiki/Compiled/Week 10 - Vision.md"));
    assert.ok(app.files.has("DEMO101/Wiki/00 - DEMO101 Wiki Index.md"));
    const state = new TextDecoder().decode(app.files.get("DEMO101/Wiki/.wiki_state.json"));
    const parsedState = JSON.parse(state) as { pages: object };
    assert.ok(Object.keys(parsedState.pages).every(path => path.startsWith("DEMO101/Wiki/")));
    assert.ok(![...app.files.keys()].some(path => path.includes(".tmp") || path.includes("\\")));
    await plugin.compile("DEMO101");
    assert.deepEqual(app.requests, [lecture, lab]);
    assert.deepEqual([...new Set(app.imports)], ["obsidian"]);
    assert.ok(!app.notices.some(notice => /failed|error/i.test(notice) && !notice.includes("0 failed")));
  } finally {
    plugin.onunload();
  }
});

void test("desktop plugin serves the Vault API index and displays selectable MCP configs without clipboard APIs", async () => {
  const app = fixtureApp(true);
  const bundle = await readFile(new URL("../dist/main.js", import.meta.url), "utf8");
  assert.doesNotMatch(bundle, /\bclipboard\b/i);
  runInNewContext(bundle, app.context, { filename: "main.js" });
  const plugin = new app.module.exports.default();
  try {
    await plugin.onload();
    assert.ok(plugin.mcpUrl);
    assert.deepEqual(app.imports.filter(id => id.startsWith("node:")), ["node:crypto", "node:http", "node:timers"]);
    assert.ok(!app.commands.some(command => command.startsWith("copy-")));
    const response = await requestHttp(new URL(plugin.mcpUrl), {
      method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json", "MCP-Protocol-Version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wiki_list_courses" } }),
    });
    const result = await readHttpJson(response) as { result: { structuredContent: { items: { course: string }[] } } };
    assert.deepEqual(result.result.structuredContent.items.map(item => item.course), ["DEMO101"]);

    await plugin.openSidebar();
    const tab = app.settings();
    const definitions = tab.getSettingDefinitions().flatMap(group => group.items.map(item => item.name));
    for (const name of ["Loopback port", "Additional excluded directories", "API key"]) assert.ok(definitions.includes(name));
    tab.display();
    assert.ok(tab.containerEl.descendants().some(item => item.text === "Loopback port"));
    const sidebar = app.sidebar.view!.contentEl;
    assert.equal(sidebar.descendants().find(item => item.tag === "textarea"), undefined);
    assert.ok(sidebar.descendants().some(item => item.tag === "button" && item.text === "Test MCP"));
    const before = new Map(app.files);
    const probe = await plugin.testMcp();
    assert.deepEqual([probe.endpoint, probe.version, probe.vaultMatches, probe.canWrite, probe.courseCount], [plugin.mcpUrl, "2025-11-25", true, false, 1]);
    plugin.settings.allowMcpWrite = true;
    assert.equal((await plugin.testMcp()).canWrite, true);
    plugin.settings.token = "fixture-token";
    await plugin.restartServer();
    assert.equal((await plugin.testMcp()).vaultMatches, true);
    assert.deepEqual(app.files, before);
    sidebar.descendants().find(item => item.tag === "button" && item.text === "Stdio config")!.dispatch("click");
    const stdioBox = sidebar.descendants().find(item => item.tag === "textarea")!;
    assert.ok(stdioBox.selected);
    assert.match(stdioBox.value, /"--config-dir",\s*"Custom Config"/);
    assert.ok(sidebar.descendants().some(item => item.text.includes("Set Stdio entry to npx")));
    sidebar.descendants().find(item => item.tag === "button" && item.text === "HTTP config")!.dispatch("click");
    const httpBox = sidebar.descendants().find(item => item.tag === "textarea")!;
    assert.ok(httpBox.selected);
    assert.match(httpBox.value, /127\.0\.0\.1/);
    const format = sidebar.descendants().find(item => item.tag === "select")!;
    assert.ok(format.descendants().some(item => item.text === "Antigravity JSON"));
    format.value = "antigravity";
    format.dispatch("change");
    const antigravityBox = sidebar.descendants().find(item => item.tag === "textarea")!;
    assert.match(antigravityBox.value, /"serverUrl": "http:\/\/127\.0\.0\.1:/);
    sidebar.descendants().find(item => item.tag === "button" && item.text === "Hide")!.dispatch("click");
    assert.equal(sidebar.descendants().find(item => item.tag === "textarea"), undefined);
  } finally {
    plugin.settings.mcpEnabled = false;
    await plugin.restartServer();
    plugin.onunload();
  }
});

void test("mobile Vault batches read only changed notes, drain events during refresh and use metadata without disk reads", async () => {
  const app = fixtureApp();
  runInNewContext(await readFile(new URL("../dist/main.js", import.meta.url), "utf8"), app.context, { filename: "main.js" });
  const plugin = new app.module.exports.default();
  try {
    await plugin.onload();
    app.reads.length = 0;
    app.listings.length = 0;
    let start!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    app.setReadHook(async path => {
      if (path === lecture) {
        start();
        await released;
      }
    });
    const change = (path: string, content: string) => app.vault.modifyBinary(new TFile(path), new TextEncoder().encode(content).buffer);
    await change(lecture, "# Incremental lecture alpha");
    await change(lecture, "# Incremental lecture final");
    app.flushTimers();
    await started;
    await change(lab, "# Incremental lab final");
    release();
    await plugin["flushChanges"]();
    app.setReadHook();
    assert.deepEqual(app.reads, [lecture, lab]);
    assert.deepEqual(app.listings, []);
    assert.equal(plugin.wiki.search({ query: "lecture final", mode: "exact" })[0].path, lecture);
    assert.equal(plugin.wiki.search({ query: "lab final", mode: "exact" })[0].path, lab);

    app.reads.length = 0;
    app.metadata.get("resolve")?.(new TFile(lecture));
    app.metadata.get("resolved")?.();
    app.flushTimers();
    await plugin["flushChanges"]();
    assert.deepEqual(app.reads, []);
    assert.deepEqual(app.listings, []);

    const renamed = "DEMO101/Renamed.md";
    app.files.set(renamed, app.files.get(lecture)!);
    app.files.delete(lecture);
    app.listeners.get("rename")?.(new TFile(renamed), lecture);
    app.flushTimers();
    await plugin["flushChanges"]();
    assert.equal(plugin.wiki.search({ query: "lecture final", mode: "exact" })[0].path, renamed);
    assert.equal((await plugin.wiki.reader.read({ path: lecture })).freshness, "gone");
  } finally {
    plugin.onunload();
  }
});

void test("desktop editor context requires confirmation and is consumed once, revoked, or expired", async () => {
  const app = fixtureApp(true);
  const bundle = await readFile(new URL("../dist/main.js", import.meta.url), "utf8");
  runInNewContext(bundle, app.context, { filename: "main.js" });
  const plugin = new app.module.exports.default();
  try {
    await plugin.onload();
    assert.ok(plugin.mcpUrl);
    const endpoint = new URL(plugin.mcpUrl);
    let id = 0;
    const getContext = async () => {
      const response = await requestHttp(endpoint, {
        method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json", "MCP-Protocol-Version": "2025-11-25" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "wiki_get_context" } }),
      });
      const { result } = await readHttpJson(response) as {
        result: { isError?: boolean; structuredContent: { available: boolean; expires_at?: string; text?: string } };
      };
      assert.equal(result.isError, undefined);
      return result.structuredContent;
    };
    const notShared = { available: false, reason: "not_shared" };
    assert.equal(app.modals.length, 0);
    assert.deepEqual(await getContext(), notShared);

    let editorText = "# Heading\nUnsaved selection\nRest of buffer";
    const editor = {
      getValue: () => editorText,
      getCursor: (which: "from" | "to" | "head") => ({ line: 1, ch: which === "from" ? 8 : 17 }),
    };
    const openPreview = (path = lecture) => {
      app.editorCommands.get("share-selection")!(editor, { file: new TFile(path) });
      const preview = app.modals.at(-1)!;
      assert.ok(preview.isOpen);
      return preview;
    };
    const press = (preview: ReturnType<typeof openPreview>, label: string) => {
      const button = preview.contentEl.descendants().find(item => item.tag === "button" && item.text === label);
      assert.ok(button, `Missing ${label} button`);
      button.click();
      assert.equal(preview.isOpen, false);
    };

    app.editorCommands.get("share-note")!(editor, { file: new TFile("Custom Config/Hidden example.md") });
    assert.equal(app.modals.length, 0);

    const preview = openPreview();
    assert.equal(preview.contentEl.descendants().find(item => item.tag === "pre")?.text, "selection");
    assert.deepEqual(await getContext(), notShared);
    press(preview, "Cancel");
    assert.deepEqual(await getContext(), notShared);

    const pending = openPreview();
    editorText = editorText.replace("selection", "different");
    const beforeShare = Date.now();
    press(pending, "Share once");
    const afterShare = Date.now();
    await plugin.testMcp();
    const results = await Promise.all([getContext(), getContext()]);
    const shared = results.find(item => item.available);
    assert.ok(shared?.expires_at);
    assert.deepEqual(shared, {
      available: true, scope: "selection", path: lecture, text: "selection", line_start: 2, line_end: 2,
      truncated: false, expires_at: shared.expires_at, related: [],
    });
    const expires = Date.parse(shared.expires_at);
    assert.ok(expires >= beforeShare + 300_000 && expires <= afterShare + 300_000);
    assert.deepEqual(results.filter(item => !item.available), [notShared]);

    press(openPreview(), "Share once");
    app.commandActions.get("revoke-context")!();
    assert.deepEqual(await getContext(), notShared);

    press(openPreview(), "Share once");
    app.flushTimers();
    assert.deepEqual(await getContext(), notShared);

    const removed = await plugin.wiki.writePage("DEMO101", "Removed.md", "# Removed", [lecture]);
    const retained = await plugin.wiki.writePage("DEMO101", "Retained.md", "# Retained", [lecture]);
    const shareWithRelated = () => {
      const relatedPreview = openPreview();
      const toggle = relatedPreview.contentEl.descendants().find(item => item.options.attr?.type === "checkbox");
      assert.ok(toggle);
      assert.equal(toggle.selected, false);
      toggle.click();
      press(relatedPreview, "Share once");
    };
    editorText = "# Heading\nUnsaved selection\nRest of buffer";
    shareWithRelated();
    const withRelated = await getContext();
    assert.deepEqual(withRelated, { ...shared, expires_at: withRelated.expires_at, related: [removed.path, retained.path] });

    shareWithRelated();
    assert.equal(app.files.delete(removed.path), true);
    const afterRemoval = await getContext();
    assert.deepEqual(afterRemoval, { ...withRelated, expires_at: afterRemoval.expires_at, related: [retained.path] });
  } finally {
    plugin.settings.mcpEnabled = false;
    await plugin.restartServer();
    plugin.onunload();
  }
});

void test("mobile settings expose searchable folder previews and commands use the nested course root", async () => {
  const roots = ["Courses/CS101", "Courses/CS102"];
  const app = fixtureApp(false, roots);
  await app.vault.createFolder("Courses");
  for (const root of roots) {
    await app.vault.createFolder(root);
    await app.vault.createBinary(root + "/Lecture.md", new TextEncoder().encode("# Nested lecture").buffer);
  }
  await app.vault.createFolder("Courses/CS101/Shared assets");
  await app.vault.createBinary("Courses/CS101/Shared assets/Excluded.md", new TextEncoder().encode("# Excluded").buffer);
  app.setActiveFile("Courses/CS102/Lecture.md");
  runInNewContext(await readFile(new URL("../dist/main.js", import.meta.url), "utf8"), app.context, { filename: "main.js" });
  const plugin = new app.module.exports.default();
  try {
    await plugin.onload();
    assert.equal(plugin["activeCourse"](), "Courses/CS102");
    const settings = app.settings();
    assert.ok(settings.getSettingDefinitions().some(group => group.items.some(item => item.name === "Indexed folders")));
    settings.display();
    const preview = settings.containerEl.descendants().map(item => item.text);
    for (const root of roots) assert.ok(preview.some(text => text.includes(`${root} · 1 notes · ${root}/Wiki/`)));
    assert.deepEqual(Array.from(plugin.wiki.courseIds()), roots);
  } finally {
    plugin.onunload();
  }
});

void test("mobile workbench follows course filters, highlights safe text and jumps with refreshed evidence", async () => {
  const app = fixtureApp();
  const bundle = await readFile(new URL("../dist/main.js", import.meta.url), "utf8");
  await app.vault.createFolder("DEMO202");
  const other = "DEMO202/Lecture 2.md";
  await app.vault.createBinary(other, new TextEncoder().encode("---\ntags: [other]\n---\n# Examples\nCNN <script> second course.").buffer);
  runInNewContext(bundle, app.context, { filename: "main.js" });
  const plugin = new app.module.exports.default();
  try {
    await plugin.onload();
    await plugin.openSidebar();
    const sidebar = app.sidebar.view!.contentEl;
    const find = (tag: string, text: string) => sidebar.descendants().find(item => item.tag === tag && item.text === text);
    const scope = (name: string) => sidebar.descendants().find(item => item.options.attr?.["aria-label"] === name)!;
    const input = scope("Search indexed notes");
    input.value = "CNN";
    input.dispatch("input");
    app.flushTimers();
    assert.ok(find("button", "Week 10 - Vision.md"));
    assert.equal(find("button", "Lecture 2.md"), undefined);
    app.setActiveFile(other);
    assert.ok(find("button", "Lecture 2.md"));
    assert.equal(find("button", "Week 10 - Vision.md"), undefined);
    const course = scope("Search folder");
    course.value = "all";
    course.dispatch("change");
    const tags = scope("Frontmatter tag");
    tags.value = "other";
    tags.dispatch("change");
    assert.equal(find("button", "Week 10 - Vision.md"), undefined);
    input.value = "<script>";
    input.dispatch("input");
    app.flushTimers();
    assert.ok(sidebar.descendants().some(item => item.options.cls === "course-wiki-match" && item.text === "<script>"));
    assert.equal(sidebar.descendants().some(item => item.tag === "script"), false);
    assert.ok(sidebar.descendants().some(item => item.text.includes("· line 5 · Examples")));
    app.commandActions.get("focus-course-search")?.();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(input.focused, true);
    input.dispatch("keydown", "ArrowDown");
    const hit = find("button", "Lecture 2.md")!;
    assert.equal(hit.focused, true);
    await app.vault.modifyBinary(new TFile(other), new TextEncoder().encode("---\ntags: [other]\n---\n# Examples\n\n\nCNN <script> second course.").buffer);
    hit.dispatch("keydown", "Enter");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(app.note.opened?.file.path, other);
    const options = app.note.opened?.options as { state: { mode: string; source: boolean } };
    assert.deepEqual([options.state.mode, options.state.source], ["source", true]);
    assert.equal(app.note.selection?.from.line, 6);
    assert.ok(app.notices.some(text => text.includes("latest indexed location")));

    const concept = await plugin.wiki.writePage("DEMO202", "Concept.md", "# Shared terms\n[[Missing note]]", [other]);
    await plugin.wiki.writePage("DEMO202", "00 - DEMO202 Wiki Index.md", "[[Concept]]");
    await plugin.wiki.writePage("DEMO202", "Coverage.md", "# Coverage");
    tags.value = "";
    scope("Search scope").value = "wiki";
    input.value = "Shared terms";
    scope("Search scope").dispatch("change");
    const citation = find("button", "Lecture 2.md · current")!;
    citation.click();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(app.note.opened?.file.path, other);
    assert.equal(app.note.selection?.from.line, 3);
    await plugin.verify("DEMO202");
    find("button", `${concept.path}:2 · Missing note`)!.click();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(app.note.opened?.file.path, concept.path);
    assert.equal(app.note.selection?.from.line, 1);
    assert.ok(sidebar.descendants().some(item => item.text === "Open Index" && !item.disabled));
    assert.ok(sidebar.descendants().some(item => item.text === "Open Coverage" && !item.disabled));
    plugin.settings.llm.apiKey = "";
    plugin.updateSidebars();
    await new Promise<void>(resolve => setImmediate(resolve));
    find("button", "Configure BYOK to compile")!.click();
    assert.deepEqual(app.openedSettings, ["course-wiki"]);
    assert.deepEqual([...new Set(app.imports)], ["obsidian"]);
  } finally {
    plugin.onunload();
  }
});

void test("mobile zero-course workbench opens the course folder settings", async () => {
  const app = fixtureApp();
  await app.vault.adapter.remove(lecture);
  await app.vault.adapter.remove(lab);
  const bundle = await readFile(new URL("../dist/main.js", import.meta.url), "utf8");
  runInNewContext(bundle, app.context, { filename: "main.js" });
  const plugin = new app.module.exports.default();
  try {
    await plugin.onload();
    await plugin.openSidebar();
    const sidebar = app.sidebar.view!.contentEl;
    assert.ok(sidebar.descendants().some(item => item.text === "No folders indexed"));
    sidebar.descendants().find(item => item.tag === "button" && item.text === "Configure indexed folders")!.click();
    assert.deepEqual(app.openedSettings, ["course-wiki"]);
    assert.deepEqual([...new Set(app.imports)], ["obsidian"]);
  } finally {
    plugin.onunload();
  }
});

void test("course folder browser stages nested selections and applies the preview on mobile", async () => {
  const app = fixtureApp();
  for (const path of ["Courses", "Courses/Spring", "Courses/Spring/CS101", ".hidden"]) await app.vault.createFolder(path);
  runInNewContext(await readFile(new URL("../dist/main.js", import.meta.url), "utf8"), app.context);
  const plugin = new app.module.exports.default();
  try {
    await plugin.onload();
    const tab = app.settings();
    tab.display();
    const button = (label: string) => tab.containerEl.descendants().find(item => item.tag === "button" && item.text === label)!;
    const choose = (label: string) => {
      const picker = app.picker();
      const item = picker.getItems().find(folder => picker.getItemText(folder) === label);
      assert.ok(item, label);
      picker.onChooseItem(item);
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      button("Browse folders").click();
      assert.deepEqual(Array.from(app.picker().getItems(), folder => folder.path), ["", "Courses", "DEMO101"]);
      choose("Courses");
      choose("Spring");
      choose("Up one folder");
      choose("Spring");
      choose("CS101");
      choose("Use this folder · Courses/Spring/CS101");
    }
    assert.equal(tab.containerEl.descendants().find(el => el.tag === "textarea")?.value, "Courses/Spring/CS101");
    assert.deepEqual(Array.from(plugin.wiki.courseIds()), ["DEMO101"]);
    button("Apply indexed folders").click();
    await plugin["settingsQueue"];
    assert.deepEqual(Array.from(plugin.wiki.courseIds()), ["Courses/Spring/CS101"]);
    assert.deepEqual([...new Set(app.imports)], ["obsidian"]);
  } finally { plugin.onunload(); }
});

void test("this note follows the open file with a pinned search, verified coverage and versioned table jumps", async () => {
  const app = fixtureApp();
  runInNewContext(await readFile(new URL("../dist/main.js", import.meta.url), "utf8"), app.context);
  const plugin = new app.module.exports.default();
  try {
    await plugin.onload();
    const concept = await plugin.wiki.writePage("DEMO101", "Vision.md", "# Vision\n[[Week 10 - Vision#^convolution]]", [lecture, lab]);
    await plugin.wiki.writePage("DEMO101", "00 - DEMO101 Wiki Index.md", "[[Vision]]");
    await plugin.openSidebar();
    const root = app.sidebar.view!.contentEl;
    const card = () => root.descendants().find(el => el.options.cls?.includes("course-wiki-note"))!;
    const item = (label: string) => card().descendants().find(el => el.text === label);
    const settled = () => new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(item("Coverage · Verified"));
    item(concept.path)!.click();
    await settled();
    assert.equal(app.note.opened?.file.path, concept.path);
    const table = item("1. Model · Accuracy · Sign · lines 12–16")!;
    table.click();
    await settled();
    assert.deepEqual([app.note.selection?.from.line, app.note.selection?.to.line], [11, 15]);
    const prefix = ["```", "Ignore this ^convolution", "```", ""].join("\r\n");
    await app.vault.modifyBinary(new TFile(lecture), new TextEncoder().encode(prefix + original.replaceAll("\n", "\r\n")).buffer);
    table.click();
    await settled();
    assert.ok(app.notices.includes("The note changed. Choose a table from the refreshed list."));
    assert.ok(item("1. Model · Accuracy · Sign · lines 15–19"));
    assert.ok(item("Coverage · Stale citation"));
    const select = root.descendants().find(el => el.options.attr?.["aria-label"] === "Search folder")!;
    select.value = "all";
    select.dispatch("change");
    app.setActiveFile(concept.path);
    assert.ok(item(lab + " · current"));
    item(lecture + " · stale")!.click();
    await settled();
    assert.equal(app.note.opened?.file.path, lecture);
    assert.equal(app.note.selection?.from.line, 22);
    await app.vault.adapter.remove(lab);
    app.listeners.get("delete")?.(new TFile(lab));
    await plugin["flushChanges"]();
    await settled();
    assert.equal(item(lab + " · missing")?.tag, "li");
    app.setActiveFile("Custom Config/Hidden example.md");
    assert.equal(card(), undefined);
    assert.deepEqual(app.requests, []);
    assert.deepEqual([...new Set(app.imports)], ["obsidian"]);
  } finally { plugin.onunload(); }
});

void test("desktop MCP disclosure updates its bounded activity log without retaining request data", async () => {
  const app = fixtureApp(true);
  runInNewContext(await readFile(new URL("../dist/main.js", import.meta.url), "utf8"), app.context);
  const plugin = new app.module.exports.default();
  try {
    await plugin.onload();
    await plugin.openSidebar();
    const root = app.sidebar.view!.contentEl;
    const panel = root.children.find(el => el.tag === "details")!;
    assert.equal(panel.open, false);
    assert.ok(panel.children[0].descendants().some(el => el.text.includes(plugin.mcpUrl!)));
    panel.open = true;
    panel.dispatch("toggle");
    assert.ok(panel.descendants().some(el => el.text === "Waiting for the first tool call"));
    const call = async (name: string, args: object) => {
      const response = await requestHttp(new URL(plugin.mcpUrl!), {
        method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      await readHttpJson(response);
    };
    await call("private-unknown-tool", {});
    assert.equal(plugin.activity.length, 0);
    await call("wiki_list_courses", {});
    for (let i = 0; i < 19; i++) await call("wiki_search", { query: "private-query" });
    await call("wiki_write_page", { course: "DEMO101", relative_path: "private-page.md", content: "private-content" });
    const entries = panel.descendants().filter(el => el.tag === "li");
    assert.equal(entries.length, 20);
    assert.match(entries[0].text, /wiki_write_page · Failed · \d+ ms/);
    assert.match(entries.at(-1)!.text, /wiki_search · OK/);
    assert.equal(panel.open, true);
    assert.equal(plugin.activity.length, 20);
    for (const entry of plugin.activity) assert.deepEqual(Object.keys(entry).sort(), ["completed", "duration", "ok", "tool"]);
    assert.doesNotMatch(JSON.stringify(plugin.activity), /private|demo-key|DEMO101|disabled/);
  } finally {
    plugin.settings.mcpEnabled = false;
    await plugin.restartServer();
    plugin.onunload();
  }
  assert.equal(plugin.activity.length, 0);
});

void test("overlapping multiline literals retain all physical CRLF line offsets", async t => {
  const data = await fixture();
  t.after(data.close);
  const text = ["# Repetition", ...Array<string>(45).fill("A"), ""].join("\r\n");
  await data.write(lecture, text);
  const wiki = new CourseWiki(new NodeVaultStore(data.root));
  await wiki.refresh();
  const hits = wiki.search({ query: "A\r\nA", mode: "exact", path: lecture, limit: 100 });
  assert.deepEqual(hits.map(hit => [hit.line_start, hit.line_end]), Array.from({ length: 44 }, (_, i) => [i + 2, i + 3]));
});

void test("tabbed Evidence Wiki MCP UI switches tabs, clears search, shows coverage progress, and hides empty report sections", async () => {
  const app = fixtureApp(true);
  runInNewContext(await readFile(new URL("../dist/main.js", import.meta.url), "utf8"), app.context, { filename: "main.js" });
  const plugin = new app.module.exports.default();
  try {
    await plugin.onload();
    await plugin.wiki.writePage("DEMO101", "Vision.md", "# Vision", [lecture, lab]);
    await plugin.wiki.writePage("DEMO101", "00 - DEMO101 Wiki Index.md", "[[Vision]]");
    await plugin.openSidebar();
    const view = app.sidebar.view!;
    assert.equal((view as unknown as { getDisplayText(): string }).getDisplayText(), "Evidence Wiki MCP");
    const root = view.contentEl;
    const tabs = root.descendants().filter(el => el.options.attr?.role === "tab");
    const panels = root.descendants().filter(el => el.options.attr?.role === "tabpanel");
    assert.equal(tabs.length, 3);
    assert.equal(panels.length, 3);
    assert.equal(panels[0].hasClass("is-hidden"), false);
    assert.equal(panels[1].hasClass("is-hidden"), true);
    assert.equal(panels[2].hasClass("is-hidden"), true);

    const input = root.descendants().find(el => el.options.attr?.["aria-label"] === "Search indexed notes")!;
    const clearBtn = root.descendants().find(el => el.options.attr?.["aria-label"] === "Clear search")!;
    assert.equal(clearBtn.hasClass("is-hidden"), true);
    input.value = "CNN";
    input.dispatch("input");
    app.flushTimers();
    assert.equal(clearBtn.hasClass("is-hidden"), false);
    clearBtn.click();
    assert.equal(input.value, "");
    assert.equal(clearBtn.hasClass("is-hidden"), true);

    tabs[1].click();
    assert.equal(panels[1].hasClass("is-hidden"), false);
    assert.equal(panels[0].hasClass("is-hidden"), true);

    await plugin.verify("DEMO101");
    assert.equal(panels[2].hasClass("is-hidden"), false);
    const progress = panels[2].descendants().find(el => el.tag === "progress");
    assert.ok(progress);
    assert.equal(progress.options.attr?.value, "2");
    assert.equal(progress.options.attr?.max, "2");
    assert.ok(panels[2].descendants().some(el => el.text === "All clear"));
    assert.ok(panels[2].descendants().some(el => el.text === "All checks passed"));
    assert.equal(panels[2].descendants().some(el => el.tag === "details"), false);

    app.commandActions.get("focus-course-search")?.();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(panels[0].hasClass("is-hidden"), false);
    assert.equal(input.focused, true);
  } finally {
    plugin.settings.mcpEnabled = false;
    await plugin.restartServer();
    plugin.onunload();
  }
});

void test("Courses tab explains citation coverage and guides zero-wiki folders without affecting folders that already have wiki pages", async () => {
  const app = fixtureApp(true);
  runInNewContext(await readFile(new URL("../dist/main.js", import.meta.url), "utf8"), app.context, { filename: "main.js" });
  const plugin = new app.module.exports.default();
  try {
    await plugin.onload();
    await plugin.openSidebar();
    const view = app.sidebar.view!;
    const root = view.contentEl;
    const panels = root.descendants().filter(el => el.options.attr?.role === "tabpanel");
    const coursesPanel = panels[2];
    assert.ok(coursesPanel.descendants().some(el => el.text.includes("Sources with current citations · 0 / 2 (0%)")));
    assert.ok(coursesPanel.descendants().some(el => el.text.includes("A source counts when a Wiki page reachable from the index cites its current version.")));
    assert.ok(coursesPanel.descendants().some(el => el.text.includes("Your notes are searchable now. Create your first Wiki page when you're ready.")));

    const promptBtn = coursesPanel.descendants().find(el => el.tag === "button" && el.text === "First-compile prompt")!;
    assert.ok(promptBtn);
    promptBtn.click();
    const promptArea = coursesPanel.descendants().find(el => el.tag === "textarea" && el.options.attr?.["aria-label"] === "First-compile prompt for DEMO101")!;
    assert.ok(promptArea);
    assert.equal(promptArea.focused, true);
    assert.match(promptArea.value, /"DEMO101".*00 - DEMO101 Wiki Index\.md/);

    const searchBtn = coursesPanel.descendants().find(el => el.tag === "button" && el.text === "Search this folder")!;
    assert.ok(searchBtn);
    searchBtn.click();
    assert.equal(panels[0].hasClass("is-hidden"), false);
    const searchInput = root.descendants().find(el => el.options.attr?.["aria-label"] === "Search indexed notes")!;
    assert.equal(searchInput.focused, true);

    await plugin.wiki.writePage("DEMO101", "Draft.md", "# Handwritten Wiki Draft");
    await (view as unknown as { refreshHealth(): Promise<void> }).refreshHealth();
    assert.equal(coursesPanel.descendants().some(el => el.text.includes("Your notes are searchable now.")), false);
    assert.ok(coursesPanel.descendants().some(el => el.text.includes("Sources with current citations · 0 / 2 (0%)")));
  } finally {
    plugin.settings.mcpEnabled = false;
    await plugin.restartServer();
    plugin.onunload();
  }
});

void test("Evidence Provenance Graph opens from report with zero extra reads, traces stale impact on mobile, and preserves graph leaf when opening notes", async () => {
  const app = fixtureApp(false);
  runInNewContext(await readFile(new URL("../dist/main.js", import.meta.url), "utf8"), app.context, { filename: "main.js" });
  const plugin = new app.module.exports.default();
  try {
    await plugin.onload();
    await plugin.wiki.writePage("DEMO101", "Vision.md", "# Vision\n[[Lecture 1]]", [lecture]);
    await plugin.wiki.writePage("DEMO101", "00 - DEMO101 Wiki Index.md", "# Index\n[[Vision]]");
    // Modify lecture so Vision's citation becomes stale
    app.files.set(lecture, new TextEncoder().encode("# Vision\nChanged after wiki citation."));
    app.listeners.get("modify")?.(new TFile(lecture));
    app.flushTimers();
    await new Promise<void>(resolve => setImmediate(resolve));

    await plugin.verify("DEMO101");
    const sidebarEl = app.sidebar.view!.contentEl;
    const viewGraphBtn = sidebarEl.descendants().find(el => el.tag === "button" && el.text === "View evidence graph")!;
    assert.ok(viewGraphBtn);

    const readsBeforeOpen = app.reads.length;
    viewGraphBtn.click();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(app.reads.length, readsBeforeOpen, "Opening graph from verify report must trigger 0 extra disk reads");

    const graphLeaf = app.graphLeaves.find(leaf => leaf.view?.getViewType() === "course-wiki-graph")!;
    assert.ok(graphLeaf && graphLeaf.view);
    const graphEl = graphLeaf.view.contentEl;
    // Defaults to Issues only because lecture is stale and lab is uncovered
    const issuesBtn = graphEl.descendants().find(el => el.tag === "button" && el.text === "Issues only")!;
    assert.equal(issuesBtn.hasClass("is-active"), true);

    // Click lecture node to trace upstream affected Vision page, then click Open note -> preserves graph leaf!
    const lectureNode = graphEl.descendants().find(el => el.tag === "button" && el.options.attr?.["data-path"] === lecture)!;
    assert.ok(lectureNode);
    lectureNode.click();
    assert.ok(graphEl.descendants().some(el => el.text.includes("DEMO101/Wiki/Vision.md · cites (stale)")));

    const openBtn = graphEl.descendants().find(el => el.tag === "button" && el.text === "Open note")!;
    assert.ok(openBtn);
    openBtn.click();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(app.note.opened?.file.path, lecture);
    assert.equal(graphLeaf.view.getViewType(), "course-wiki-graph", "Graph leaf must remain open when jumping to a note");

    // Trace this note from This note tab & command palette reuse the existing graph leaf
    const traceBtn = sidebarEl.descendants().find(el => el.tag === "button" && el.text === "Trace this note")!;
    assert.ok(traceBtn);
    traceBtn.click();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(app.graphLeaves.filter(leaf => leaf.view?.getViewType() === "course-wiki-graph").length, 1);

    app.commandActions.get("open-evidence-graph")?.();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(app.graphLeaves.filter(leaf => leaf.view?.getViewType() === "course-wiki-graph").length, 1);
    assert.equal(app.activatedLeaves.at(-1), graphLeaf);

    const graphButton = (text: string) => graphEl.descendants().find(el => el.tag === "button" && el.text === text)!;
    graphButton("All").click();
    graphEl.descendants().find(el => el.options.attr?.["data-path"] === lab)!.click();
    assert.ok(graphButton("Clear focus"));
    graphButton("Stale").click();
    assert.equal(graphEl.descendants().find(el => el.options.attr?.["data-path"] === lab), undefined);
    assert.equal(graphButton("Clear focus"), undefined);

    // Obsidian does not emit a vault event when sync changes a hidden state file.
    app.files.set("DEMO101/Wiki/.wiki_state.json", new TextEncoder().encode("{corrupt"));
    graphButton("Refresh").click();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(graphEl.descendants().some(el => el.text.includes("Citation state could not be read")));
    assert.ok(!graphEl.descendants().some(el => el.text.includes("0 verified")));
    assert.ok(sidebarEl.descendants().some(el => el.text === "Citation state is unavailable. Check wiki for details."));
    assert.ok(!sidebarEl.descendants().some(el => el.tag === "progress"));

    assert.equal(app.imports.every(id => id === "obsidian"), true, "Mobile bundle must load zero Node modules");
  } finally {
    plugin.onunload();
  }
});

void test("rapid note navigation finishes in click order on the same leaf", async () => {
  const app = fixtureApp();
  runInNewContext(await readFile(new URL("../dist/main.js", import.meta.url), "utf8"), app.context, { filename: "main.js" });
  const plugin = new app.module.exports.default();
  try {
    await plugin.onload();
    let resume!: () => void;
    const blockedFirstOpen = new Promise<void>(resolve => { resume = resolve; });
    const requested: string[] = [];
    app.setOpenFileHook(async file => {
      requested.push(file.path);
      if (file.path === lecture) await blockedFirstOpen;
    });
    const first = plugin.openNote(lecture);
    const last = plugin.openNote(lab);
    await new Promise<void>(resolve => setImmediate(resolve));
    resume();
    await Promise.all([first, last]);
    assert.deepEqual(requested, [lecture, lab]);
    assert.equal(app.note.opened?.file.path, lab);
  } finally {
    plugin.onunload();
  }
});

void test("desktop MCP audits reload hidden citation state without a vault event", async () => {
  const app = fixtureApp(true);
  runInNewContext(await readFile(new URL("../dist/main.js", import.meta.url), "utf8"), app.context, { filename: "main.js" });
  const plugin = new app.module.exports.default();
  try {
    await plugin.onload();
    const statePath = "DEMO101/Wiki/.wiki_state.json";
    const check = async (name: string) => {
      const response = await requestHttp(new URL(plugin.mcpUrl!), {
        method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json", "MCP-Protocol-Version": "2025-11-25" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { course: "DEMO101" } } }),
      });
      const body = await readHttpJson(response) as { result: { structuredContent: { state_error?: string } } };
      return body.result.structuredContent.state_error;
    };
    assert.equal(await check("wiki_verify"), undefined);
    app.files.set(statePath, new TextEncoder().encode("{corrupt"));
    assert.ok(await check("wiki_verify"));
    app.files.delete(statePath);
    assert.equal(await check("wiki_scan_changes"), undefined);
  } finally {
    plugin.settings.mcpEnabled = false;
    await plugin.restartServer();
    plugin.onunload();
  }
});

void test("sidebar and graph styles adapt to the width of their panes", async () => {
  const css = await readFile(new URL("../dist/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.course-wiki\s*\{[^}]*container:\s*evidence-wiki-sidebar\s*\/\s*inline-size/);
  assert.match(css, /@container evidence-wiki-sidebar \(max-width: 300px\)\s*\{\s*\.course-wiki-tab-icon\s*\{[^}]*display: none/);
  assert.match(css, /\.course-wiki-graph-root\s*\{[^}]*container:\s*evidence-wiki-graph\s*\/\s*inline-size/);
  assert.match(css, /@container evidence-wiki-graph \(max-width: 648px\)[\s\S]*?\.course-wiki-graph-columns\s*\{[^}]*flex-direction: column/);
  for (const selector of ["filters", "pager"]) {
    assert.match(css, new RegExp(`\\.course-wiki-graph-${selector}\\s*\\{[^}]*flex-wrap: wrap`));
  }
});

void test("mobile flat-vault sidebar, settings, Wiki writes and evidence graph work at the vault root", async () => {
  const app = fixtureApp(false, ["."]);
  const source = "# Inbox\n\n| Method | Result |\n| --- | --- |\n| Interpolation | 42 |";
  await app.vault.createBinary("Inbox.md", new TextEncoder().encode(source).buffer);
  await app.vault.createBinary("Notes.md", new TextEncoder().encode("# Follow-up").buffer);
  app.setActiveFile("Inbox.md");
  const bundle = await readFile(new URL("../dist/main.js", import.meta.url), "utf8");
  const manifest = JSON.parse(await readFile(new URL("../dist/manifest.json", import.meta.url), "utf8")) as { isDesktopOnly: boolean };
  assert.equal(manifest.isDesktopOnly, false);
  assert.doesNotMatch(bundle, /\binnerHTML\b|navigator\.clipboard|\bvault\.delete\s*\(/i);
  runInNewContext(bundle, app.context, { filename: "main.js" });
  const plugin = new app.module.exports.default();
  try {
    await plugin.onload();
    assert.deepEqual(Array.from(plugin.wiki.courseIds()), ["."]);
    assert.equal(plugin.activeCourse(), ".");
    await plugin.openSidebar();
    app.settings().display();
    assert.ok(app.settings().containerEl.descendants().some(el => el.text === "Vault root · . · 2 notes · Wiki/"));
    const sidebar = app.sidebar.view!.contentEl;
    assert.ok(sidebar.descendants().some(el => el.text === "Folders"));
    assert.ok(sidebar.descendants().some(el => el.text === "Active folder · Vault root"));
    const input = sidebar.descendants().find(el => el.options.attr?.["aria-label"] === "Search indexed notes")!;
    input.value = "Interpolation";
    input.dispatch("input");
    app.flushTimers();
    assert.ok(sidebar.descendants().some(el => el.tag === "button" && el.text === "Inbox.md"));
    assert.ok(sidebar.descendants().some(el => el.text.includes("Method · Result")));

    const page = await plugin.wiki.writePage(".", "Recall.md", "# Recall", ["Inbox.md"], null);
    await plugin.wiki.writePage(".", "00 - Vault Wiki Index.md", "# Index\n[[Recall]]", [], null);
    assert.equal(page.path, "Wiki/Recall.md");
    assert.ok(app.files.has("Wiki/.wiki_state.json"));
    assert.equal(new TextDecoder().decode(app.files.get("Inbox.md")), source);
    await plugin.openEvidenceGraph(".", { focus: "Inbox.md" });
    const graph = app.graphLeaves.find(leaf => leaf.view?.getViewType() === "course-wiki-graph")?.view;
    assert.ok(graph);
    assert.ok(graph.contentEl.descendants().some(el => el.options.attr?.["data-path"] === "Inbox.md"));
    assert.ok(graph.contentEl.descendants().some(el => el.text.includes("Wiki/Recall.md · cites (current)")));
    assert.deepEqual([...new Set(app.imports)], ["obsidian"]);
  } finally {
    plugin.onunload();
  }
});

void test("missing BYOK, stopped MCP, and read-only MCP surface actionable setup hints", async () => {
  const app = fixtureApp(true);
  runInNewContext(await readFile(new URL("../dist/main.js", import.meta.url), "utf8"), app.context, { filename: "main.js" });
  const plugin = new app.module.exports.default();
  try {
    await plugin.onload();
    plugin.settings.llm = { baseUrl: "http://remote.invalid/v1", model: "", apiKey: "" };
    plugin.settings.mcpEnabled = false;
    await plugin.restartServer();
    await plugin.openSidebar();

    // Missing BYOK settings notice names exact missing/invalid fields and mentions MCP alternative
    await plugin.compile("DEMO101");
    assert.ok(app.openedSettings.includes("course-wiki"));
    assert.ok(app.notices.some(msg => msg.includes("valid HTTPS (or loopback HTTP) API base URL") && msg.includes("Model") && msg.includes("API key") && msg.includes("MCP assistant")));

    // Settings panel shows live Compiler status explaining missing fields
    app.settings().display();
    assert.ok(app.settings().containerEl.descendants().some(el => el.text.includes("Not configured — missing:") && el.text.includes("Model") && el.text.includes("API key")));

    // Stopped MCP test explains how to start or enable HTTP server
    const sidebar = app.sidebar.view!.contentEl;
    const testBtn = sidebar.descendants().find(el => el.tag === "button" && el.text === "Test MCP")!;
    testBtn.click();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(sidebar.descendants().some(el => el.text.includes("Local MCP server is stopped.") && el.text.includes("Start MCP")));

    // Read-only First-compile prompt offers one-click Open MCP settings button
    const promptBtn = sidebar.descendants().find(el => el.tag === "button" && el.text === "First-compile prompt")!;
    promptBtn.click();
    const openMcpSettings = sidebar.descendants().find(el => el.tag === "button" && el.text === "Open MCP settings")!;
    assert.ok(openMcpSettings);
    const openedBefore = app.openedSettings.length;
    openMcpSettings.click();
    assert.equal(app.openedSettings.length, openedBefore + 1);
  } finally {
    plugin.settings.mcpEnabled = false;
    await plugin.restartServer();
    plugin.onunload();
  }
});

void test("mobile scoped citations render in Search and This note, relocate on click, and disable unsafe jumps", async () => {
  const app = fixtureApp();
  const bundle = await readFile(new URL("../dist/main.js", import.meta.url), "utf8");
  assert.doesNotMatch(bundle, /\.innerHTML\b|navigator\.clipboard|\bvault\.delete\b/);
  const manifest = JSON.parse(await readFile(new URL("../dist/manifest.json", import.meta.url), "utf8")) as { isDesktopOnly: boolean };
  assert.equal(manifest.isDesktopOnly, false);
  runInNewContext(bundle, app.context);
  const plugin = new app.module.exports.default();
  const settled = () => new Promise<void>(resolve => setImmediate(resolve));
  const changeSource = (text: string) => app.vault.modifyBinary(new TFile(lecture), new TextEncoder().encode(text).buffer);
  try {
    await plugin.onload();
    const heading = await plugin.wiki.reader.read({ path: lecture, line_start: 8, line_end: 8 });
    const table = await plugin.wiki.reader.table({ path: lecture, table_index: 1 });
    assert.ok("evidence_id" in heading && heading.evidence_id);
    assert.ok("evidence_id" in table && table.evidence_id);
    const page = await plugin.wiki.writePage("DEMO101", "Precise.md", "# Scoped proof marker", [
      { evidence_id: heading.evidence_id, scope: "heading" },
      { evidence_id: table.evidence_id, scope: "table" },
    ], null);
    await plugin.openSidebar();
    app.setActiveFile(page.path);
    const root = app.sidebar.view!.contentEl;
    const get = (cls: string, label: string) => root.descendants().filter(el => el.hasClass(cls)).find(el => el.text.includes(label));
    const input = root.descendants().find(el => el.options.attr?.["aria-label"] === "Search indexed notes")!;
    input.value = "Scoped proof marker";
    input.dispatch("input");
    app.flushTimers();
    assert.ok(get("course-wiki-source", "Vision · current"));
    assert.ok(get("course-wiki-source", "Metrics · Table 1 · current"));
    assert.ok(get("course-wiki-list-row", "Vision · current"));
    const tableButton = get("course-wiki-list-row", "Metrics · Table 1 · current")!;
    assert.ok(tableButton);

    const beginning = "| Extra | Count |\n|---|---|\n| X | 10 |\n\n";
    // Insert after frontmatter so the original headings retain their physical meaning.
    const moved = original.replace("# Vision", beginning + "# Vision");
    await changeSource(moved);
    tableButton.click();
    await settled();
    assert.equal(app.note.opened?.file.path, lecture);
    assert.deepEqual([app.note.selection?.from.line, app.note.selection?.to.line], [15, 19]);
    assert.ok(app.notices.some(notice => notice.includes("updated citation target")));
    app.setActiveFile(page.path);
    const tableAfterMove = get("course-wiki-source", "Metrics · Table 2 · current")!;
    const headingAfterMove = get("course-wiki-list-row", "Vision · current")!;
    assert.ok(tableAfterMove && headingAfterMove);
    const cursor = app.note.selection;
    await changeSource(moved.replace("| Model | Accuracy | Sign |", "| Renamed | Accuracy | Sign |") + "\n# Vision\nDuplicate section");
    headingAfterMove.click();
    await settled();
    assert.equal(app.note.selection, cursor);
    assert.ok(app.notices.some(notice => notice.includes("cited heading or table is now ambiguous")));
    tableAfterMove.click();
    await settled();
    assert.equal(app.note.selection, cursor);
    assert.ok(app.notices.some(notice => notice.includes("cited heading or table is no longer present")));
    app.setActiveFile(page.path);
    for (const label of ["ambiguous heading", "table not found"]) {
      assert.ok(get("course-wiki-source-static", label));
      assert.ok(get("course-wiki-list-static", label));
      assert.equal(get("course-wiki-source", label), undefined);
      assert.equal(get("course-wiki-list-row", label), undefined);
    }
    assert.deepEqual([...new Set(app.imports)], ["obsidian"]);
  } finally { plugin.onunload(); }
});

void test("precise citation rows wrap at sidebar widths around 320px and buttons have 44px mobile targets", async () => {
  const css = await readFile(new URL("../dist/styles.css", import.meta.url), "utf8");
  for (const selector of ["course-wiki-source-static", "course-wiki-source", "course-wiki-list-row", "course-wiki-list-static"]) {
    assert.match(css, new RegExp(`\\.${selector}(?:,|\\s+)[^{}]*\\{[^}]*overflow-wrap: anywhere;[^}]*white-space: normal`));
  }
  assert.match(css, /\.is-mobile \.course-wiki button,[^{}]+\{ min-height: 44px; \}/);
});

void test("citation review groups append 20 rows and keep the revealed rows after consecutive edits", async () => {
  const app = fixtureApp();
  runInNewContext(await readFile(new URL("../dist/main.js", import.meta.url), "utf8"), app.context);
  const plugin = new app.module.exports.default();
  const pagePath = "DEMO101/Wiki/Bulk.md";
  const statePath = "DEMO101/Wiki/.wiki_state.json";
  const markdown = "# Bulk proof";
  const citedHash = hash(app.files.get(lecture)!);
  const sources = { [lecture]: citedHash };
  const sections = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [
    `proof-${String(i + 1).padStart(2, "0")}`, { hash: hash(markdown), sources },
  ]));
  await app.vault.createFolder("DEMO101/Wiki");
  app.files.set(pagePath, new TextEncoder().encode(markdown));
  app.files.set(statePath, new TextEncoder().encode(JSON.stringify({
    version: 1, sources, pages: { [pagePath]: { hash: hash(markdown), sources, base_sources: sources, sections } },
  })));
  const edit = async (suffix: string) => {
    await app.vault.modifyBinary(new TFile(lecture), new TextEncoder().encode(original + suffix).buffer);
    app.flushTimers();
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  try {
    await plugin.onload();
    await edit("\nFirst edit.");
    await plugin.verify("DEMO101");
    const root = app.sidebar.view!.contentEl;
    const reviewGroup = (label: string) => {
      const group = root.descendants().find(el => el.tag === "details" && el.descendants().some(child =>
        (child.tag === "summary" || child.tag === "span") && child.text.startsWith(label)));
      assert.ok(group, label);
      return group;
    };
    const rows = (group: Element) => group.descendants().filter(el => el.hasClass("course-wiki-review-item"));
    const button = (group: Element, text: string) => group.descendants().find(el => el.tag === "button" && el.text === text);
    const report = () => reviewGroup("Citations needing review");
    const context = () => reviewGroup("Needs review (");
    for (const group of [report(), context()]) {
      assert.equal(rows(group).length, 20);
      button(group, "Show more (5 remaining)")!.click();
      assert.equal(rows(group).length, 25);
      assert.equal(button(group, "Show more (5 remaining)"), undefined);
    }
    assert.equal(report().descendants().filter(el => el.hasClass("course-wiki-review-title")).length, 1);
    await edit("\nSecond edit.");
    await edit("\nThird edit.");
    assert.equal(rows(report()).length, 25);
    assert.equal(rows(context()).length, 25);
    assert.equal(report().descendants().filter(el => el.hasClass("course-wiki-review-title")).length, 1);
    assert.deepEqual([...new Set(app.imports)], ["obsidian"]);
  } finally { plugin.onunload(); }
});

void test("review prompt is read-only, local, and projects only permitted metadata for pending citations", async () => {
  const app = fixtureApp();
  runInNewContext(await readFile(new URL("../dist/main.js", import.meta.url), "utf8"), app.context);
  const plugin = new app.module.exports.default();
  const marker = "PRIVATE_BODY_AND_HEADING_MARKER";
  const oldSource = original.replace("Metrics", marker);
  app.files.set(lecture, new TextEncoder().encode(oldSource));
  try {
    await plugin.onload();
    const table = await plugin.wiki.reader.table({ path: lecture, table_index: 1 });
    assert.ok("evidence_id" in table && table.evidence_id);
    const page = await plugin.wiki.writePage("DEMO101", "Prompt.md", "# PRIVATE_WIKI_BODY_MARKER", [lab], null);
    await plugin.wiki.writePage("DEMO101", "Prompt.md", "PRIVATE_SECTION_BODY_MARKER", [
      { evidence_id: table.evidence_id, scope: "table" },
    ], page.content_hash, { section_id: "review-test" });
    const changed = oldSource.replace("| ViT | 96", "| ViT | 97");
    assert.notEqual(changed, oldSource);
    await app.vault.modifyBinary(new TFile(lecture), new TextEncoder().encode(changed).buffer);
    app.flushTimers();
    await new Promise<void>(resolve => setImmediate(resolve));
    await plugin.openSidebar();
    app.setActiveFile(page.path);
    const root = app.sidebar.view!.contentEl;
    const button = root.descendants().find(el => el.tag === "button" && el.text === "Review prompt")!;
    assert.ok(button);
    button.click();
    const prompt = root.descendants().find(el => el.options.attr?.["aria-label"] === "Citation review prompt")!;
    assert.ok(prompt.selected && prompt.focused);
    assert.equal(prompt.options.attr?.readonly, "true");
    assert.deepEqual(JSON.parse(prompt.value.split("\n\n")[1]) as unknown, {
      course: "DEMO101", citations: [
        { page: page.path, source: lecture, section_id: "review-test", scope: "table", reason: "content_changed" },
      ],
    });
    assert.doesNotMatch(prompt.value, /PRIVATE_|\/path\/to\/Vault|obsidian:\/\/|[a-f\d]{64}|demo-key/);
    assert.ok(!prompt.value.includes(table.evidence_id));
    assert.equal(app.requests.length, 0);
    assert.deepEqual([...new Set(app.imports)], ["obsidian"]);
  } finally { plugin.onunload(); }
});
