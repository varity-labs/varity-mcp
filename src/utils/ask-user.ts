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

const hasDialog = (server: McpServer) => Boolean(server.server.getClientCapabilities()?.elicitation?.form);

/**
 * Asks the user one yes/no question in the client's own dialog (MCP
 * elicitation). "unavailable": this client has no such dialog, so the caller
 * needs the tool's `confirm: true` argument. "unanswered": it has one, and
 * nobody answered: it was cancelled (some clients do that by themselves when
 * no person is present), it failed, the time ran out, or the client ended the
 * tool call. The last one withdraws the question, so a late yes does nothing.
 */
export async function askUser(server: McpServer, message: string, yes: string): Promise<"yes" | "no" | "unavailable" | "unanswered"> {
  if (!hasDialog(server)) return "unavailable";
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
    "The monthly maximum in USD the user agreed to, copied from this tool's confirmation_required answer: the largest plan's for a new app (with the storage of an added database), the app's own for a replacement (0 when it is free). " +
    "confirm: true and confirm_replace: true need it, and it must be the exact price now: any other price is asked about again."
  ),
  agreed_largest_plan_usd: agreedMonthlyInput.describe(
    "Only for a replacement whose confirmation_required answer gives it: the largest plan's monthly maximum in USD the user agreed to, copied from that answer. " +
    "confirm_replace: true then needs it, and it must be the exact price now: any other price is asked about again."
  ),
  agreed_smallest_plan_usd: agreedMonthlyInput.describe(
    "For a new app: the smallest plan's monthly maximum in USD the user agreed to, copied from this tool's confirmation_required answer; it is also the amount held at the start. " +
    "confirm: true needs it, and it must be the exact price now: any other price is asked about again."
  ),
  agreed_static_site_usd: agreedMonthlyInput.describe(
    "For a new app from code: the monthly price in USD of a static site that the user agreed to (0 when it is free), copied from this tool's confirmation_required answer. " +
    "confirm: true then needs it, and it must be the exact price now: any other price is asked about again."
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
  argument: "agreed_monthly_max_usd" | "agreed_smallest_plan_usd" | "agreed_largest_plan_usd" | "agreed_static_site_usd" | "agreed_hourly_usd" | "agreed_hold_usd";
}

const isAgreed = ({ amount, agreed }: AskedPrice) => amount === agreed;

/** One question about a paid create, a replacement or a restart. */
export interface Question {
  tool: string; question: string; yes: string; confirm: boolean | undefined; prices: AskedPrice[]; data: Record<string, unknown>;
  files?: { argument: "confirm_upload" | "confirm_private_copy"; agreed?: boolean };
  settings?: { names: string[]; agreed?: string[] };
  /** The argument `confirm` came from, what a refusal says did not happen, and another way on. */
  argument?: "confirm" | "confirm_replace"; nothing?: string; otherwise?: string; refusal?: string;
  /** What ties one agreement to one machine or app, so that a repeat of the confirming call creates no second one. */
  key?: { argument: "idempotency_key" | "name"; value: string; given: boolean };
}
/** What a read of the app and its price leads to: a question, the response that ends the call, or nothing to ask. */
export type Asked = Question | ReturnType<typeof errorResponse> | ReturnType<typeof successResponse> | null;
/** What one tool call knows of the user's answers: how long they took, and what was agreed last. */
export interface Answers { answerMs: number; agreed?: string }

/** Sending local files and retaining a copy require distinct, explicit permission. */
export function folderQuestion(asked: Asked, scope: "upload" | "private_copy", consent: { confirm_upload?: boolean; confirm_private_copy?: boolean }): Asked {
  if (!asked || "content" in asked) return asked;
  const upload = scope === "upload";
  const argument = upload ? "confirm_upload" : "confirm_private_copy";
  const permission = upload ? "Send this folder's local files to Varity for upload?"
    : "Send this folder's local files to Varity and keep a private copy until the deployment is deleted?";
  return { ...asked, question: `${permission} ${asked.question}`, files: { argument, agreed: consent[argument] },
    data: { ...asked.data, file_permission: argument } };
}

/** The question of a restart, which `tool` cannot name in the settings and the restart tool alike. */
export const changeQuestion = (change: Omit<Question, "tool" | "nothing">): Question => ({ tool: "this tool", nothing: "nothing was sent or changed", ...change });

/**
 * The one consent step of every tool that creates something paid, replaces a
 * live app or restarts one. Null when the user agreed; else the response to
 * return, and nothing was sent. A yes in a dialog counts only for what the
 * dialog said: `read` reads the app and the price again after it, and whatever
 * changed meanwhile is asked about again. `answers` keeps that agreement for a
 * second gate of the same call, which then asks nothing.
 */
export async function askBeforePaying(server: McpServer, first: Asked, read?: () => Promise<Asked>, answers: Answers = { answerMs: 0 }) {
  for (let asked = first; ; asked = await read()) {
    if (!asked || "content" in asked) return asked;
    const said = JSON.stringify([asked.files?.argument, asked.question, asked.prices.map(({ amount }) => amount)]);
    if (said === answers.agreed) return null;
    const refusal = await askOnce(server, asked, answers);
    if (refusal) return refusal;
    answers.agreed = said;
    if (!read || !hasDialog(server)) return null;
  }
}

/**
 * A client with a dialog is always asked there. Where no dialog exists,
 * `confirm: true` replaces the question only together with every agreed price
 * an earlier answer returned, each exactly the price now, and its `key`: alone,
 * it is a first call that nobody has seen a price for. Whether a person or the
 * assistant itself copied the prices back cannot be seen here.
 */
async function askOnce(
  server: McpServer,
  { tool, question, yes, confirm, prices, data, key, files, settings, argument = "confirm", nothing = "nothing was created or charged", otherwise = "", refusal = "NOT_CONFIRMED" }: Question,
  answers: Answers
) {
  const changed = answers.agreed === undefined ? "" : "Something changed after your answer, so please answer again. ";
  const other = prices.find((price) => price.agreed !== undefined && !isAgreed(price));
  const stated = `${changed}${other ? `The price is now ${usdExact(other.amount)}, not the agreed ${usdExact(other.agreed!)}. ` : ""}${question}`;
  const askedAt = Date.now();
  const answer = await askUser(server, stated, yes);
  if (answer === "yes") {
    answers.answerMs += Date.now() - askedAt;
    return null;
  }
  if (answer === "no") {
    return errorResponse(refusal, `The user did not confirm, so ${nothing}.`, "Ask the user before trying again.");
  }
  if (answer === "unanswered") return notAnswered(stated, nothing);
  const sameKeys = !settings || (settings.names.length === settings.agreed?.length &&
    settings.names.every((name, i) => name === settings.agreed?.[i]));
  if (confirm === true && prices.every(isAgreed) && key?.given !== false && (!files || files.agreed === true) && sameKeys) return null;
  const again = [...prices.map(({ argument: name, amount }) => `${name}: ${amount}`), ...(key ? [`${key.argument}: "${key.value}"`] : []),
    ...(settings ? [`agreed_env_keys: ${JSON.stringify(settings.names)}`] : []),
    ...(files ? [`${files.argument}: true`] : []), `${argument}: true`];
  return successResponse(
    { confirmation_required: true, sent: false, ...data, ...(settings ? { keys: settings.names } : {}), ...(key ? { [key.argument]: key.value } : {}) },
    `${stated} Nothing has been sent yet. Ask the user; if they agree, call ${tool} again with the same arguments` +
    `${again.length > 1 ? `, ${again.slice(0, -1).join(", ")}` : ""} and ${again.at(-1)}.${otherwise}`
  );
}

/** The refusal when no price was served: a paid create without a stated price is never sent. `otherwise`: the way on when a retry does not help. */
export function noPrice(what: string, tool: string, otherwise = "") {
  return errorResponse("PRICE_UNAVAILABLE", `Varity could not read the price of this ${what}. Nothing was created or charged.`, `Call ${tool} again in a minute.${otherwise}`);
}
