/**
 * The served price every new deploy reads before it asks or creates. A stub
 * gateway answers it with this when the test routes no price of its own.
 */
export const PRICE_READ = "GET /api/pricing";
export const DEPLOY_PRICE = [200, {
  profile: "web-app", currency: "USD", monthly_max_usd: 7, quote_scope: "account", preset: { id: "starter", name: "Starter" },
}];

/** The calls a deploy made besides its price reads: a test that pins the exact calls states what happens to the app. */
export const withoutPriceReads = (calls) => calls.filter((call) => (call.route ?? call) !== PRICE_READ);

/** What a client without a dialog sends once the user agreed to the prices of an earlier answer (here: to any test price). */
export const AGREED = { confirm: true, agreed_monthly_max_usd: 1000, agreed_smallest_plan_usd: 1000 };
/** The arguments of a test call whose subject is not the consent step: a paid create is agreed to. */
export const withAgreement = (name, args = {}) =>
  name === "varity_deploy" ? { ...AGREED, ...args }
    : ["varity_deploy_template", "varity_deploy_agent"].includes(name) ? { confirm: true, agreed_monthly_max_usd: 1000, ...args } : args;
