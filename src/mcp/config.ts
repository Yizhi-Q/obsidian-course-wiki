export const defaultPort = 37215;
export const pathHeader = "x-course-wiki-vault";

export function bridgeRoot(root: string, windows: boolean) {
  return windows ? root.replaceAll("/", "\\").toLowerCase() : root;
}

export function validPort(port: number) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export const defaultNodeCommand = "node";
export const npmCliPackage = "obsidian-course-wiki";
export const missingStdioEntry = (entry: string) => {
  const path = entry.trim().replaceAll("\\", "/");
  return !path || /^(?:[a-z]:)?\/path\/to\/course-wiki-mcp\.mjs$/i.test(path);
};
export type McpConfigFormat = "json" | "codex" | "antigravity";

export interface McpConfigSettings {
  port: number;
  token: string;
  nodeCommand: string;
  stdioEntry: string;
}

export function mcpConfig(settings: McpConfigSettings, root: string, kind: "stdio" | "http", format: McpConfigFormat, configDir?: string) {
  const url = `http://127.0.0.1:${settings.port}/mcp`;
  const useNpx = settings.stdioEntry.trim() === "npx";
  const command = useNpx ? "npx" : settings.nodeCommand || defaultNodeCommand;
  const windows = /^(?:[a-z]:[\\/]|[\\]{2})/i.test(root);
  const entry = missingStdioEntry(settings.stdioEntry) ? (windows ? "C:\\path\\to\\course-wiki-mcp.mjs" : "/path/to/course-wiki-mcp.mjs") : settings.stdioEntry;
  const args = [...(useNpx ? ["--yes", "--", npmCliPackage] : [entry]), "--vault", root, "--port", String(settings.port)];
  if (configDir) args.push("--config-dir", configDir);
  if (format === "codex") {
    return kind === "stdio"
      ? `[mcp_servers.course-wiki]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n${settings.token ? 'env_vars = ["COURSE_WIKI_TOKEN"]\n' : ""}`
      : `[mcp_servers.course-wiki]\nurl = ${JSON.stringify(url)}\n${settings.token ? 'bearer_token_env_var = "COURSE_WIKI_TOKEN"\n' : ""}`;
  }
  const antigravity = format === "antigravity";
  const token = antigravity ? "YOUR_COURSE_WIKI_TOKEN" : "${COURSE_WIKI_TOKEN}";
  const env = settings.token ? { COURSE_WIKI_TOKEN: token } : undefined;
  const headers = settings.token ? { Authorization: `Bearer ${token}` } : undefined;
  const server = kind === "stdio"
    ? { ...(antigravity ? {} : { type: "stdio" }), command, args, env }
    : { ...(antigravity ? { serverUrl: url } : { type: "http", url }), headers };
  return JSON.stringify({ mcpServers: { "course-wiki": server } }, null, 2);
}
