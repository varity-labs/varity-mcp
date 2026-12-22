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
