import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { errorResponse, successResponse } from "./responses.js";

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

/**
 * The one consent step of every tool that creates something paid. Null when
 * the user agreed; else the response to return, and nothing was sent.
 * `confirm: true` passes without another question; otherwise the client's own
 * dialog asks, and a client without one gets `confirmation_required`.
 */
export async function askBeforePaying(
  server: McpServer,
  { tool, question, yes, confirm, data }: {
    tool: string; question: string; yes: string; confirm: boolean | undefined; data: Record<string, unknown>;
  }
) {
  if (confirm === true) return null;
  const answer = await askUser(server, question, yes);
  if (answer === "yes") return null;
  if (answer === "no") {
    return errorResponse("NOT_CONFIRMED", "The user did not confirm, so nothing was created or charged.", "Ask the user before trying again.");
  }
  return successResponse(
    { confirmation_required: true, sent: false, ...data },
    `${question} Nothing has been sent yet. Ask the user; if they agree, call ${tool} again with the same arguments and confirm: true.`
  );
}

/** The refusal when no price was served: a paid create without a stated price is never sent. */
export function noPrice(what: string, tool: string) {
  return errorResponse("PRICE_UNAVAILABLE", `Varity could not read the price of this ${what}. Nothing was created or charged.`, `Call ${tool} again in a minute.`);
}
