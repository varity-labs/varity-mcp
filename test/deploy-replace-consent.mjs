/**
 * mcp#111: deploying a repo or image to an app name that is already live
 * starts a new release run on the same deployment. The user must be told it
 * replaces their app and must pass confirm_replace: true; the unconfirmed
 * call sends no POST.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { tempDir } from "./helpers/tmp.mjs";

process.env.VARITY_GATEWAY_URL = "https://gw.test";
process.env.VARITY_DEPLOY_KEY = "deploy-key";
process.env.HOME = tempDir("varity-replace-");
delete process.env.VARITY_API_KEY;

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createVarityServer } = await import("../dist/server.js");
const { ElicitRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
const { AGREED, DEPLOY_PRICE, LIVE_BILLING, PRICE_READ } = await import("./fixtures/priced-deploy.mjs");

/** The largest plan a new version can take: every replacement reads it. */
const LARGEST = [200, { monthly_max_usd: 56, preset: { id: "pro", name: "Pro" }, attached_services: DEPLOY_PRICE[1].attached_services }];
const RUN_ID = "19c9f0b2-5ffa-4391-a096-dd964787f929";

async function run(args, routes, answer) {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createVarityServer().connect(serverSide);
  const client = new Client({ name: "replace-consent", version: "1" }, { capabilities: answer ? { elicitation: {} } : {} });
  const asked = [];
  if (answer) client.setRequestHandler(ElicitRequestSchema, async (request) => { asked.push(request.params.message); return answer; });
  await client.connect(clientSide);
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const { pathname } = new URL(url);
    const route = `${init.method ?? "GET"} ${pathname}`;
    calls.push(route);
    const [status, body] = routes[route] ?? (route === PRICE_READ ? LARGEST : [404, { code: "not_found", message: "Not found" }]);
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  try {
    const result = await client.callTool({ name: "varity_deploy", arguments: { ...AGREED, ...args } });
    return { out: JSON.parse(result.content[0].text), calls, asked };
  } finally {
    globalThis.fetch = original;
    await client.close();
  }
}

const LIVE = {
  deployment: { id: "d1", app_name: "acme-app", status: "live", public_url: "https://acme-app.varity.app", billing: LIVE_BILLING },
};
const ACCEPTED = [202, { id: "d1", app_name: "acme-app", status: "deploying", run_id: RUN_ID }];

test("#111: deploying to a live app name returns confirmation_required and sends no POST", async () => {
  const { out, calls } = await run({ repo_url: "https://github.com/acme/app", app_name: "acme-app" }, {
    "GET /api/deployments/acme-app": [200, LIVE],
    "POST /api/deployments": ACCEPTED,
  });
  assert.equal(out.success, true, JSON.stringify(out));
  assert.equal(out.data.confirmation_required, true, JSON.stringify(out));
  assert.equal(out.data.sent, false);
  assert.equal(calls.filter((call) => call === "POST /api/deployments").length, 0, calls.join(", "));
  assert.match(out.message, /Replace the existing app acme-app/);
  assert.match(out.message, /Serving: Unverified/);
  assert.match(out.message, /confirm_replace: true/);
});

test("#111: a 404 that is not deployment_not_found is an unread answer and sends no POST", async () => {
  const { out, calls } = await run({ repo_url: "https://github.com/acme/app", app_name: "acme-app" }, {
    "GET /api/deployments/acme-app": [404, { code: "not_found", message: "No such route." }],
    "POST /api/deployments": ACCEPTED,
  });
  assert.equal(out.success, false, JSON.stringify(out));
  assert.equal(out.error.code, "not_found");
  assert.equal(calls.filter((call) => call === "POST /api/deployments").length, 0, calls.join(", "));
});

for (const status of [500, 503]) {
  test(`#111: a ${status} lookup is an unread answer and sends no POST`, async () => {
    const { out, calls } = await run({ repo_url: "https://github.com/acme/app", app_name: "acme-app" }, {
      "GET /api/deployments/acme-app": [status, { code: status === 503 ? "service_unavailable" : "internal_error", message: "Try later." }],
      "POST /api/deployments": ACCEPTED,
    });
    assert.equal(out.success, false, JSON.stringify(out));
    assert.equal(calls.filter((call) => call === "POST /api/deployments").length, 0, calls.join(", "));
  });
}

test("#111: the confirmed call replaces the live app and sends the POST", async () => {
  const { out, calls } = await run(
    { repo_url: "https://github.com/acme/app", app_name: "acme-app", confirm_replace: true, agreed_monthly_max_usd: 7, agreed_largest_plan_usd: 56 },
    {
      "GET /api/deployments/acme-app": [200, LIVE],
      "POST /api/deployments": ACCEPTED,
    }
  );
  assert.equal(out.success, true, JSON.stringify(out));
  assert.equal(calls.filter((call) => call === "POST /api/deployments").length, 1, calls.join(", "));
});

test("2.3.31 live: replacing a paid live app needs its price agreed, and a client with a dialog is always asked", async () => {
  const REPO = { repo_url: "https://github.com/acme/app", app_name: "acme-app", confirm_replace: true, agreed_largest_plan_usd: 56 };
  const routes = {
    "GET /api/deployments/acme-app": [200, { deployment: { ...LIVE.deployment, billing: { fixed_monthly_cost_usd: 14 } } }],
    "POST /api/deployments": ACCEPTED,
  };
  const sent = ({ calls }) => calls.filter((call) => call === "POST /api/deployments").length;

  const unseen = await run({ ...REPO, agreed_monthly_max_usd: undefined }, routes);
  assert.equal(unseen.out.data.confirmation_required, true);
  assert.match(unseen.out.message, /costs up to \$14\.00\/month, as now\. .* with the same arguments, agreed_monthly_max_usd: 14, agreed_largest_plan_usd: 56 and confirm_replace: true\. Or pass a different app_name/);
  assert.equal(sent(unseen), 0);
  assert.match(unseen.out.message, /If the new code needs a larger plan, the price and the hold go up to at most \$56\.00\/month \(Pro\)\./);
  assert.equal(sent(await run({ ...REPO, agreed_monthly_max_usd: 7 }, routes)), 0, "the price is higher than the agreed one");
  for (const other of [15, 9999]) {
    const madeUp = await run({ ...REPO, agreed_monthly_max_usd: other }, routes);
    assert.equal(madeUp.out.data.confirmation_required, true, "only the exact price is agreed");
    assert.equal(sent(madeUp), 0);
  }
  assert.equal(sent(await run({ ...REPO, agreed_monthly_max_usd: 14, agreed_largest_plan_usd: 9999 }, routes)), 0, "also for the largest plan");
  assert.equal(sent(await run({ ...REPO, agreed_monthly_max_usd: 14 }, routes)), 1);

  const no = await run({ ...REPO, agreed_monthly_max_usd: 14 }, routes, { action: "decline" });
  assert.match(no.asked[0], /^Replace the existing app acme-app at https:\/\/acme-app\.varity\.app with the new code\? /);
  assert.equal(no.out.error.code, "NOT_CONFIRMED");
  assert.equal(sent(no), 0);
  const yes = await run(REPO, routes, { action: "accept", content: { confirm: true } });
  assert.equal(yes.asked.length, 1);
  assert.equal(sent(yes), 1);
});

test("402: replacing a free app needs agreed_monthly_max_usd: 0; with no served price nothing is asked or sent", async () => {
  const REPO = { repo_url: "https://github.com/acme/app", app_name: "acme-app", confirm_replace: true, agreed_monthly_max_usd: undefined, agreed_largest_plan_usd: 56 };
  const live = (billing, extra) => ({ "GET /api/deployments/acme-app": [200, { deployment: { ...LIVE.deployment, billing } }], "POST /api/deployments": ACCEPTED, ...extra });
  const sent = ({ calls }) => calls.filter((call) => call === "POST /api/deployments").length;
  const FREE = live({ fixed_monthly_cost_usd: 7, billing_basis: "free_allowance" });

  const free = await run(REPO, FREE);
  assert.match(free.out.message, /It is free on this account, as now\. .* go up to at most \$56\.00\/month \(Pro\).* agreed_monthly_max_usd: 0, agreed_largest_plan_usd: 56 and confirm_replace: true/);
  assert.equal(sent(free), 0);
  assert.equal(sent(await run({ ...REPO, agreed_monthly_max_usd: 0 }, FREE)), 1);

  const stored = await run({ ...REPO, agreed_monthly_max_usd: 0, volume_size: 10, volume_path: "/data" },
    live({ fixed_monthly_cost_usd: 7, billing_basis: "free_allowance", monthlyTotalUsdE8: "700000000", storageUsdPerGbMonthE8: "10000000" }));
  assert.match(stored.out.message, /It is free on this account now and costs up to \$8\.00\/month after this\..* agreed_monthly_max_usd: 8, /, "added storage ends the free price");
  assert.equal(sent(stored), 0);
  for (const billing of [{ monthlyTotalUsdE8: "700000000" }, {}, { monthlyTotalUsdE8: "700000000", storageUsdPerGbMonthE8: "bad" }]) {
    const invalid = await run({ ...REPO, agreed_monthly_max_usd: 7, volume_size: 10, volume_path: "/data" },
      live({ fixed_monthly_cost_usd: 7, ...billing }));
    assert.equal(sent(invalid), 0, "missing or invalid storage rate must block replacement");
    assert.equal(invalid.out.error.code, "PRICE_UNAVAILABLE");
  }
  const unpricedStorage = await run({ ...REPO, agreed_monthly_max_usd: 7 },
    live({ fixed_monthly_cost_usd: 7, monthlyTotalUsdE8: "700000000", persistentStorageGb: 10 }));
  assert.equal(sent(unpricedStorage), 0);
  assert.equal(unpricedStorage.out.error.code, "PRICE_UNAVAILABLE");

  for (const routes of [live(null), live({ fixed_monthly_cost_usd: 7 }, { [PRICE_READ]: [503, { code: "x" }] })]) {
    const unread = await run({ ...REPO, agreed_monthly_max_usd: 7 }, routes);
    assert.equal(unread.out.error.code, "PRICE_UNAVAILABLE");
    assert.equal(sent(unread), 0);
  }
  const never = await run(REPO, live(null));
  assert.match(never.out.error.suggestion, /If the price is still not there, update acme-app in the Varity dashboard \(https:.*\), or pass a different app_name/);

  const raised = await run({ ...REPO, agreed_monthly_max_usd: 7 }, live({ fixed_monthly_cost_usd: 7, monthlyTotalUsdE8: "900000000", persistentStorageGb: 10, storageUsdPerGbMonthE8: "16000000" }));
  assert.match(raised.out.message, /It costs up to \$7\.00\/month now and up to \$9\.00\/month after this\..* agreed_monthly_max_usd: 9, /);
  assert.match(raised.out.message, /at most \$57\.60\/month \(Pro\)/, "the largest plan with the app's 10 GB database");
  assert.equal(sent(raised), 0);
});

test("402: an app that never went live is a new app after a failed first deploy, and is waited for during one", async () => {
  const first = (status) => ({
    "GET /api/deployments/acme-app": [200, { deployment: { id: "d1", app_name: "acme-app", status, membership: "durable_only", billing: null } }],
    [PRICE_READ]: DEPLOY_PRICE, "POST /api/deployments": ACCEPTED,
  });
  const args = { repo_url: "https://github.com/acme/app", app_name: "acme-app" };
  const retried = await run(args, first("failed"));
  assert.equal(retried.out.success, true, JSON.stringify(retried.out));
  assert.equal(retried.calls.filter((call) => call === "POST /api/deployments").length, 1);
  const running = await run(args, first("deploying"));
  assert.equal(running.out.error.code, "DEPLOY_IN_PROGRESS");
  assert.equal(running.calls.filter((call) => call === "POST /api/deployments").length, 0);
});

test("a deleted namesake permits one repo create without replacement consent", async () => {
  const { out, calls } = await run(
    { repo_url: "https://github.com/acme/app", app_name: "acme-app" },
    {
      [PRICE_READ]: DEPLOY_PRICE,
      "GET /api/deployments/acme-app": [200, {
        deployment: { id: "d1", app_name: "acme-app", status: "deleted" },
      }],
      "POST /api/deployments": ACCEPTED,
    },
  );
  assert.equal(out.success, true, JSON.stringify(out));
  assert.equal(out.data.confirmation_required, undefined);
  assert.equal(calls.filter((call) => call === "POST /api/deployments").length, 1);
});
