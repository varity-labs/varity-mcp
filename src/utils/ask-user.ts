import { z } from "zod";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { errorResponse, successResponse } from "./responses.js";

/**
 * Asks the user one yes/no question in the client's own dialog (MCP
 * elicitation). "unavailable": this client has no such dialog, so the caller
 * needs the tool's `confirm: true` argument. "unanswered": it has one, and the
 * question was not answered (it timed out, or the answer was unusable).
 */
export async function askUser(server: McpServer, message: string, yes: string): Promise<"yes" | "no" | "unavailable" | "unanswered"> {
  if (!server.server.getClientCapabilities()?.elicitation?.form) return "unavailable";
  try {
    const answer = await server.server.elicitInput({
      message,
      requestedSchema: { type: "object", properties: { confirm: { type: "boolean", title: yes } }, required: ["confirm"] },
    });
    return answer.action === "accept" && answer.content?.confirm === true ? "yes" : "no";
  } catch (err) {
    return err instanceof McpError && err.code === ErrorCode.MethodNotFound ? "unavailable" : "unanswered";
  }
}

/** What each paid tool's description and `confirm` input say about the consent step. */
export const ASKS_FIRST =
  "Before it creates something new, it states the price, when billing starts and the balance hold, and asks: nothing is created until the user agrees. " +
  "A client with its own dialog always asks the user there, also when confirm is true. " +
  "Any other client gets confirmation_required: show the user that price and call again with confirm: true only if they agree.";
export const confirmInput = z
  .boolean()
  .optional()
  .describe(
    "Set to true only after the user agreed to the price this tool stated (and to the setting names it lists, if any). " +
    "It replaces the question only in a client without its own dialog; a client that has one still asks the user."
  );
export const agreedMonthlyInput = z
  .number()
  .nonnegative()
  .optional()
  .describe("The monthly maximum in USD the user agreed to, as this tool stated it. With confirm: true, a higher price now is asked about again.");

/** The price a paid create is about to accept, and the argument that carries the one the user agreed to. */
export interface AskedPrice {
  amount: number;
  agreed: number | undefined;
  argument: "agreed_monthly_max_usd" | "agreed_hourly_usd";
}

/**
 * The one consent step of every tool that creates something paid. Null when
 * the user agreed; else the response to return, and nothing was sent. A client
 * with a dialog is always asked there: `confirm: true` only replaces the
 * question where no dialog exists, and not for more than the agreed price.
 */
export async function askBeforePaying(
  server: McpServer,
  { tool, question, yes, confirm, price, data }: {
    tool: string; question: string; yes: string; confirm: boolean | undefined; price: AskedPrice; data: Record<string, unknown>;
  }
) {
  const answer = await askUser(server, question, yes);
  if (answer === "yes") return null;
  if (answer === "no") {
    return errorResponse("NOT_CONFIRMED", "The user did not confirm, so nothing was created or charged.", "Ask the user before trying again.");
  }
  const higher = price.agreed !== undefined && price.amount > price.agreed;
  if (answer === "unavailable" && confirm === true && !higher) return null;
  const next = answer === "unanswered"
    ? `The question in the user's editor was not answered. When they are ready to answer it, call ${tool} again.`
    : `Ask the user; if they agree, call ${tool} again with the same arguments, ${price.argument}: ${price.amount} and confirm: true.`;
  return successResponse(
    { confirmation_required: true, sent: false, ...data },
    `${higher ? "The price is higher than the one the user agreed to. " : ""}${question} Nothing has been sent yet. ${next}`
  );
}

/** The refusal when no price was served: a paid create without a stated price is never sent. */
export function noPrice(what: string, tool: string) {
  return errorResponse("PRICE_UNAVAILABLE", `Varity could not read the price of this ${what}. Nothing was created or charged.`, `Call ${tool} again in a minute.`);
}
