import { Modal, Notice, Setting, type Editor } from "obsidian";
import { captureContext, type ContextScope, type SharedContext } from "./context.ts";
import type CourseWikiPlugin from "./main.ts";

export function previewContext(owner: CourseWikiPlugin, shared: SharedContext, editor: Editor, path: string, scope: ContextScope) {
  if (!owner.mcpUrl) { new Notice("Start the MCP server in Evidence Wiki MCP settings first."); return; }
  const note = owner.wiki.noteContext(path);
  if (!note) { new Notice("Choose an indexed Markdown note. Check indexed folders and exclusions in settings."); return; }
  const from = editor.getCursor(scope === "selection" ? "from" : "head");
  const capture = captureContext(editor.getValue(), scope, from, editor.getCursor("to"));
  if (!capture) {
    new Notice(scope === "heading" ? "Place the cursor under a Markdown heading." : "Choose non-empty note text to share.");
    return;
  }
  const related = [...new Set([...note.citingPages, ...note.sources.filter(s => s.status === "current").map(s => s.path)])].slice(0, 10);
  const modal = new Modal(owner.app);
  modal.setTitle("Share editor context with MCP");
  const body = modal.contentEl;
  body.createEl("p", { text: "The first client to call wiki_get_context within five minutes receives this snapshot, including unsaved edits. Any client with server access can read it. Sharing replaces the previous snapshot." });
  body.createEl("strong", { text: path + " · " + scope + " · L" + capture.line_start + "–" + capture.line_end });
  if (capture.truncated) body.createEl("p", { text: "Truncated to fit the 8,000 character limit. Only the preview below will be shared." });
  body.createEl("pre", { cls: "course-wiki-context-preview", text: capture.text });
  let includeRelated = false;
  if (related.length) {
    new Setting(body).setName("Include related citation paths").setDesc(related.join(" · "))
      .addToggle(toggle => toggle.setValue(false).onChange(value => { includeRelated = value; }));
  }
  new Setting(body)
    .addButton(button => button.setButtonText("Cancel").onClick(() => modal.close()))
    .addButton(button => button.setButtonText("Share once").setCta().onClick(() => {
      modal.close();
      if (!owner.mcpUrl || !owner.wiki.noteContext(path)) { new Notice("Context unavailable. Open the preview again."); return; }
      shared.share({ ...capture, path, related: includeRelated ? related : [] });
      new Notice("Context ready for one read. Run Revoke shared context to cancel.");
    }));
  modal.open();
  return modal;
}
