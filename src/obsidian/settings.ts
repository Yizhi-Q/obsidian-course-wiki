import { Notice, PluginSettingTab, Setting, type App } from "obsidian";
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

export class WikiSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly owner: CourseWikiPlugin) {
    super(app, owner);
  }

  display() {
    const { containerEl, owner } = this;
    const settings = owner.settings;
    containerEl.empty();
    new Setting(containerEl).setName("MCP server").setHeading();
    if (owner.desktopMcp) {
      new Setting(containerEl).setName("Enable HTTP server").addToggle(toggle => toggle.setValue(settings.mcpEnabled).onChange(async value => {
        settings.mcpEnabled = value;
        await owner.applySettings("http");
      }));
      new Setting(containerEl).setName("Loopback port").addText(text => text.setValue(String(settings.port)).onChange(async value => {
        const port = Number(value.trim());
        if (!validPort(port)) return;
        settings.port = port;
        await owner.applySettings("http");
      }));
      new Setting(containerEl).setName("Bearer token").setDesc("Optional. Set COURSE_WIKI_TOKEN in clients that use it.").addText(text => {
        text.inputEl.type = "password";
        text.setValue(settings.token).onChange(async value => {
          settings.token = value.trim();
          await owner.applySettings("http");
        });
      });
      new Setting(containerEl).setName("Allow MCP writes").setDesc("Permit tools to write course wiki Markdown and its dependency state.").addToggle(toggle => toggle.setValue(settings.allowMcpWrite).onChange(async value => {
        settings.allowMcpWrite = value;
        await owner.applySettings();
      }));
      new Setting(containerEl).setName("Node executable").setDesc("Use an absolute path if your MCP client has a different PATH.").addText(text => text.setValue(settings.nodeCommand).onChange(async value => {
        settings.nodeCommand = value.trim();
        await owner.applySettings();
      }));
      new Setting(containerEl).setName("Stdio entry").setDesc("Absolute path to course-wiki-mcp.mjs. Download it from GitHub Releases or build it from source in dist/.").addText(text => text.setValue(settings.stdioEntry).onChange(async value => {
        settings.stdioEntry = value.trim();
        await owner.applySettings();
      }));
    } else {
      containerEl.createEl("p", { text: mobileMcpNotice });
    }
    new Setting(containerEl).setName("Indexing").setHeading();
    new Setting(containerEl).setName("Additional excluded directories").setDesc("Enter directory names or * globs separated by commas or newlines.").addTextArea(text => text.setValue(settings.exclusions.join("\n")).onChange(async value => {
      settings.exclusions = value.split(/[\n,]/).map(item => item.trim()).filter(Boolean);
      await owner.applySettings("index");
    }));
    new Setting(containerEl).setName("Optional LLM compiler").setHeading();
    new Setting(containerEl).setName("API base URL").setDesc("When you run compilation, the configured provider receives the Markdown and paths of the source notes being compiled.").addText(text => text.setValue(settings.llm.baseUrl).onChange(async value => {
      settings.llm.baseUrl = value.trim();
      await owner.applySettings();
    }));
    new Setting(containerEl).setName("Model").addText(text => text.setValue(settings.llm.model).onChange(async value => {
      settings.llm.model = value.trim();
      await owner.applySettings();
    }));
    new Setting(containerEl).setName("API key").setDesc("Stored in this device's Course Wiki plugin settings.").addText(text => {
      text.inputEl.type = "password";
      text.setValue(settings.llm.apiKey).onChange(async value => {
        if (value.includes("\n")) { new Notice("Enter a single API key"); return; }
        settings.llm.apiKey = value.trim();
        await owner.applySettings();
      });
    });
  }
}
