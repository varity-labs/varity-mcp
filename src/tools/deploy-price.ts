import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getDeployment, getPublicProfilePricing, VarityPublicApiError, type PublicDeployment } from "../utils/public-api.js";
import { INFRASTRUCTURE } from "../utils/endpoints.js";
import { monthlyMaximum, usd } from "../utils/money.js";
import { noPrice, type Answers, type Asked, type AskedPrice } from "../utils/ask-user.js";
import { errorResponse } from "../utils/responses.js";

/**
 * What a deploy or a restart costs and holds, in plain words, and the question
 * before a live app is replaced at that price. Every amount is
 * read from the served price of the call; the one written here is the minimum
 * of a deleted app (billing-meter `STOP_MINIMUM_USD_E8`), which no route serves.
 * Usage itself is not rounded up. The hold rules
 * are billing-meter's: one month's maximum per app and month, shared by that
 * month's runs except in the month's last two hours (`gateway_reserved_backing`),
 * settled on a 15-minute cycle after the app stops, which can wait one cycle.
 */

const RELEASED = "What you do not use is released, usually within 30 minutes after the app stops.";

/** What running time costs. An app that is free when it is deleted owes no minimum. */
export const RUNNING_TIME = "only for the time it runs, but a paid app that is deleted costs at least $0.01 in total";

export interface DeployPrice {
  app_monthly_max_usd: number;
  smallest_plan: string;
  largest_plan_monthly_max_usd: number;
  largest_plan: string;
  /** This account's price for one more static site; absent for an image, like the next one. */
  static_site_monthly_usd?: number;
  /** The storage of a database that Varity adds when the code uses one, which no plan price includes. */
  database_storage?: { gb: number; monthly_usd: number };
}

function maximum(data: Record<string, unknown>): number {
  if (typeof data.monthly_max_usd !== "number" || !Number.isFinite(data.monthly_max_usd)) throw new Error("no price served");
  return data.monthly_max_usd;
}

function planName(data: Record<string, unknown>): string {
  const name = (data.preset as { name?: unknown } | undefined)?.name;
  if (typeof name !== "string" || !name) throw new Error("no plan served");
  return name;
}

/** The price list's storage of an added database; the largest plan holds one in any case. */
async function readDatabaseStorage(): Promise<{ gb: number; monthly_usd: number }> {
  const { attached_services } = await getPublicProfilePricing("web-app", { preset: "pro", services: "postgres" });
  const [database] = (attached_services ?? []) as { storage_gb?: unknown; monthly_amount_usd?: unknown }[];
  if (typeof database?.storage_gb !== "number" || typeof database.monthly_amount_usd !== "number") throw new Error("no storage price served");
  return { gb: database.storage_gb, monthly_usd: database.monthly_amount_usd };
}

/** The static-site price of this account: only a quote for the account is this user's price (FX-1). */
async function readStaticSite(): Promise<number> {
  const site = await getPublicProfilePricing("static-site");
  if (site.quote_scope !== "account") throw new Error("no price served for this account");
  return maximum(site);
}

/** The served price of a deploy about to start; throws when any part of it cannot be read. */
export async function readDeployPrice(image: boolean, volumeGb: number | undefined): Promise<DeployPrice> {
  const storage = { persistent_gb: volumeGb };
  const [smallest, largest, site, database] = await Promise.all([
    getPublicProfilePricing("web-app", storage),
    getPublicProfilePricing("web-app", { ...storage, preset: "pro" }),
    image ? undefined : readStaticSite(),
    image ? undefined : readDatabaseStorage(),
  ]);
  return {
    app_monthly_max_usd: maximum(smallest),
    smallest_plan: planName(smallest),
    largest_plan_monthly_max_usd: maximum(largest),
    largest_plan: planName(largest),
    ...(site === undefined ? {} : { static_site_monthly_usd: site, database_storage: database }),
  };
}

/**
 * The highest plan a live app's new version can take, with its storage; throws
 * when it cannot be read. The price list takes one volume (at most 100 GB), so
 * the storage of an attached database is added at its served price.
 */
export async function readLargestPlan(app: PublicDeployment, addedGb: number): Promise<{ monthly_max_usd: number; name: string }> {
  const ownGb = app.resource_profile?.persistent_storage_gb ?? 0;
  const served = await getPublicProfilePricing("web-app", { persistent_gb: ownGb + addedGb, preset: "pro" });
  const attachedGb = Number(app.billing?.persistentStorageGb ?? ownGb) - ownGb;
  const attachedUsd = attachedGb > 0 ? (attachedGb * Number(app.billing?.storageUsdPerGbMonthE8)) / 1e8 : 0;
  return { monthly_max_usd: Math.round((maximum(served) + attachedUsd) * 100) / 100, name: planName(served) };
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

/** The price of a database's storage, which comes on top of every plan price; "" for an image, which brings none. */
const databaseStorage = (when: string, storage: DeployPrice["database_storage"]) =>
  storage ? `${when} a database, its ${storage.gb} GB of storage adds ${usd(storage.monthly_usd)}/month.` : "";

/** What a start holds when the app holds nothing yet. */
const startHold = (held: string) => `When it starts, Varity holds one month's price from your balance (${held}). ${RELEASED}`;

/** When an app's billing starts, what a paid start holds and when that is released. */
function appTerms(held: string): string {
  return `Billing starts when the app is live. You pay ${RUNNING_TIME}. ${startHold(held)}`;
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
    site === undefined ? "It costs" : "Varity first reads the code to see what it is. An app with a server costs",
    `up to ${usd(price.app_monthly_max_usd)}/month (USD) on the smallest plan (${price.smallest_plan})${volumeGb ? `, with ${volumeGb} GB of storage` : ""}.`,
    `If it needs a larger plan, it costs at most ${usd(price.largest_plan_monthly_max_usd)}/month (${price.largest_plan}).`,
    site === undefined ? "" : `A static site (only files, no server) ${site === 0 ? "is free on this account right now" : `costs ${usd(site)}/month on this account`}.`,
    databaseStorage("If the code uses", price.database_storage),
    volumeGb ? "" : "Free accounts can run one Starter app at no charge.",
    appTerms(`${usd(price.app_monthly_max_usd)} on ${price.smallest_plan}`),
  ].filter(Boolean).join(" ");
}

/** The attached services of a live app that keep data on disk, and its own volume; null when that was not served. */
function storedData(app: PublicDeployment): { database: boolean; redis: boolean; names: string[] } | null {
  const attached = app.resource_profile?.attached_resources;
  if (!attached) return null;
  const services = attached.filter((service) => (service.size_gb ?? 0) > 0).map((service) => service.service ?? "a database");
  const ownGb = app.resource_profile?.persistent_storage_gb ?? 0;
  return {
    database: services.length > 0, redis: attached.some(({ service }) => service === "redis"),
    names: [...services, ...(ownGb > 0 ? [`its own ${ownGb} GB volume`] : [])],
  };
}

const NO_DATA = "The app has no database or storage volume, so nothing is stored; files it wrote while running are lost.";

/**
 * What visitors notice when a live app restarts; "" when nothing stops, as for
 * a static site, which has no running copy. An app with an attached database is
 * updated where its data is, so its old copy stops first. A settings change can
 * do that to any app.
 */
function restartStop(app: PublicDeployment, settingsChange = false): string {
  if (app.runtime === "static") return "";
  const data = storedData(app);
  if (data?.database) return "The app stops for a short time while it restarts.";
  return data && !settingsChange ? "" : "The app may be away for a short time while it restarts.";
}

/** What a restart does to the stored data: the platform keeps it, and refuses to restart an app with a volume of its own. */
function restartData(app: PublicDeployment): string {
  if (app.runtime === "static") return "";
  const data = storedData(app);
  if (!data) return "If the app has a database, its data is kept.";
  return data.names.length ? `The app's data in ${data.names.join(" and ")} is kept.` : data.redis ? "What Redis holds in memory can be lost." : NO_DATA;
}

/**
 * What a new version of a live app does to its visitors and its data. Whether
 * the new code still uses the attached database is not known here; the platform
 * refuses a version that leaves it out (409 `persistent_data_would_be_lost`)
 * and keeps the app as it is. Redis stores nothing on disk, so a version without
 * it is not refused, and no deploy of this server can name it.
 */
function replaceEffects(app: PublicDeployment): { stop: string; data: string } {
  if (app.runtime === "static") return { stop: "The running version is replaced.", data: "The app is a static site, so it has no stored data." };
  const stop = "The running version is replaced, and the app may be away for a short time.";
  const data = storedData(app);
  if (!data) {
    return { stop, data: "Varity could not read whether it has a database or storage: if it does, Varity refuses a new version without it, and the running version stays." };
  }
  const { names, redis } = data;
  return { stop, data: [
    names.length > 0 && `The app's data in ${names.join(" and ")} is kept: Varity refuses a new version without ${names.length > 1 ? "them" : "it"}, and the running version stays.`,
    redis && "The app uses Redis, which this tool cannot add: the new version runs without it. To keep Redis, use the Varity CLI or dashboard.",
    !names.length && !redis && NO_DATA,
  ].filter(Boolean).join(" ") };
}

/** A live app's price now and after its next start. */
function priceChange(now: number, next: number): string {
  const at = now === 0 ? "is free on this account" : `costs up to ${usd(now)}/month`;
  if (next === now) return `It ${at}, as now.`;
  return `It ${at} now and ${next === 0 ? "is free" : now === 0 ? `costs up to ${usd(next)}/month` : `up to ${usd(next)}/month`} after this.`;
}

type Billing = Record<string, unknown> | null | undefined;

/** What a live app pays now: 0 when it is free on this account, null when no monthly price is served. */
export function servedMonthly(billing: Billing): number | null {
  const monthly = billing?.fixed_monthly_cost_usd;
  if (billing?.billing_basis === "free_allowance") return 0;
  return typeof monthly === "number" && Number.isFinite(monthly) && monthly >= 0 ? monthly : null;
}

/**
 * What a live app pays after its next start on the same plan. The gateway locks
 * a price at each start (routes/domains.ts `managedCloudPricingStamp`) and
 * serves today's plan and storage prices beside the locked one; an app without
 * them (a static site, a legacy record) keeps the price it has. `addedGb`: the
 * storage this deploy adds; with it the free app is no plain Starter app any
 * more and costs its price (billing-meter free-app-claims.ts).
 */
export function nextMonthly(billing: Billing, addedGb = 0): number | null {
  const served = servedMonthly(billing);
  if (served === null || (served === 0 && addedGb <= 0) || typeof billing?.monthlyTotalUsdE8 !== "string") return served;
  const total = Number(billing.monthlyTotalUsdE8) + (addedGb ? addedGb * Number(billing.storageUsdPerGbMonthE8) : 0);
  return Number.isFinite(total) && total > 0 ? Math.round(total / 1e6) / 100 : served;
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
export async function readAppToRestart(name: string): Promise<PublicDeployment | ReturnType<typeof errorResponse>> {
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
export interface RestartTerms { asks: boolean; text: string; prices: AskedPrice[]; hold: string }

/**
 * The terms of a restart (`varity_redeploy`, `varity_set_env`), or the refusal
 * when the price or the billing state is not served: nothing is sent then.
 */
export function restartTerms(name: string, app: PublicDeployment, agreed: number | undefined, settingsChange = false): RestartTerms | ReturnType<typeof errorResponse> {
  const [now, next, state] = [servedMonthly(app.billing), nextMonthly(app.billing), app.billing?.state];
  if (now === null || next === null) return notRead(`the price of ${name}`, name, false);
  if (state !== "active" && state !== "stopped") return notRead(`whether ${name} is billed right now`, name, false);
  const stopped = state === "stopped";
  const newPrice = stopped || next !== now;
  const stop = restartStop(app, settingsChange);
  const price = stopped
    ? `Its billing has stopped, and the restart starts it again${next === 0 ? ": it is free on this account now" : ` at up to ${usd(next)}/month`}.`
    : priceChange(now, next);
  const hold = restartHold(app.billing, next);
  return {
    asks: Boolean(stop) || newPrice, hold,
    text: [stop || (app.runtime === "static" ? "" : "The app may be away for a short time while it restarts."), price, restartData(app), hold].filter(Boolean).join(" "),
    prices: newPrice ? [{ amount: next, agreed, argument: "agreed_monthly_max_usd" }] : [],
  };
}

/**
 * What a new run of a live app holds, from its served `billing`; `monthly` is
 * what the new run costs. The runs of one month share one hold, except in the
 * month's last two hours: the next month's hold then stands beside this one
 * until this month is billed. Without a price, what any restart holds.
 */
export function restartHold(billing: Billing, monthly = nextMonthly(billing)): string {
  if (monthly === 0) return "It is free on this account, so nothing is held from your balance.";
  if (monthly === null) return "Varity holds one month's price from your balance while an app runs; a restart at the same price normally holds nothing more.";
  if (billing?.state === "stopped") return startHold(usd(monthly));
  const now = servedMonthly(billing) ?? 0;
  return (
    (monthly > now
      ? `Varity holds one month's price from your balance for it: ${usd(monthly)}, which is ${usd(monthly - now)} more than now. `
      : `Varity already holds one month's price from your balance for it (${usd(now)}), and holds nothing more now. `) +
    `In the last two hours of a month (UTC), it can hold another ${usd(monthly)} for a few hours. ${RELEASED}`
  );
}

/**
 * mcp#111: a deploy to an already-live app name replaces that app, so ask
 * before any create or upload. The question states the app's price and the
 * highest one it can become; `confirm_replace: true` must carry both exactly
 * where the client has no dialog (0 for a free app). Without a served price
 * nothing is asked or sent. A `template` has one price of its own, no larger
 * plan, and its `consent` is that of an image: it brings no database of its own.
 */
export async function replaceQuestion(
  appName: string, app: PublicDeployment, consent: Omit<Consent, "answerMs">, template?: { tool: string; label: string; monthlyUsd: number }
): Promise<Asked> {
  const tool = template?.tool ?? "varity_deploy";
  const addedGb = consent.volumeGb === undefined ? 0 : consent.volumeGb - (app.resource_profile?.persistent_storage_gb ?? 0);
  const [now, next] = [servedMonthly(app.billing), template ? template.monthlyUsd : nextMonthly(app.billing, addedGb)];
  if (now === null || next === null) {
    return noPrice("app", tool, ` If the price is still not there, update ${appName} in the Varity dashboard (${INFRASTRUCTURE.DASHBOARD}), or pass a different ${template ? "name" : "app_name"} to deploy a separate app.`);
  }
  let largest: Awaited<ReturnType<typeof readLargestPlan>> | undefined;
  let database: DeployPrice["database_storage"];
  try {
    if (!template) [largest, database] = await Promise.all([readLargestPlan(app, addedGb), consent.image ? undefined : readDatabaseStorage()]);
  } catch (err) {
    return priceRefusal(err);
  }
  const larger = largest && largest.monthly_max_usd > next ? largest : undefined;
  const { stop, data } = replaceEffects(app);
  return {
    tool, argument: "confirm_replace", confirm: consent.confirmReplace, yes: "Yes, replace the live app",
    question: [
      `Replace the live app ${appName} at ${app.public_url ?? app.url ?? "its current address"} with ${template?.label ?? "the new code"}? ${stop} ${priceChange(now, next)}`,
      larger && `If the new code needs a larger plan, the price and the hold go up to at most ${usd(larger.monthly_max_usd)}/month (${larger.name}).`,
      databaseStorage("If the new code adds", database), data, restartHold(app.billing, next),
    ].filter(Boolean).join(" "),
    prices: [
      { amount: next, agreed: consent.agreedMonthlyUsd, argument: "agreed_monthly_max_usd" },
      ...(larger ? [{ amount: larger.monthly_max_usd, agreed: consent.agreedLargestPlanUsd, argument: "agreed_largest_plan_usd" as const }] : []),
    ],
    nothing: "nothing was sent and the live app was not changed",
    otherwise: ` Or pass a different ${template ? "name" : "app_name"} to deploy a separate app.`,
    data: {
      app_name: appName, live: true,
      price: {
        monthly_max_usd: next, ...(largest ? { largest_plan_monthly_max_usd: largest.monthly_max_usd, largest_plan: largest.name } : {}),
        ...(database ? { database_storage: database } : {}),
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
