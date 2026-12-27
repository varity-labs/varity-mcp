/**
 * The served price every new deploy reads before it asks or creates. A stub
 * gateway answers it with this when the test routes no price of its own.
 */
export const APP_ID = "826458fc-4ebb-4429-9f4f-22963c031b48";
export const RESTART_PATH = `/api/deployments/by-id/${APP_ID}/redeploy`;
export const PATCH_ENV = `PATCH /api/deployments/by-id/${APP_ID}/env`;
export const PRICE_READ = "GET /api/pricing";
export const DEPLOY_PRICE = [200, {
  profile: "web-app", currency: "USD", monthly_max_usd: 7, quote_scope: "account", preset: { id: "starter", name: "Starter" },
  attached_services: [{ service: "postgres", storage_gb: 2, monthly_amount_usd: 0.32 }],
}];

/** The calls a deploy made besides its price reads: a test that pins the exact calls states what happens to the app. */
export const withoutPriceReads = (calls) => calls.filter((call) => (call.route ?? call) !== PRICE_READ);

/** What a live app pays: the price above, so that `AGREED` also agrees to replace it. */
export const LIVE_BILLING = { fixed_monthly_cost_usd: 7 };
/** What a client without a dialog sends once the user agreed to the prices of an earlier answer: exactly the price above. */
export const PRICE_AGREED = { confirm: true, agreed_monthly_max_usd: 7, agreed_smallest_plan_usd: 7, agreed_static_site_usd: 7 };
export const AGREED = { ...PRICE_AGREED, confirm_upload: true, confirm_private_copy: true };
/** The arguments of a test call whose subject is not the consent step: a paid create is agreed to (the test templates cost $14). */
export const withAgreement = (name, args = {}) =>
  name === "varity_deploy" ? { ...AGREED, ...args }
    : ["varity_deploy_template", "varity_deploy_agent"].includes(name) ? { confirm: true, agreed_monthly_max_usd: 14,
      ...(args.path && args.template === "n8n" ? { agreed_env_keys: ["API_KEY"] } : {}), ...args } : args;
/** A running app as a restart reads it: its price and billing state are served. */
export const runningApp = (runtime) => [200, { deployment: { id: APP_ID, status: "live", runtime, resource_profile: { attached_resources: [] }, billing: { state: "active", fixed_monthly_cost_usd: 7 } } }];
