import { protocolVersions, record, serverInfo, writeEnabledKey } from "./protocol.ts";

export type ProbeRequest = (message: Record<string, unknown>, version?: string) => Promise<{
  body: unknown;
  vaultHash?: string;
}>;

export async function testMcp(endpoint: string, vaultHash: string, request: ProbeRequest) {
  let version: string | undefined;
  let id = 0;
  const call = async (method: string, params?: Record<string, unknown>) => {
    const requestId = ++id;
    const { body, vaultHash: received } = await request({ jsonrpc: "2.0", id: requestId, method, params }, version);
    if (received !== vaultHash) throw new Error("MCP endpoint belongs to a different vault or sent no Vault identifier");
    if (!record(body) || body.jsonrpc !== "2.0" || body.id !== requestId || !record(body.result)) {
      throw new Error(`MCP ${method} failed`);
    }
    return body.result;
  };
  const session = await call("initialize", {
    protocolVersion: protocolVersions[0], capabilities: {}, clientInfo: { name: "course-wiki-self-test", version: serverInfo.version },
  });
  if (typeof session.protocolVersion !== "string" || !protocolVersions.includes(session.protocolVersion)) throw new Error("Unsupported MCP protocol version");
  version = session.protocolVersion;
  const canWrite = record(session._meta) ? session._meta[writeEnabledKey] : undefined;
  if (typeof canWrite !== "boolean") throw new Error("MCP endpoint did not report its write permission");
  const listed = await call("tools/list");
  const advertised = Array.isArray(listed.tools) ? listed.tools.filter(record) : [];
  for (const name of ["wiki_list_courses", "wiki_get_context"]) {
    if (!advertised.some(tool => tool.name === name)) throw new Error(`MCP endpoint is missing ${name}`);
  }
  const courses = await call("tools/call", { name: "wiki_list_courses", arguments: {} });
  if (courses.isError || !record(courses.structuredContent) || !Array.isArray(courses.structuredContent.items)) {
    throw new Error("MCP course listing failed");
  }
  return { endpoint, version, vaultMatches: true, canWrite, courseCount: courses.structuredContent.items.length };
}
