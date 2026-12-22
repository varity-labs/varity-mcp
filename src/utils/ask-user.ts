import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * Asks the user one yes/no question in the client's own dialog (MCP
 * elicitation). "unavailable" when the client cannot ask, or says it can but
 * fails to answer: the caller then needs the tool's `confirm: true` argument.
 */
export async function askUser(server: McpServer, message: string, yes: string): Promise<"yes" | "no" | "unavailable"> {
  if (!server.server.getClientCapabilities()?.elicitation) return "unavailable";
  try {
    const answer = await server.server.elicitInput({
      message,
      requestedSchema: { type: "object", properties: { confirm: { type: "boolean", title: yes } }, required: ["confirm"] },
    });
    return answer.action === "accept" && answer.content?.confirm === true ? "yes" : "no";
  } catch {
    return "unavailable";
  }
}
