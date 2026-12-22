import { z } from "zod";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { INFRASTRUCTURE } from "./endpoints.js";
import { usdExact } from "./money.js";
import { withProgress } from "./progress.js";
import { callSignal } from "./public-api.js";
import { errorResponse, successResponse } from "./responses.js";

/** How long the user has to answer: the SDK default of 60 s is too short to read a price and decide. */
const ANSWER_TIMEOUT_MS = 240_000;

/**
 * Asks the user one yes/no question in the client's own dialog (MCP
 * elicitation). "unavailable": this client has no such dialog, so the caller
 * needs the tool's `confirm: true` argument. "unanswered": it has one, and
 * nobody answered: it was cancelled (some clients do that by themselves when
 * no person is present), it failed, the time ran out, or the client ended the
 * tool call. The last one withdraws the question, so a late yes does nothing.
 */
export async function askUser(server: McpServer, message: string, yes: string): Promise<"yes" | "no" | "unavailable" | "unanswered"> {
  if (!server.server.getClientCapabilities()?.elicitation?.form) return "unavailable";
  try {
    const answer = await withProgress("Waiting for you to answer the question.", () => server.server.elicitInput(
      { message, requestedSchema: { type: "object", properties: { confirm: { type: "boolean", title: yes } } } },
      { timeout: ANSWER_TIMEOUT_MS, signal: callSignal() }
    ));
    if (answer.action === "cancel") return "unanswered";
    return answer.action === "accept" && answer.content?.confirm === true ? "yes" : "no";
  } catch (err) {
    return err instanceof McpError && err.code === ErrorCode.MethodNotFound ? "unavailable" : "unanswered";
  }
}

/** The answer after an unanswered dialog; the same call can only work where the user sees the question. */
export function notAnswered(question: string, nothingDone: string) {
  return errorResponse(
    "QUESTION_NOT_ANSWERED",
    `This question was cancelled or not answered in the user's client, so ${nothingDone}: "${question}"`,
    "Tell the user. confirm: true does not replace the question in a client that has its own dialogs. " +
    "If the user saw it, call the tool again when they are ready to answer. If no question appeared, for example in an autopilot or unattended session, " +
    `do not repeat the call there: the user can do this in a normal session, or in the Varity dashboard at ${INFRASTRUCTURE.DASHBOARD}.`
  );
}

/**
 * The consent step of a change to an app the user already has. Null when the
 * user agreed; else the response to return, and nothing was sent.
 */
export async function askBeforeChange(
  server: McpServer,
  { question, yes, confirm, refusal, data }: {
    question: string; yes: string; confirm: boolean | undefined; refusal: string; data: Record<string, unknown>;
  }
) {
  const answer = await askUser(server, question, yes);
  if (answer === "no") {
    return errorResponse(refusal, "The user did not confirm, so nothing was sent.", "Ask the user before trying again.");
  }
  if (answer === "unanswered") return notAnswered(question, "nothing was sent or changed");
  if (answer === "yes" || confirm === true) return null;
  return successResponse(
    { confirmation_required: true, ...data, sent: false },
    `${question} Nothing has been sent yet. Ask the user; if they agree, call this tool again with the same arguments and confirm: true.`
  );
}

/** What each paid tool's description and `confirm` input say about the consent step. */
export const ASKS_FIRST =
  "Before it creates something new, it states the price, when billing starts and the balance hold, and asks: nothing is created until the user agrees. " +
  "A client with its own dialog always asks the user there, also when confirm is true; if nobody answers, nothing is created. " +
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
/** varity_deploy states two plans, so it takes both of their prices. */
export const agreedPlanInputs = {
  agreed_monthly_max_usd: agreedMonthlyInput.describe(
    "The largest plan's monthly maximum in USD the user agreed to, as stated in the question. With confirm: true, a higher price now is asked about again."
  ),
  agreed_smallest_plan_usd: agreedMonthlyInput.describe(
    "The smallest plan's monthly maximum in USD the user agreed to, as stated in the question; it is also the amount held at the start. With confirm: true, a higher price now is asked about again."
  ),
};

/** A price a paid create is about to accept, and the argument that carries the one the user agreed to. */
export interface AskedPrice {
  amount: number;
  agreed: number | undefined;
  argument: "agreed_monthly_max_usd" | "agreed_smallest_plan_usd" | "agreed_hourly_usd";
}

/**
 * The one consent step of every tool that creates something paid. Null when
 * the user agreed; else the response to return, and nothing was sent. A client
 * with a dialog is always asked there: `confirm: true` only replaces the
 * question where no dialog exists, and not for more than the agreed price.
 */
export async function askBeforePaying(
  server: McpServer,
  { tool, question, yes, confirm, prices, data }: {
    tool: string; question: string; yes: string; confirm: boolean | undefined; prices: AskedPrice[]; data: Record<string, unknown>;
  }
) {
  const raised = prices.find(({ amount, agreed }) => agreed !== undefined && amount > agreed);
  const stated = `${raised ? `The price is now above the agreed ${usdExact(raised.agreed!)}. ` : ""}${question}`;
  const answer = await askUser(server, stated, yes);
  if (answer === "yes") return null;
  if (answer === "no") {
    return errorResponse("NOT_CONFIRMED", "The user did not confirm, so nothing was created or charged.", "Ask the user before trying again.");
  }
  if (answer === "unanswered") return notAnswered(stated, "nothing was created or charged");
  if (confirm === true && !raised) return null;
  return successResponse(
    { confirmation_required: true, sent: false, ...data },
    `${stated} Nothing has been sent yet. Ask the user; if they agree, call ${tool} again with the same arguments, ` +
    `${prices.map(({ argument, amount }) => `${argument}: ${amount}`).join(", ")} and confirm: true.`
  );
}

/** The refusal when no price was served: a paid create without a stated price is never sent. */
export function noPrice(what: string, tool: string) {
  return errorResponse("PRICE_UNAVAILABLE", `Varity could not read the price of this ${what}. Nothing was created or charged.`, `Call ${tool} again in a minute.`);
}
