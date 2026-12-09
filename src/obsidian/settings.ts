import { FuzzySuggestModal, Notice, PluginSettingTab, Setting, TFolder, type App, type SettingDefinitionEmpty, type SettingDefinitionGroup, type SettingDefinitionRender, type TextAreaComponent } from "obsidian";
import { courseDisplayName, normalizeCourseFolders, VaultScanner } from "../core/vault-scanner.ts";
import { coursePrefix, vaultRootId, wikiDirectory } from "../core/vault-path.ts";
import { compilerSetupIssues, type LlmSettings } from "../core/llm-compiler.ts";
import { defaultNodeCommand, defaultPort, validPort, type McpConfigSettings } from "../mcp/config.ts";
import type CourseWikiPlugin from "./main.ts";

export interface WikiSettings extends McpConfigSettings {
  mcpEnabled: boolean;
  allowMcpWrite: boolean;
  exclusions: string[];
  courseFolders: string[];
  llm: LlmSettings;
}

export const mobileMcpNotice = "Local MCP server runs on desktop (macOS / Windows / Linux). Search, verification, and optional BYOK compilation work natively on mobile.";

export const defaults: WikiSettings = {
  mcpEnabled: true,
  port: defaultPort,
  token: "",
  allowMcpWrite: false,
  exclusions: [],
  courseFolders: [],
  nodeCommand: defaultNodeCommand,
  stdioEntry: "",
  llm: { baseUrl: "", apiKey: "", model: "" },
};

type SettingsRow = SettingDefinitionEmpty | (Omit<SettingDefinitionRender, "render"> & { render: (setting: Setting) => void });
type SettingsGroup = Omit<SettingDefinitionGroup, "items"> & { items: SettingsRow[] };

class CourseFolderPicker extends FuzzySuggestModal<TFolder> {
  constructor(app: App, private readonly folder: TFolder, private readonly addFolder: (path: string) => void) {
    super(app);
    this.modalEl.addClass("course-wiki-folder-picker");
    this.setPlaceholder(folder.isRoot() ? "Find a folder…" : `Browse ${folder.path}…`);
  }

  getItems() {
    const children = this.folder.children.filter((file): file is TFolder =>
      file instanceof TFolder && !file.name.startsWith(".") && file.path !== this.app.vault.configDir);
    children.sort((a, b) => a.name.localeCompare(b.name));
    return [this.folder, ...(this.folder.parent ? [this.folder.parent] : []), ...children];
  }

  getItemText(item: TFolder) {
    if (item === this.folder) return item.isRoot() ? "Use vault root" : `Use this folder · ${item.path}`;
    if (item === this.folder.parent) return "Up one folder";
    return item.name;
  }

  onChooseItem(item: TFolder) {
    if (item === this.folder) this.addFolder(item.isRoot() ? vaultRootId : item.path);
    else new CourseFolderPicker(this.app, item, this.addFolder).open();
  }
}

export class WikiSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly owner: CourseWikiPlugin) {
    super(app, owner);
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    for (const group of this.getSettingDefinitions()) {
      if (group.heading) new Setting(containerEl).setName(group.heading).setHeading();
      for (const item of group.items) {
        const row = new Setting(containerEl).setName(item.name);
        if (item.desc) row.setDesc(item.desc);
        item.render?.(row);
      }
    }
  }

  getSettingDefinitions(): SettingsGroup[] {
    const { owner } = this;
    const settings = owner.settings;
    return [
      {
        type: "group", heading: "MCP server",
        items: owner.desktopMcp ? [
          {
            name: "Enable HTTP server",
            render(row) {
              row.addToggle(toggle => toggle.setValue(settings.mcpEnabled).onChange(async value => {
                settings.mcpEnabled = value;
                await owner.applySettings("http");
              }));
            },
          },
          {
            name: "Loopback port",
            desc: "Local port between 1 and 65535 (default 37215).",
            render(row) {
              const status = row.descEl.createDiv();
              row.addText(text => text.setPlaceholder("37215").setValue(String(settings.port)).onChange(async value => {
                const port = Number(value.trim());
                if (!validPort(port)) {
                  status.setText("Enter a port between 1 and 65535 (default 37215).");
                  return;
                }
                status.setText("");
                settings.port = port;
                await owner.applySettings("http");
              }));
            },
          },
          {
            name: "Bearer token",
            desc: "Optional. Set COURSE_WIKI_TOKEN in clients that use it.",
            render(row) {
              row.addText(text => {
                text.inputEl.type = "password";
                text.setValue(settings.token).onChange(async value => {
                  settings.token = value.trim();
                  await owner.applySettings("http");
                });
              });
            },
          },
          {
            name: "Allow MCP writes",
            desc: "Permit tools to write Wiki Markdown and its dependency state.",
            render(row) {
              row.addToggle(toggle => toggle.setValue(settings.allowMcpWrite).onChange(async value => {
                settings.allowMcpWrite = value;
                await owner.applySettings();
              }));
            },
          },
          {
            name: "Node executable",
            desc: "For a custom Stdio entry path, use an absolute Node.js path if your MCP client has a different PATH.",
            render(row) {
              row.addText(text => text.setValue(settings.nodeCommand).onChange(async value => {
                settings.nodeCommand = value.trim();
                await owner.applySettings();
              }));
            },
          },
          {
            name: "Stdio entry",
            desc: "Enter npx to use the npm package when available, or enter the absolute path to a local course-wiki-mcp.mjs file.",
            render(row) {
              row.addText(text => text.setValue(settings.stdioEntry).onChange(async value => {
                settings.stdioEntry = value.trim();
                await owner.applySettings();
              }));
            },
          },
        ] : [{ name: mobileMcpNotice, searchable: false }],
      },
      {
        type: "group", heading: "Indexing",
        items: [{
          name: "Indexed folders",
          desc: "Browse folders or enter one vault-relative path per line. Use . for root-level notes and the top-level Wiki. Apply an empty list to discover root-level notes and top-level folders automatically.",
          render(row) {
            row.settingEl.addClass("course-wiki-folder-setting");
            const preview = row.descEl.createDiv();
            let input = settings.courseFolders.join("\n");
            let folders: string[] | undefined;
            const renderPreview = () => {
              preview.empty();
              folders = undefined;
              try {
                const next = normalizeCourseFolders(input.split("\n").map(line => line.trim()).filter(Boolean));
                const vault = owner.app.vault;
                const scanner = new VaultScanner(owner.wiki.scanner.store, settings.exclusions, vault.configDir, next);
                if (!next.length) preview.createDiv({ text: "Automatic discovery" });
                const countNotes = (folder: TFolder, course: string): number => folder.children.reduce((count, file) => {
                  if (file instanceof TFolder) {
                    return scanner.courseFor(file.path + "/note.md") === course ? count + countNotes(file, course) : count;
                  }
                  return count + Number(scanner.indexesMarkdown(file.path) === course);
                }, 0);
                for (const folder of next) {
                  const root = folder === vaultRootId ? vault.getRoot() : vault.getAbstractFileByPath(folder);
                  if (!(root instanceof TFolder) || scanner.courseFor(coursePrefix(folder) + "note.md") !== folder) {
                    throw new Error(`Indexed folder unavailable: ${folder}`);
                  }
                  preview.createDiv({ text: `${courseDisplayName(folder)} · ${folder} · ${countNotes(root, folder)} notes · ${wikiDirectory(folder)}/` });
                }
                folders = next;
              } catch (error) {
                preview.createDiv({ text: error instanceof Error ? error.message : String(error) });
              }
            };
            let paths: TextAreaComponent;
            row.addTextArea(text => {
              paths = text;
              text.inputEl.setAttribute("aria-label", "Vault-relative indexed folders");
              text.setPlaceholder(".\nResearch/Papers").setValue(input).onChange(value => {
                input = value;
                renderPreview();
              });
            });
            row.addButton(button => button.setButtonText("Browse folders").onClick(() => {
              new CourseFolderPicker(owner.app, owner.app.vault.getRoot(), path => {
                const lines = input.split("\n").map(line => line.trim()).filter(Boolean);
                if (!lines.includes(path)) lines.push(path);
                input = lines.join("\n");
                paths.setValue(input);
                renderPreview();
              }).open();
            }));
            row.addButton(button => button.setButtonText("Apply indexed folders").onClick(async () => {
              renderPreview();
              if (!folders) return;
              settings.courseFolders = folders;
              await owner.applySettings("index");
            }));
            renderPreview();
          },
        }, {
          name: "Additional excluded directories",
          desc: "Enter directory names or * globs separated by commas or newlines.",
          render(row) {
            row.addTextArea(text => text.setValue(settings.exclusions.join("\n")).onChange(async value => {
              settings.exclusions = value.split(/[\n,]/).map(item => item.trim()).filter(Boolean);
              await owner.applySettings("index");
            }));
          },
        }],
      },
      {
        type: "group", heading: "Optional LLM compiler",
        items: (() => {
          let statusEl: HTMLElement | undefined;
          const renderLlmStatus = () => {
            if (!statusEl) return;
            const issues = compilerSetupIssues(settings.llm);
            statusEl.setText(issues.length
              ? `Not configured — missing: ${issues.join(", ")}. Leave blank if you compile through an MCP assistant (enable Allow MCP writes above instead).`
              : `Ready — built-in Compile changes will use ${settings.llm.model.trim()}.`);
          };
          return [
            {
              name: "Compiler status",
              searchable: false,
              render(row) {
                statusEl = row.descEl.createDiv();
                renderLlmStatus();
              },
            },
            {
              name: "API base URL",
              desc: "OpenAI-compatible HTTPS URL (or loopback http://127.0.0.1:...). When you run Compile changes, this provider receives the Markdown and paths of compiled source notes.",
              render(row) {
                row.addText(text => text.setPlaceholder("https://api.openai.com/v1").setValue(settings.llm.baseUrl).onChange(async value => {
                  settings.llm.baseUrl = value.trim();
                  renderLlmStatus();
                  await owner.applySettings();
                }));
              },
            },
            {
              name: "Model",
              desc: "Model ID supported by the configured endpoint (e.g. gpt-4.1-mini).",
              render(row) {
                row.addText(text => text.setPlaceholder("gpt-4.1-mini").setValue(settings.llm.model).onChange(async value => {
                  settings.llm.model = value.trim();
                  renderLlmStatus();
                  await owner.applySettings();
                }));
              },
            },
            {
              name: "API key",
              desc: "Stored locally in this device's Evidence Wiki MCP plugin settings.",
              render(row) {
                row.addText(text => {
                  text.inputEl.type = "password";
                  text.setPlaceholder("sk-...").setValue(settings.llm.apiKey).onChange(async value => {
                    if (value.includes("\n")) { new Notice("Enter a single API key"); return; }
                    settings.llm.apiKey = value.trim();
                    renderLlmStatus();
                    await owner.applySettings();
                  });
                });
              },
            },
          ];
        })(),
      },
    ];
  }
}
