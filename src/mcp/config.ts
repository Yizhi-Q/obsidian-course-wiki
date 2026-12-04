export const defaultPort = 37215;
export const pathHeader = "x-course-wiki-vault";

export function bridgeRoot(root: string, windows: boolean) {
  return windows ? root.replaceAll("/", "\\").toLowerCase() : root;
}

export function validPort(port: number) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export const defaultNodeCommand = "node";

export interface McpConfigSettings {
  port: number;
  token: string;
  nodeCommand: string;
  stdioEntry: string;
}

export function mcpConfig(settings: McpConfigSettings, root: string, kind: "stdio" | "http", format: "json" | "codex", configDir?: string) {
  const url = `http://127.0.0.1:${settings.port}/mcp`;
  const command = settings.nodeCommand || defaultNodeCommand;
  const windows = /^(?:[a-z]:[\\/]|[\\]{2})/i.test(root);
  const entry = settings.stdioEntry || (windows ? "C:\\path\\to\\course-wiki-mcp.mjs" : "/path/to/course-wiki-mcp.mjs");
  const args = [entry, "--vault", root, "--port", String(settings.port)];
  if (configDir) args.push("--config-dir", configDir);
  const env = settings.token ? { COURSE_WIKI_TOKEN: "${COURSE_WIKI_TOKEN}" } : undefined;
  if (format === "codex") {
    return kind === "stdio"
      ? `[mcp_servers.course-wiki]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n${settings.token ? 'env_vars = ["COURSE_WIKI_TOKEN"]\n' : ""}`
      : `[mcp_servers.course-wiki]\nurl = ${JSON.stringify(url)}\n${settings.token ? 'bearer_token_env_var = "COURSE_WIKI_TOKEN"\n' : ""}`;
  }
  const server = kind === "stdio"
    ? { type: "stdio", command, args, ...(env ? { env } : {}) }
    : { type: "http", url, ...(settings.token ? { headers: { Authorization: "Bearer ${COURSE_WIKI_TOKEN}" } } : {}) };
  return JSON.stringify({ mcpServers: { "course-wiki": server } }, null, 2);
}
