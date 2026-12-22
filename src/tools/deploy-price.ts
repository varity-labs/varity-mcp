import { getPublicProfilePricing, type PublicDeployment } from "../utils/public-api.js";
import { monthlyMaximum, usd } from "../utils/money.js";
import type { AskedPrice } from "../utils/ask-user.js";

/**
 * What a deploy or a restart costs and holds, in plain words. Every amount is
 * read from the served price of the call; the one written here is the minimum
 * of a deleted app (billing-meter `STOP_MINIMUM_USD_E8`), which no route serves.
 * Usage itself is not rounded up. The hold rules
 * are billing-meter's: one month's maximum per app and month, shared by that
 * month's runs except in the month's last two hours (`gateway_reserved_backing`),
 * settled on a 15-minute cycle after the app stops, which can wait one cycle.
 */

const RELEASED = "What was not used is released when billing next settles, usually within 30 minutes after the app stops.";

/** What running time costs. An app that is free when it is deleted owes no minimum. */
export const RUNNING_TIME = "only for the time it runs, but a paid app that is deleted costs at least $0.01 in total";

export interface DeployPrice {
  app_monthly_max_usd: number;
  smallest_plan: string;
  largest_plan_monthly_max_usd: number;
  largest_plan: string;
  /** This account's price for one more static site; absent for an image, null when not served. */
  static_site_monthly_usd?: number | null;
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

/** The served price of a deploy about to start; throws when it cannot be read. */
export async function readDeployPrice(image: boolean, volumeGb: number | undefined): Promise<DeployPrice> {
  const storage = { persistent_gb: volumeGb };
  const [smallest, largest, site] = await Promise.all([
    getPublicProfilePricing("web-app", storage),
    getPublicProfilePricing("web-app", { ...storage, preset: "pro" }),
    image ? undefined : getPublicProfilePricing("static-site"),
  ]);
  return {
    app_monthly_max_usd: maximum(smallest),
    smallest_plan: planName(smallest),
    largest_plan_monthly_max_usd: maximum(largest),
    largest_plan: planName(largest),
    // Only a quote for this account is this user's price (FX-1).
    ...(site ? { static_site_monthly_usd: site.quote_scope === "account" ? maximum(site) : null } : {}),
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

/** The plan prices do not know the code: the storage of a database it brings is on top. */
const DATABASE_STORAGE = "If the code uses a database, Varity adds one, and its storage is added to the price.";

/** When an app's billing starts, what a paid start holds and when that is released. */
function appTerms(held: string): string {
  return (
    `Billing starts when the app is live. You pay ${RUNNING_TIME}. ` +
    `When a paid deploy starts, Varity holds one month's maximum of its plan from the account balance (${held}). ${RELEASED}`
  );
}

/** The price and terms of a template deploy, from its served catalog price. */
export function templateTerms(monthlyUsd: number): string {
  return `It costs ${monthlyMaximum(monthlyUsd)}. ${appTerms(usd(monthlyUsd))}`;
}

/** The question before a new app is created: the price, when billing starts, what is held and when it is released. */
export function newAppQuestion(appName: string, price: DeployPrice, volumeGb: number | undefined): string {
  const app =
    `${monthlyMaximum(price.app_monthly_max_usd)} on the smallest plan (${price.smallest_plan})${volumeGb ? `, with ${volumeGb} GB of storage` : ""}. ` +
    `Varity picks a larger plan only if the app needs one; the largest (${price.largest_plan}) is up to ${usd(price.largest_plan_monthly_max_usd)}/month.`;
  const site = price.static_site_monthly_usd;
  const parts = site === undefined
    ? [`Deploy ${appName}? It costs ${app}`]
    : [
        `Deploy ${appName}? Varity reads the code to see what it is. An app with a server costs ${app}`,
        site === null
          ? "The price of a static site (files only, no server) could not be read for this account."
          : `A static site (files only, no server) ${site === 0 ? "is free on this account right now" : `costs ${usd(site)}/month on this account`}.`,
      ];
  return [
    ...parts,
    site === undefined ? "" : DATABASE_STORAGE,
    volumeGb ? "" : "Free accounts can run one Starter app at no charge.",
    appTerms(`${usd(price.app_monthly_max_usd)} on ${price.smallest_plan}`),
  ].filter(Boolean).join(" ");
}

/**
 * What visitors notice when a live app restarts; "" when nothing stops, as for
 * a static site, which has no running copy. An app with an attached database is
 * updated where its data is, so its old copy stops first. A settings change can
 * do that to any app. Null: the app was not read.
 */
export function restartStop(app: PublicDeployment | null, settingsChange = false): string {
  if (app?.runtime === "static") return "";
  const attached = app?.resource_profile?.attached_resources;
  if (attached?.some((service) => (service.size_gb ?? 0) > 0)) return "Your app stops for a short time while it restarts. Its data is kept.";
  return attached && !settingsChange ? "" : "Your app may be unreachable for a short time while it restarts.";
}

/**
 * What a deploy of new code over a live app does to its visitors and its data.
 * Whether the new code still uses the attached database is not known here; the
 * platform refuses a version that leaves it out (409 `persistent_data_would_be_lost`)
 * and keeps the app as it is. Redis stores nothing on disk, so a version without
 * it is not refused, and no deploy of this server can name it.
 */
export function replaceStop(app: PublicDeployment): string {
  if (app.runtime === "static") return "";
  const attached = app.resource_profile?.attached_resources;
  if (!attached) {
    return "Varity could not read whether it stores data in a database or object storage: if it does, Varity refuses a new version that leaves that out, and the app stays as it is. " + restartStop(app);
  }
  const names = attached.filter((service) => (service.size_gb ?? 0) > 0).map((service) => service.service ?? "a database").join(" and ");
  return [
    names && `Your app stops for a short time during the update. It stores data in ${names}: Varity refuses a new version that leaves out ${names}, and the app stays as it is.`,
    attached.some(({ service }) => service === "redis") &&
      "It uses Redis, which this tool cannot name: the new version runs without it. Use the Varity CLI or dashboard instead.",
  ].filter(Boolean).join(" ");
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

/** The new price a restart gives a live app and its sentence; both empty when it stays the same. Null: the app was not read. */
export function restartPrice(app: PublicDeployment | null, agreed: number | undefined): { text: string; prices: AskedPrice[] } {
  if (!app) return { text: "Varity could not read the app's price, which can change when an app restarts.", prices: [] };
  const [now, next] = [servedMonthly(app.billing), nextMonthly(app.billing)];
  if (now === null || next === null || next === now) return { text: "", prices: [] };
  return {
    text: `The restart changes its price: up to ${usd(now)}/month now, up to ${usd(next)}/month after it.`,
    prices: [{ amount: next, agreed, argument: "agreed_monthly_max_usd" }],
  };
}

/** What a new run of an app that is already live holds, from its served `billing`; `monthly` is what the new run costs. */
export function restartHold(billing: Billing, monthly = nextMonthly(billing)): string {
  const now = servedMonthly(billing);
  if (monthly === 0) return "It is free on this account, so nothing is held from the balance for it.";
  return (
    `While an app runs, Varity holds one month's maximum of its price from the account balance${monthly ? ` (${usd(monthly)} for this app)` : ""}. ` +
    `The new run normally shares that hold, so ${now !== null && monthly && monthly > now ? `only the ${usd(monthly - now)} difference` : "nothing more"} is held; in the last two hours of a month (UTC) it can hold ` +
    `${monthly ? `another ${usd(monthly)}` : "one more month's maximum"} until that month is billed. ${RELEASED}`
  );
}
