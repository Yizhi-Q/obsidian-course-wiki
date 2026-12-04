import { Notice, PluginSettingTab, Setting, type App, type SettingDefinitionEmpty, type SettingDefinitionGroup, type SettingDefinitionRender } from "obsidian";
import type { LlmSettings } from "../core/llm-compiler.ts";
import { defaultNodeCommand, defaultPort, validPort, type McpConfigSettings } from "../mcp/config.ts";
import type CourseWikiPlugin from "./main.ts";

export interface WikiSettings extends McpConfigSettings {
  mcpEnabled: boolean;
  allowMcpWrite: boolean;
  exclusions: string[];
  llm: LlmSettings;
}

export const mobileMcpNotice = "Local MCP server runs on desktop (macOS / Windows / Linux). Search, verification, and optional BYOK compilation work natively on mobile.";

export const defaults: WikiSettings = {
  mcpEnabled: true,
  port: defaultPort,
  token: "",
  allowMcpWrite: false,
  exclusions: [],
  nodeCommand: defaultNodeCommand,
  stdioEntry: "",
  llm: { baseUrl: "", apiKey: "", model: "" },
};

type SettingsRow = SettingDefinitionEmpty | (Omit<SettingDefinitionRender, "render"> & { render: (setting: Setting) => void });
type SettingsGroup = Omit<SettingDefinitionGroup, "items"> & { items: SettingsRow[] };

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
            render(row) {
              row.addText(text => text.setValue(String(settings.port)).onChange(async value => {
                const port = Number(value.trim());
                if (!validPort(port)) return;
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
            desc: "Permit tools to write course wiki Markdown and its dependency state.",
            render(row) {
              row.addToggle(toggle => toggle.setValue(settings.allowMcpWrite).onChange(async value => {
                settings.allowMcpWrite = value;
                await owner.applySettings();
              }));
            },
          },
          {
            name: "Node executable",
            desc: "Use an absolute path if your MCP client has a different PATH.",
            render(row) {
              row.addText(text => text.setValue(settings.nodeCommand).onChange(async value => {
                settings.nodeCommand = value.trim();
                await owner.applySettings();
              }));
            },
          },
          {
            name: "Stdio entry",
            desc: "Absolute path to dist/course-wiki-mcp.mjs after building from source.",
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
        items: [
          {
            name: "API base URL",
            desc: "When you run compilation, the configured provider receives the Markdown and paths of the source notes being compiled.",
            render(row) {
              row.addText(text => text.setValue(settings.llm.baseUrl).onChange(async value => {
                settings.llm.baseUrl = value.trim();
                await owner.applySettings();
              }));
            },
          },
          {
            name: "Model",
            render(row) {
              row.addText(text => text.setValue(settings.llm.model).onChange(async value => {
                settings.llm.model = value.trim();
                await owner.applySettings();
              }));
            },
          },
          {
            name: "API key",
            desc: "Stored in this device's Course Wiki plugin settings.",
            render(row) {
              row.addText(text => {
                text.inputEl.type = "password";
                text.setValue(settings.llm.apiKey).onChange(async value => {
                  if (value.includes("\n")) { new Notice("Enter a single API key"); return; }
                  settings.llm.apiKey = value.trim();
                  await owner.applySettings();
                });
              });
            },
          },
        ],
      },
    ];
  }
}
