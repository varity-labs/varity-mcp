import { createHash } from "node:crypto";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getDeployment, getPublicProfilePricing, VarityPublicApiError, type PublicDeployment } from "../utils/public-api.js";
import { INFRASTRUCTURE } from "../utils/endpoints.js";
import { monthlyMaximum, usd } from "../utils/money.js";
import { noPrice, type Answers, type Asked, type AskedPrice, type Question } from "../utils/ask-user.js";
import { errorResponse } from "../utils/responses.js";
import { deploymentRef } from "../utils/deployment-ref.js";
import { isDeploymentId } from "../utils/exact-deployment.js";
import { servingLabel, servingStatus } from "../utils/serving-status.js";

/**
 * What a deploy or a restart costs and holds, in plain words, and the question
 * before a live app is replaced at that price. Every amount is
 * read from the served price of the call. No route serves the deletion minimum.
 * Usage itself is not rounded up. The hold rules
 * are billing-meter's: one month's maximum per app and month, shared by that
 * month's runs except in the month's last two hours (`gateway_reserved_backing`),
 * settled on a 15-minute cycle after the app stops, which can wait one cycle.
 */

/** What a start holds, and when it is released. */
const holds = (amount: string) => `Varity holds one month's price from your balance (${amount}) and releases what you do not use, usually within 30 minutes after the app stops.`;

/** What running time costs. An app that is free when it is deleted owes no minimum. */
export const RUNNING_TIME = "for running time, subject to a minimum charge when you delete a paid app";

export interface DeployPrice {
  app_monthly_max_usd: number;
  smallest_plan: string;
  /** With the storage of an added database when the deploy is from code. */
  largest_plan_monthly_max_usd: number;
  largest_plan: string;
  /** This account's price for one more static site; absent for an image, like the next one. */
  static_site_monthly_usd?: number;
  /** The storage of a database that Varity adds when the code uses one, which the smallest plan price does not include. */
  database_storage?: { gb: number; monthly_usd: number };
}

function maximum(data: Record<string, unknown>): number {
  if (typeof data.monthly_max_usd !== "number" || !Number.isFinite(data.monthly_max_usd) || data.monthly_max_usd < 0) throw new Error("no price served");
  return data.monthly_max_usd;
}

function planName(data: Record<string, unknown>): string {
  const name = (data.preset as { name?: unknown } | undefined)?.name;
  if (typeof name !== "string" || !name) throw new Error("no plan served");
  return name;
}

interface LargestPlan { monthly_max_usd: number; name: string; database?: DeployPrice["database_storage"] }

/** The largest plan with `volumeGb` of storage; for code also the price list's storage of an added database, which its price then includes. */
async function readLargest(volumeGb: number | undefined, code: boolean): Promise<LargestPlan> {
  const served = await getPublicProfilePricing("web-app", { persistent_gb: volumeGb, preset: "pro", ...(code ? { services: "postgres" } : {}) });
  const plan = { monthly_max_usd: maximum(served), name: planName(served) };
  if (!code) return plan;
  const [added] = (served.attached_services ?? []) as { storage_gb?: unknown; monthly_amount_usd?: unknown }[];
  if (typeof added?.storage_gb !== "number" || !Number.isSafeInteger(added.storage_gb) || added.storage_gb <= 0 ||
      typeof added.monthly_amount_usd !== "number" || !Number.isFinite(added.monthly_amount_usd) || added.monthly_amount_usd <= 0) {
    throw new Error("no storage price served");
  }
  return { ...plan, database: { gb: added.storage_gb, monthly_usd: added.monthly_amount_usd } };
}

/** The static-site price of this account: only a quote for the account is this user's price (FX-1). */
async function readStaticSite(): Promise<number> {
  const site = await getPublicProfilePricing("static-site");
  if (site.quote_scope !== "account") throw new Error("no price served for this account");
  return maximum(site);
}

/** The served price of a deploy about to start; throws when any part of it cannot be read. */
export async function readDeployPrice(image: boolean, volumeGb: number | undefined): Promise<DeployPrice> {
  const [smallest, largest, site] = await Promise.all([
    getPublicProfilePricing("web-app", { persistent_gb: volumeGb }),
    readLargest(volumeGb, !image),
    image ? undefined : readStaticSite(),
  ]);
  return {
    app_monthly_max_usd: maximum(smallest),
    smallest_plan: planName(smallest),
    largest_plan_monthly_max_usd: largest.monthly_max_usd,
    largest_plan: largest.name,
    ...(site === undefined ? {} : { static_site_monthly_usd: site, database_storage: largest.database }),
  };
}

/**
 * The highest plan a live app's new version can take, with its storage; throws
 * when it cannot be read. The storage of a database the app already has is
 * added at its served price.
 */
async function readLargestPlan(app: PublicDeployment, addedGb: number): Promise<LargestPlan> {
  const largest = await readLargest(addedGb, false);
  const attachedGb = app.billing?.persistentStorageGb === undefined ? 0 : app.billing.persistentStorageGb;
  if (typeof attachedGb !== "number" || !Number.isSafeInteger(attachedGb) || attachedGb < 0) throw new Error("Invalid storage quantity");
  const rate = attachedGb > 0 ? positiveE8(app.billing?.storageUsdPerGbMonthE8) : 0;
  if (rate === null) throw new Error("Missing storage price");
  const attached = attachedGb * rate;
  if (!Number.isSafeInteger(attached)) throw new Error("Invalid storage price");
  const attachedUsd = attached / 1e8;
  const monthly = Math.round((largest.monthly_max_usd + attachedUsd) * 100) / 100;
  if (!Number.isFinite(monthly)) throw new Error("Invalid storage total");
  return { ...largest, monthly_max_usd: monthly };
}

/** The price an accepted new deploy was agreed at: the answer's `price` and its sentence. Empty for a replaced app. */
export function acceptedPrice(price: DeployPrice | undefined): { data: { price?: DeployPrice }; text: string } {
  if (!price) return { data: {}, text: "" };
  const site = price.static_site_monthly_usd;
  return {
    data: { price },
    text:
      ` Price: ${monthlyMaximum(price.app_monthly_max_usd)} on ${price.smallest_plan}, at most ${usd(price.largest_plan_monthly_max_usd)}/month on ${price.largest_plan}` +
      `${typeof site === "number" ? `; as a static site ${site === 0 ? "free right now" : `${usd(site)}/month`}` : ""}.`,
  };
}

/** The price of a database's storage; "" for an image, which brings none. */
const databaseStorage = (when: string, storage: DeployPrice["database_storage"]) =>
  storage ? `${when} a database, its ${storage.gb} GB of storage adds ${usd(storage.monthly_usd)}/month.` : "";
/** Said after a largest amount that has that storage in it. */
const included = (storage: DeployPrice["database_storage"]) => (storage ? ", database storage included" : "");

/** When an app's billing starts, what a paid start holds and when that is released. */
function appTerms(held: string): string {
  return `Billing starts when the app is live. You pay ${RUNNING_TIME}. When it starts, ${holds(held)}`;
}

/** The price and terms of a template deploy, from its served catalog price. */
export function templateTerms(monthlyUsd: number): string {
  return `It costs up to ${usd(monthlyUsd)}/month (USD). ${appTerms(usd(monthlyUsd))}`;
}

/** The question before a new app is created: the price, when billing starts, what is held and when it is released. */
export function newAppQuestion(appName: string, price: DeployPrice, volumeGb: number | undefined): string {
  const site = price.static_site_monthly_usd;
  return [
    `Deploy ${appName}?`,
    site === undefined ? "It costs" : "An app with a server costs",
    `up to ${usd(price.app_monthly_max_usd)}/month (USD) on the smallest plan (${price.smallest_plan})${volumeGb ? `, with ${volumeGb} GB of storage` : ""}.`,
    databaseStorage("If the code uses", price.database_storage),
    `If the app needs a larger plan, it costs at most ${usd(price.largest_plan_monthly_max_usd)}/month (${price.largest_plan})${included(price.database_storage)}.`,
    site === undefined ? "" : `A static site (only files, no server) ${site === 0 ? "is free on this account right now" : `costs ${usd(site)}/month on this account`}.`,
    appTerms(`${usd(price.app_monthly_max_usd)} on ${price.smallest_plan}`),
  ].filter(Boolean).join(" ");
}

/** The attached services of a live app that keep data on disk; null when that was not served. */
function storedData(app: PublicDeployment): { names: string[]; redis: boolean } | null {
  const attached = app.resource_profile?.attached_resources;
  return attached ? {
    names: attached.filter((service) => (service.size_gb ?? 0) > 0).map((service) => service.service ?? "a database"),
    redis: attached.some(({ service }) => service === "redis"),
  } : null;
}

const STAYS_ONLINE = "The current copy stays in place; visitors move to the new copy when it is ready.";
const MAY_BE_AWAY = "The app may be away for a short time.";
const FILES_LOST = "Files the app wrote while running are lost.";

/**
 * What visitors notice when a live app restarts or gets a new version; "" for
 * a static site and an app that does not run. The old copy serves until the new
 * one is ready, except where the platform updates the app in place: with an
 * attached service that stores data, and after a settings change.
 */
function visitors(app: PublicDeployment, settingsChange = false): string {
  if (app.runtime === "static" || app.billing?.state === "stopped") return "";
  const data = storedData(app);
  if (settingsChange || !data) return MAY_BE_AWAY;
  return data.names.length ? "The app stops for a short time while it restarts." : STAYS_ONLINE;
}

/** What a restart does to the stored data. */
function restartData(app: PublicDeployment): string {
  if (app.runtime === "static") return "";
  const data = storedData(app);
  if (!data) return "If the app has a database, its data is kept.";
  if (data.names.length) return `The app's data in ${data.names.join(" and ")} is kept.`;
  return data.redis ? `What Redis holds in memory can be lost. ${FILES_LOST}` : FILES_LOST;
}

/**
 * What a new version of a live app does to its data. Whether the new code still
 * uses the attached database is not known here; the platform refuses a version
 * that leaves it out (409 `persistent_data_would_be_lost`) and keeps the app as
 * it is. Redis stores nothing on disk, so a version without it is not refused,
 * and no deploy of this server can name it.
 */
function replaceData(app: PublicDeployment): string {
  if (app.runtime === "static") return "";
  const data = storedData(app);
  if (!data) return "Varity could not read whether the app has a database: if it does, Varity refuses a new version without it, and the running version stays.";
  const { names, redis } = data;
  return [
    names.length > 0 && `The app's data in ${names.join(" and ")} is kept: Varity refuses a new version without ${names.length > 1 ? "them" : "it"}, and the running version stays.`,
    redis && "The app uses Redis, which this tool cannot add: the new version runs without it. To keep Redis, use the Varity CLI or dashboard.",
    !names.length && FILES_LOST,
  ].filter(Boolean).join(" ");
}

/** Either storage signal rules out replacement, not a restart of the saved release. */
export function hasOwnVolume(app: PublicDeployment) {
  return app.own_volume === true || (app.resource_profile?.persistent_storage_gb ?? 0) > 0;
}

function ownVolumeRefusal(name: string, app: PublicDeployment, action: string) {
  if (!hasOwnVolume(app)) return null;
  const gb = app.resource_profile?.persistent_storage_gb ?? 0;
  return errorResponse(
    app.own_volume === true ? "OWN_VOLUME_UNSUPPORTED" : "APP_HAS_OWN_VOLUME",
    `${name} keeps its data on its own ${gb > 0 ? `${gb} GB ` : ""}volume. Varity cannot replace it with a new version. Nothing was sent or changed.`,
    `${action} To restart the saved release in place, use varity_redeploy. Deleting the original permanently deletes its data.`
  );
}

/** A live app's price now and after its next start. */
function priceChange(billing: Billing, now: number, next: number): string {
  if (billing?.state === "stopped") return `Its billing has stopped, and this starts it again${next === 0 ? ": it is free on this account now" : ` at up to ${usd(next)}/month`}.`;
  const at = now === 0 ? "is free on this account" : `costs up to ${usd(now)}/month`;
  if (next === now) return `It ${at}, as now.`;
  return `It ${at} now and ${next === 0 ? "is free" : now === 0 ? `costs up to ${usd(next)}/month` : `up to ${usd(next)}/month`} after this.`;
}

type Billing = Record<string, unknown> | null | undefined;

function positiveE8(value: unknown): number | null {
  if (typeof value !== "string" || !/^[0-9]+$/.test(value)) return null;
  const amount = Number(value);
  return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
}

/** What a live app pays now: 0 when it is free on this account, null when no monthly price is served. */
function fixedMonthly(billing: Billing): number | null {
  const monthly = billing?.fixed_monthly_cost_usd;
  return typeof monthly === "number" && Number.isFinite(monthly) && monthly >= 0 ? monthly : null;
}

export function servedMonthly(billing: Billing): number | null {
  return billing?.billing_basis === "free_allowance" ? 0 : fixedMonthly(billing);
}

// The static rank already accounts for free slots. A missing rank is not a free site.
function currentMonthly(app: PublicDeployment): number | null {
  return app.runtime === "static" ? fixedMonthly(app.billing) : servedMonthly(app.billing);
}

/**
 * What a live app pays after its next start on the same plan. The gateway locks
 * a price at each start (routes/domains.ts `managedCloudPricingStamp`) and
 * serves today's plan and storage prices beside the locked one. Only legacy
 * records may omit them. Static sites have no server plan. `addedGb`: the
 * storage this deploy adds; with it the free app is no plain Starter app any
 * more and costs its price (billing-meter free-app-claims.ts).
 */
export function nextMonthly(billing: Billing, addedGb = 0): number | null {
  const served = servedMonthly(billing);
  if (served === null || !billing) return null;
  // Only legacy records without a new quote can keep the locked price.
  if (!("monthlyTotalUsdE8" in billing) && !addedGb) return served;
  const base = positiveE8(billing.monthlyTotalUsdE8);
  const rate = addedGb ? positiveE8(billing.storageUsdPerGbMonthE8) : 0;
  if (base === null || rate === null) return null;
  if (served === 0 && !addedGb) return 0;
  const total = base + addedGb * rate;
  return Number.isSafeInteger(total) ? total / 1e8 : null;
}

/** The app's own read before a restart; a slow one must not keep the user waiting. */
const APP_READ_TIMEOUT_MS = 10_000;

/** `recorded: false`: the app answered without it. Some older apps never had it, so a retry is no way on. */
const notRead = (what: string, name: string, recorded = true) => errorResponse(
  "APP_NOT_READ", `Varity could not read ${what}, so nothing was sent or changed.`,
  recorded
    ? `Trying again is safe: call the tool again in a minute. If the answer stays the same, look at ${name} with varity_deploy_status.`
    : `This tool will probably give the same answer again. Open ${name} in the Varity dashboard (${INFRASTRUCTURE.DASHBOARD}) instead.`
);

/** The app a restart is about, or the refusal when it was not read: nothing is sent then. */
async function readAppToRestart(name: string): Promise<PublicDeployment | ReturnType<typeof errorResponse>> {
  try {
    return await getDeployment(name, APP_READ_TIMEOUT_MS);
  } catch (err) {
    const status = err instanceof VarityPublicApiError ? err.status ?? 0 : 0;
    if (status === 404) {
      return errorResponse("DEPLOYMENT_NOT_FOUND", `No deployment found with name "${name}". Nothing was changed.`, `Check the exact name with varity_deploy_status or at ${INFRASTRUCTURE.DASHBOARD}.`);
    }
    // Refused for a reason the user can act on, such as the sign-in; 408 and 429 pass by themselves.
    if (err instanceof VarityPublicApiError && status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return errorResponse(err.code, `${err.message} Nothing was sent or changed.`, err.action ?? "Check the request and retry.");
    }
    return notRead(`the app ${name}`, name);
  }
}

/** What a restart does to a live app: `asks` is false when visitors, price and billing all stay as they are. */
export interface RestartTerms { deploymentId: string; asks: boolean; text: string; prices: AskedPrice[]; hold: string; volume: boolean; target: string }

export const restartTargetInput = z.string().optional().describe(
  "Copy agreed_restart from the confirmation_required answer only after consent. It identifies the app, storage and restart terms, not any setting values."
);

/** Match only the fallback argument. A real dialog still asks and re-reads independently. */
export function bindRestart(question: Question, target: string, agreed?: string): Question {
  return {
    ...question,
    confirm: question.confirm && agreed === target,
    data: { ...question.data, agreed_restart: target },
    otherwise: ` Include agreed_restart: "${target}" on that call.`,
  };
}

/** Bind the dialog's re-read to the same app and storage, even if the price is identical. */
export function restartReader(name: string, agreed: number | undefined, keys?: string[]) {
  let first: PublicDeployment | undefined;
  return async () => {
    const app = await readAppToRestart(name);
    if ("content" in app) return app;
    if (!deploymentRef().safeParse(app.id).success || !isDeploymentId(app.operation_deployment_id ?? app.id)) {
      return notRead(`the deployment identity of ${name}`, name, false);
    }
    if (first && (first.id !== app.id || first.operation_deployment_id !== app.operation_deployment_id ||
        hasOwnVolume(first) !== hasOwnVolume(app))) {
      return errorResponse("APP_CHANGED", "The app or its storage changed. Nothing was sent.", "Check varity_deploy_status first.");
    }
    first = app;
    if (keys && app.runtime === "static") {
      return errorResponse(
        "STATIC_SITE_HAS_NO_SETTINGS",
        `${name} is a static site: it is served as files, so it has no settings to change. Settings work on apps that run a server. Nothing was changed.`,
        "Tell the user plainly. If the site needs a secret at build time, it cannot hold one safely as a static site; it would need to run as an app with a server."
      );
    }
    return restartTerms(name, app, agreed, keys);
  };
}

function restartTerms(name: string, app: PublicDeployment, agreed: number | undefined, keys?: string[]): RestartTerms | ReturnType<typeof errorResponse> {
  const settingsChange = keys !== undefined;
  const volume = hasOwnVolume(app);
  const now = currentMonthly(app);
  // A static restart reaches the gateway's unsupported-restart response, not a plan change.
  const next = app.runtime === "static" ? now : nextMonthly(app.billing);
  const state = app.billing?.state;
  if (now === null || next === null) return notRead(`the price of ${name}`, name, false);
  if (state !== "active" && state !== "stopped") return notRead(`whether ${name} is billed right now`, name, false);
  const requirePrice = volume || state === "stopped" || next !== now;
  const stop = volume ? "The app stops briefly while it restarts in place. Data on its volume is kept." : visitors(app, settingsChange);
  const data = volume
    ? "Files outside the volume can be lost." + (settingsChange ? " Varity refuses changes to PATH or how the start command runs." : "")
    : restartData(app);
  const hold = restartHold(app.billing, next);
  const text = [stop, priceChange(app.billing, now, next), data, hold].filter(Boolean).join(" ");
  // Stateless comparison across clients/processes, not an authorization credential.
  const target = createHash("sha256").update(JSON.stringify([
    name, app.id, app.operation_deployment_id, volume, keys, now, next, text,
  ])).digest("hex");
  return {
    asks: requirePrice || (stop !== "" && stop !== STAYS_ONLINE), hold, volume,
    text, target, deploymentId: app.operation_deployment_id ?? app.id,
    prices: requirePrice ? [{ amount: next, agreed, argument: "agreed_monthly_max_usd" }] : [],
  };
}

export function restartIdentityRefusal(err: VarityPublicApiError, id: string) {
  if (err.status !== 404 && err.code !== "deployment_identity_mismatch") return;
  return errorResponse(err.code, "Varity could not match this request to the approved deployment.",
    `Do not repeat this request. Check varity_deploy_status with deployment_id "${id}" and verify the app with the user.`);
}

/** A public 409 is a refusal, not evidence that a replacement is safe. */
export function volumeRestartRefused(err: VarityPublicApiError, settings = false) {
  return errorResponse(
    err.code,
    `Varity refused the in-place ${settings ? "settings change" : "restart"}. Nothing was changed.`,
    err.served?.retryable === true
      ? "Wait for the current operation to finish. Check varity_deploy_status before asking the user to try again."
      : "Do not repeat this request. Check varity_deploy_status. " +
        (settings ? "Keep PATH and the start command unchanged. " : "") +
        "Keep the original app and its volume. For a different version, use a separate app name."
  );
}

/** In a month's last two hours (UTC) a start also holds the next month, until this month is billed. */
function monthEnds(now = new Date()): boolean {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) - now.getTime() <= 2 * 3_600_000;
}

/**
 * What a new run of a live app holds, from its served `billing`; `monthly` is
 * what the new run costs. The runs of one month share one hold, except at the
 * end of the month. Without a price, what any restart holds.
 */
export function restartHold(billing: Billing, monthly = nextMonthly(billing)): string {
  if (monthly === 0) return "It is free on this account, so nothing is held from your balance.";
  if (monthly === null) return "Varity holds one month's price from your balance while an app runs; a restart at the same price normally holds nothing more.";
  if (billing?.state === "stopped") return holds(usd(monthly));
  const more = monthly - (servedMonthly(billing) ?? 0);
  return holds(`${usd(monthly)}${more > 0 ? `, ${usd(more)} more than now` : ""}`) +
    (monthEnds() ? ` The month is about to end, so Varity can hold another ${usd(monthly)} for a few hours.` : "");
}

/**
 * mcp#111: a deploy to an already-live app name replaces that app, so ask
 * before any create or upload. The question states the app's price and the
 * highest one it can become (none for an app with a database); `confirm_replace: true` must carry both exactly
 * where the client has no dialog (0 for a free app). Without a served price
 * nothing is asked or sent. A `template` has one price of its own, no larger
 * plan, and its `consent` is that of an image: it brings no database of its own.
 */
export async function replaceQuestion(
  appName: string, app: PublicDeployment, consent: Omit<Consent, "answerMs">, template?: { tool: string; label: string; monthlyUsd: number }
): Promise<Asked> {
  const tool = template?.tool ?? "varity_deploy";
  const nameArgument = template ? "name" : "app_name";
  const refusal = ownVolumeRefusal(appName, app, `Pass a different ${nameArgument} to deploy a separate app; ${appName} and its data stay as they are.`);
  if (refusal) return refusal;
  const addedGb = consent.volumeGb ?? 0;
  const server = app.runtime !== "static";
  const now = currentMonthly(app);
  // An existing static slot keeps its rank, not the quote for one more site.
  // Its null server components cannot price a new volume or an image.
  const staticCode = !server && !template && !consent.image;
  let next = template ? template.monthlyUsd : (server || addedGb ? nextMonthly(app.billing, addedGb) : now);
  if (now === null || next === null) {
    return noPrice("app", tool, ` If the price is still not there, update ${appName} in the Varity dashboard (${INFRASTRUCTURE.DASHBOARD}), or pass a different ${nameArgument} to deploy a separate app.`);
  }
  // An update of an app with a database keeps its plan and its services, and no update of a running
  // server can add a database: the platform refuses both (`in_place_resources_changed`).
  const database = Boolean(storedData(app)?.names.length);
  let largest: LargestPlan | undefined;
  try {
    if (!template && !server) {
      if (consent.image) next = maximum(await getPublicProfilePricing("web-app", { persistent_gb: addedGb }));
      largest = await readLargest(addedGb, !consent.image);
    } else if (!template && !database) {
      largest = await readLargestPlan(app, addedGb);
    }
  } catch (err) {
    return priceRefusal(err);
  }
  const larger = largest && largest.monthly_max_usd > next ? largest : undefined;
  const proof = servingStatus(app);
  return {
    tool, argument: "confirm_replace", confirm: consent.confirmReplace, yes: "Yes, replace the existing app",
    question: [
      `Replace the existing app ${appName} at ${app.public_url ?? app.url ?? "its current address"} with ${template?.label ?? "the new code"}?`,
      visitors(app), staticCode && "As a static site:", priceChange(app.billing, now, next),
      staticCode && "If the new code needs a server, its plan determines the price and hold.",
      databaseStorage("If the new code uses", largest?.database),
      larger && `If the new code needs a larger plan, the price and the hold go up to at most ${usd(larger.monthly_max_usd)}/month (${larger.name})${included(larger.database)}.`,
      largest && server && !consent.image && "If the new code needs a database this app does not have, the update fails and " +
        `${app.billing?.state === "stopped" ? "the app stays as it is" : "the current version stays in place"}. Deploy it under a new name instead.`,
      replaceData(app), staticCode && larger ? holds(`up to ${usd(larger.monthly_max_usd)} for a server`) : restartHold(app.billing, next),
      `Serving: ${servingLabel(proof)}.`,
    ].filter(Boolean).join(" "),
    prices: [
      { amount: next, agreed: consent.agreedMonthlyUsd, argument: "agreed_monthly_max_usd" },
      ...(larger ? [{ amount: larger.monthly_max_usd, agreed: consent.agreedLargestPlanUsd, argument: "agreed_largest_plan_usd" as const }] : []),
    ],
    nothing: "nothing was sent and the existing app was not changed",
    otherwise: ` Or pass a different ${nameArgument} to deploy a separate app.`,
    data: {
      app_name: appName, live: proof.state === "unverified" ? null : proof.state === "live", serving_status: proof,
      price: {
        monthly_max_usd: next, ...(largest ? { largest_plan_monthly_max_usd: largest.monthly_max_usd, largest_plan: largest.name } : {}),
        ...(largest?.database ? { database_storage: largest.database } : {}),
      },
    },
  };
}

/** The refusal of a price read: the gateway's own for a refused request, else that no price was served. */
export function priceRefusal(err: unknown) {
  const refused = err instanceof VarityPublicApiError && err.status !== undefined && err.status < 500 ? err : null;
  if (!refused) return noPrice("deploy", "varity_deploy");
  return errorResponse(refused.code, `${refused.message} Nothing was deployed or charged.`, refused.action ?? "Check the request and retry.");
}

/** The user's answers a deploy call carries, and what its price depends on. */
export interface Consent extends Answers {
  confirm?: boolean;
  confirmReplace?: boolean;
  /** `agreed_monthly_max_usd`: the largest plan of a new app, or a replaced app's own price. */
  agreedMonthlyUsd?: number;
  /** `agreed_largest_plan_usd`: the largest plan a replacement can need. */
  agreedLargestPlanUsd?: number;
  agreedSmallestUsd?: number;
  agreedStaticSiteUsd?: number;
  image: boolean;
  volumeGb?: number;
  /** The price of the new app this call last asked about; none while it replaces a live one. */
  price?: DeployPrice;
}
