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
export function askBeforeChange(
  server: McpServer,
  change: {
    question: string; yes: string; confirm: boolean | undefined; refusal: string; data: Record<string, unknown>;
    /** The new price, when the change gives the app another one. */
    prices: AskedPrice[];
  }
) {
  return askBeforePaying(server, { tool: "this tool", nothing: "nothing was sent or changed", ...change });
}

/** What each paid tool's description and `confirm` input say about the consent step. */
export const ASKS_FIRST =
  "Before it creates something new, it states the price, when billing starts and the balance hold, and asks: nothing is created until the user agrees. " +
  "A client with its own dialog always asks the user there, also when confirm is true; if nobody answers, nothing is created. " +
  "Any other client gets confirmation_required with the price: show it to the user and, only if they agree, call again with confirm: true and the agreed price arguments that answer gives. " +
  "confirm: true without them creates nothing.";
export const confirmInput = z
  .boolean()
  .optional()
  .describe(
    "Set to true only after the user agreed to the price this tool stated (and to the setting names it lists, if any). " +
    "It counts only together with the agreed price arguments from that answer, and only in a client without its own dialog; a client that has one still asks the user."
  );
export const agreedMonthlyInput = z
  .number()
  .nonnegative()
  .optional()
  .describe("The monthly maximum in USD the user agreed to, copied from this tool's confirmation_required answer. confirm: true needs it, and it must be the exact price now: any other price is asked about again.");
/** varity_deploy states two plans, so it takes both of their prices. */
export const agreedPlanInputs = {
  agreed_monthly_max_usd: agreedMonthlyInput.describe(
    "The monthly maximum in USD the user agreed to, copied from this tool's confirmation_required answer: the largest plan's for a new app, the app's own for a replacement (0 when it is free). " +
    "confirm: true needs it, and it must be the exact price now: any other price is asked about again. confirm_replace: true needs it too; a higher price now is asked about again."
  ),
  agreed_largest_plan_usd: agreedMonthlyInput.describe(
    "Only for a replacement whose confirmation_required answer gives it: the largest plan's monthly maximum in USD the user agreed to, copied from that answer. " +
    "confirm_replace: true then needs it; a higher price now is asked about again."
  ),
  agreed_smallest_plan_usd: agreedMonthlyInput.describe(
    "For a new app: the smallest plan's monthly maximum in USD the user agreed to, copied from this tool's confirmation_required answer; it is also the amount held at the start. " +
    "confirm: true needs it, and it must be the exact price now: any other price is asked about again."
  ),
};

/** `varity_deploy` and the template tools take the same answer to the replacement question. */
export const confirmReplaceInput = z
  .boolean()
  .optional()
  .describe(
    "Set to true only after the user agrees to replace the app that already uses this name: " +
    "deploying to a live app name starts a new run on it. It does not agree to the price of a new app. " +
    "It counts only in a client without its own dialog and only together with the agreed price arguments " +
    "that the confirmation_required answer gives (0 for a free app); otherwise nothing is sent. A client that has a dialog still asks the user."
  );

/** The price a restart moves an app to: `varity_redeploy` and `varity_set_env` need it only when that is not what it pays now, or when its billing had stopped. */
export const agreedRestartInput = agreedMonthlyInput.describe(
  "Only when this tool's confirmation_required answer gives it: the app's monthly maximum in USD after the restart the user agreed to. confirm: true then needs it, exactly as given."
);

/** A price a paid create or replacement is about to accept, and the argument that carries the one the user agreed to. */
export interface AskedPrice {
  amount: number;
  agreed: number | undefined;
  argument: "agreed_monthly_max_usd" | "agreed_smallest_plan_usd" | "agreed_largest_plan_usd" | "agreed_hourly_usd" | "agreed_hold_usd";
  /** A replacement: a price that fell since the question is still agreed to. Any other price must be exact. */
  orLess?: true;
}

const isAgreed = ({ amount, agreed, orLess }: AskedPrice) => amount === agreed || (orLess === true && agreed !== undefined && amount < agreed);

/**
 * The one consent step of every tool that creates something paid or replaces a
 * live app. Null when the user agreed; else the response to return, and nothing
 * was sent. A client with a dialog is always asked there. Where no dialog
 * exists, `confirm: true` replaces the question only together with every agreed
 * price an earlier answer returned, each still the price now (`isAgreed`): alone,
 * it is a first call that nobody has seen a price for. Whether a person or the
 * assistant itself copied the prices back cannot be seen here.
 */
export async function askBeforePaying(
  server: McpServer,
  { tool, question, yes, confirm, prices, data, argument = "confirm", nothing = "nothing was created or charged", otherwise = "", refusal = "NOT_CONFIRMED" }: {
    tool: string; question: string; yes: string; confirm: boolean | undefined; prices: AskedPrice[]; data: Record<string, unknown>;
    /** The argument `confirm` came from, what a refusal says did not happen, and another way on. */
    argument?: "confirm" | "confirm_replace"; nothing?: string; otherwise?: string; refusal?: string;
  }
) {
  const other = prices.find((price) => price.agreed !== undefined && !isAgreed(price));
  const stated = `${other ? `The price is now ${usdExact(other.amount)}, not the agreed ${usdExact(other.agreed!)}. ` : ""}${question}`;
  const answer = await askUser(server, stated, yes);
  if (answer === "yes") return null;
  if (answer === "no") {
    return errorResponse(refusal, `The user did not confirm, so ${nothing}.`, "Ask the user before trying again.");
  }
  if (answer === "unanswered") return notAnswered(stated, nothing);
  if (confirm === true && prices.every(isAgreed)) return null;
  const again = [...prices.map(({ argument: name, amount }) => `${name}: ${amount}`), `${argument}: true`];
  return successResponse(
    { confirmation_required: true, sent: false, ...data },
    `${stated} Nothing has been sent yet. Ask the user; if they agree, call ${tool} again with the same arguments` +
    `${again.length > 1 ? `, ${again.slice(0, -1).join(", ")}` : ""} and ${again.at(-1)}.${otherwise}`
  );
}

/** The refusal when no price was served: a paid create without a stated price is never sent. `otherwise`: the way on when a retry does not help. */
export function noPrice(what: string, tool: string, otherwise = "") {
  return errorResponse("PRICE_UNAVAILABLE", `Varity could not read the price of this ${what}. Nothing was created or charged.`, `Call ${tool} again in a minute.${otherwise}`);
}
