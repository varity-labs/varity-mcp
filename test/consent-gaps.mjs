/**
 * engineering#402: the ways past the price question that the packed 2.3.32 still had.
 * A template over a live app, a restart whose app, price or billing state was not
 * read, a restart that starts billing again, and a price that changed after the question.
 * Review of round 2: only the exact price agrees, a yes counts for what the dialog said,
 * and one agreement makes one machine.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { tempDir } from "./helpers/tmp.mjs";
import { APP_ID, RESTART_PATH } from "./fixtures/priced-deploy.mjs";

process.env.VARITY_GATEWAY_URL = "https://gw.test";
process.env.VARITY_DEPLOY_KEY = "deploy-key";
process.env.HOME = tempDir("varity-gaps-");
delete process.env.VARITY_API_KEY;

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { ElicitRequestSchema, ListRootsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
const { createVarityServer } = await import("../dist/server.js");

const REMOTE = { toolset: "remote", credentialProvider: async () => "k" };
const APP = "GET /api/deployments/acme-app";
const ACCEPTED = [202, { id: "d1", app_name: "acme-app", status: "deploying", machine_id: "m-1", operation: {} }];
const project = tempDir("varity-gaps-app-");
writeFileSync(join(project, ".env"), "API_KEY=do-not-show\nOTHER_KEY=also-private\n");

/** One tool call against a stub gateway; `sent` lists every request that is not a read or a quote. */
async function call(name, args, routes = {}, { dialog, server } = {}) {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createVarityServer(server).connect(serverSide);
  const client = new Client({ name: "gaps", version: "1" }, { capabilities: { roots: {}, ...(dialog ? { elicitation: {} } : {}) } });
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(project).href }] }));
  const asked = [];
  if (dialog) client.setRequestHandler(ElicitRequestSchema, async ({ params }) => { asked.push(params.message); return typeof dialog === "function" ? dialog(asked.length, routes) : dialog; });
  await client.connect(clientSide);
  const sent = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const { pathname, search } = new URL(url);
    const route = `${init.method ?? "GET"} ${pathname}`;
    if (init.method && init.method !== "GET" && pathname !== "/api/pricing/machine-quote") {
      sent.push(route);
      const refused = routes[route]?.(init);
      if (refused) return { ok: false, status: refused[0], json: async () => refused[1] };
      return { ok: true, status: 202, json: async () => ACCEPTED[1] };
    }
    const served = routes[route + search] ?? routes[route] ?? [404, { code: "deployment_not_found", message: "none" }];
    if (served === "timeout") throw new DOMException("aborted", "AbortError");
    return { ok: served[0] < 300, status: served[0], json: async () => served[1] };
  };
  try {
    const out = JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
    return { out, sent, asked, text: asked[0] ?? out.message ?? `${out.error.message} ${out.error.suggestion}` };
  } finally {
    globalThis.fetch = original;
    await client.close();
  }
}

/** The storage of a database that Varity adds to code, as the price list serves it. */
const DATABASE = [{ service: "postgres", storage_gb: 3, monthly_amount_usd: 0.47 }];
const PAID = { state: "active", fixed_monthly_cost_usd: 14 };
const live = (billing, extra = {}) => [200, { deployment: {
  id: APP_ID, app_name: "acme-app", status: "live", runtime: "dynamic", membership: "registry_durable", public_url: "https://acme-app.varity.app",
  resource_profile: { attached_resources: [] }, billing, ...extra,
} }];

test("a template with the name of a live app asks the replacement question; only confirm_replace with its price replaces it", async () => {
  const template = (extra) => ({ "GET /api/templates/demo": [200, { template: { id: "demo", name: "Demo", requiredEnv: [], pricing: { monthlyUsd: 23.19 }, ...extra } }] });
  const database = live(PAID, { resource_profile: { attached_resources: [{ service: "postgres", size_gb: 10 }] } });
  const routes = { ...template(), [APP]: database };
  const AGREED = { confirm_replace: true, agreed_monthly_max_usd: 23.19 };
  const cases = [["varity_deploy_template", { template: "demo", name: "acme-app" }], ["varity_deploy_template", { template: "demo", name: "acme-app" }, REMOTE], ["varity_deploy_agent", { agent: "demo", name: "acme-app" }]];
  for (const [tool, args, server] of cases) {
    for (const early of [{}, { confirm: true, agreed_monthly_max_usd: 23.19 }, { confirm_replace: true }, { ...AGREED, agreed_monthly_max_usd: 23 }, { ...AGREED, agreed_monthly_max_usd: 9999 }]) {
      const first = await call(tool, { ...args, ...early }, routes, { server });
      assert.deepEqual(first.sent, [], `${tool} ${JSON.stringify(early)}`);
      assert.match(first.text, /^(The price is now .*\. )?Replace the existing app acme-app at https:\/\/acme-app\.varity\.app with Demo\? The app stops for a short time while it restarts\./);
      assert.match(first.text, /Serving: Unverified/);
      assert.match(first.text, /It costs up to \$14\.00\/month now and up to \$23\.19\/month after this\./);
      assert.match(first.text, /The app's data in postgres is kept: Varity refuses a new version without it, and the running version stays\./);
      assert.match(first.text, new RegExp(`call ${tool} again with the same arguments, agreed_monthly_max_usd: 23\\.19 and confirm_replace: true\\.`));
    }
    const no = await call(tool, { ...args, ...AGREED }, routes, { server, dialog: { action: "decline" } });
    assert.match(no.asked[0], /^Replace the existing app acme-app /);
    assert.deepEqual(no.sent, []);
    assert.equal((await call(tool, { ...args, ...AGREED }, routes, { server })).sent.length, 1);
    assert.deepEqual((await call(tool, { ...args, confirm: true, ...AGREED }, { ...routes, [APP]: [500, { code: "x" }] }, { server })).sent, [], "a name that was not read may be a live app");
  }
  const settings = await call("varity_deploy_template", { template: "demo", name: "acme-app", path: project }, { ...routes, ...template({ requiredEnv: ["API_KEY"] }) }, { dialog: { action: "decline" } });
  assert.match(settings.asked[0], /with Demo and API_KEY from your \.env file\?/);
  assert.equal(settings.asked.length, 1);
});

test("an app name that Varity rewrites is looked up as rewritten, so it cannot replace a live app unasked", async () => {
  const pricing = { "GET /api/pricing": [200, { monthly_max_usd: 7, quote_scope: "account", preset: { name: "Starter" }, attached_services: DATABASE }] };
  const cases = [
    ["varity_deploy", { repo_url: "https://github.com/acme/app", app_name: "Acme App", confirm: true, agreed_monthly_max_usd: 7, agreed_smallest_plan_usd: 7, agreed_static_site_usd: 7 }, pricing],
    ["varity_deploy_template", { template: "demo", name: "Acme App", confirm: true, agreed_monthly_max_usd: 23.19 }, { "GET /api/templates/demo": [200, { template: { id: "demo", name: "Demo", pricing: { monthlyUsd: 23.19 } } }] }],
  ];
  for (const [tool, args, routes] of cases) {
    const { sent, text } = await call(tool, args, { ...routes, [APP]: live(PAID) });
    assert.deepEqual(sent, [], tool);
    assert.match(text, /Replace the existing app /, tool);
  }
});

const RESTARTS = [
  ["varity_redeploy", { name: "acme-app" }],
  ["varity_redeploy", { name: "acme-app" }, REMOTE],
  ["varity_set_env", { deployment: "acme-app", path: project, keys: ["API_KEY"] }],
];

test("a restart whose app, price or billing state was not read sends nothing, also with confirm: true or a yes", async () => {
  const unread = [
    [[503, { code: "x", message: "busy" }], /could not read the app acme-app/],
    ["timeout", /could not read the app acme-app/],
    [live({ state: "active" }), /could not read the price of acme-app/],
    [live(null), /could not read the price of acme-app/],
    [live({ ...PAID, state: null }), /could not read whether acme-app is billed right now/],
  ];
  for (const [tool, args, server] of RESTARTS) {
    for (const [app, says] of unread) {
      for (const [agreed, dialog] of [[{}], [{ confirm: true, agreed_monthly_max_usd: 14 }], [{ confirm: true }, { action: "accept", content: { confirm: true } }]]) {
        const { sent, asked, out, text } = await call(tool, { ...args, ...agreed }, { [APP]: app }, { server, dialog });
        assert.deepEqual([sent, asked], [[], []], `${tool} ${JSON.stringify(app)}`);
        assert.equal(out.success, false);
        assert.match(text, says);
        assert.match(text, /could not read the app/.test(text) ? /nothing was sent or changed\..*Trying again is safe/s : /nothing was sent or changed\. .*Open acme-app in the Varity dashboard \(https:/s);
        if (!/could not read the app/.test(text)) assert.doesNotMatch(text, /in a minute/, "a price or state that is never recorded does not come by itself");
      }
    }
    const gone = await call(tool, { ...args, confirm: true });
    assert.equal(gone.out.error.code, "DEPLOYMENT_NOT_FOUND");
    const refused = await call(tool, { ...args, confirm: true }, { [APP]: [401, { code: "invalid_api_key", message: "Bad key." }] });
    assert.equal(refused.out.error.code, "invalid_api_key", "a refused read keeps its reason");
    assert.deepEqual([...gone.sent, ...refused.sent], []);
  }
});

test("a restart of an app whose billing has stopped says that billing starts again, and needs that price", async () => {
  const stopped = { [APP]: live({ ...PAID, state: "stopped" }) };
  for (const [tool, args, server] of RESTARTS) {
    const first = await call(tool, { ...args, confirm: true }, stopped, { server });
    assert.deepEqual(first.sent, [], tool);
    assert.match(first.text, /Its billing has stopped, and this starts it again at up to \$14\.00\/month\./);
    assert.match(first.text, /holds one month's price from your balance \(\$14\.00\)/);
    assert.doesNotMatch(first.text, /stays online|visitors move to the new copy/, "it is not running now");
    assert.match(first.text, /agreed_monthly_max_usd: 14 and confirm: true/);
    assert.equal((await call(tool, { ...args, confirm: true, agreed_restart: first.out.data.agreed_restart, agreed_monthly_max_usd: 14 }, stopped, { server })).sent.length, 1);
  }
  for (const billing of [PAID, { ...PAID, billing_basis: "free_allowance" }]) {
    assert.equal((await call("varity_redeploy", { name: "acme-app" }, { [APP]: live(billing) })).sent.length, 1, "the same price asks nothing");
  }
});

const BOX = { name: "box", profile_id: "mp-1", os_image: "os-1", ssh_public_key: "ssh-ed25519 AAAA", confirm: true };
const machineQuote = (hourly_usd, authorization_usd) => ({ "POST /api/pricing/machine-quote": [200, { quote_token: "aq1.token-abcdefgh", hourly_usd, authorization_usd }] });

test("a machine names its hourly price and its hold, and a rise in either asks again", async () => {
  const agreed = { agreed_hourly_usd: 0.0137, agreed_hold_usd: 0.0274, idempotency_key: "agreed-key-1" };
  const first = await call("varity_machines_create", BOX, machineQuote(0.0137, 0.0274));
  assert.match(first.text, /It costs \$0\.0137\/hour .* Varity holds \$0\.0274 .* minimum charge .* agreed_hourly_usd: 0\.0137, agreed_hold_usd: 0\.0274, idempotency_key: "[\w:.-]+" and confirm: true/);
  assert.deepEqual(first.sent, []);
  for (const missing of Object.keys(agreed)) {
    const { [missing]: _left, ...rest } = agreed;
    assert.deepEqual((await call("varity_machines_create", { ...BOX, ...rest }, machineQuote(0.0137, 0.0274))).sent, [], missing);
  }
  assert.equal((await call("varity_machines_create", { ...BOX, ...agreed }, machineQuote(0.0137, 0.0274))).sent.length, 1);
  for (const [risen, says] of [[machineQuote(0.0137, 2.74), /The price is now \$2\.74, not the agreed \$0\.0274/], [machineQuote(0.02, 0.0274), /The price is now \$0\.02, not the agreed \$0\.0137/]]) {
    const again = await call("varity_machines_create", { ...BOX, ...agreed }, risen);
    assert.deepEqual(again.sent, []);
    assert.match(again.text, says);
  }
});

test("one agreement makes one machine: the confirming call carries the key of the answer, and its repeat is refused plainly", async () => {
  const made = new Set();
  const routes = { ...machineQuote(0.0137, 0.0274), "POST /api/machines": ({ headers }) => {
    const key = new Headers(headers).get("idempotency-key");
    if (made.has(key)) return [409, { code: "idempotency_conflict", message: "Idempotency-Key was reused with a different request." }];
    made.add(key);
  } };
  const first = await call("varity_machines_create", BOX, routes);
  const { idempotency_key } = first.out.data;
  const agreed = { ...BOX, agreed_hourly_usd: 0.0137, agreed_hold_usd: 0.0274 };
  assert.deepEqual((await call("varity_machines_create", agreed, routes)).sent, [], "without the key a repeat could not be told from a second machine");
  assert.equal((await call("varity_machines_create", { ...agreed, idempotency_key }, routes)).out.success, true);
  const repeat = await call("varity_machines_create", { ...agreed, idempotency_key }, routes);
  assert.equal(repeat.out.error.code, "MACHINE_ALREADY_REQUESTED");
  assert.match(repeat.text, /no second one was created.*varity_machines_list/s);
  assert.deepEqual([...made], [idempotency_key]);
});

const YES = { action: "accept", content: { confirm: true } };
const priced = (app, largest, site = 0, database = DATABASE) => ({
  "GET /api/pricing?profile=web-app": [200, { monthly_max_usd: app, preset: { name: "Starter" } }],
  "GET /api/pricing?profile=web-app&preset=pro": [200, { monthly_max_usd: largest, preset: { name: "Pro" } }],
  "GET /api/pricing?profile=web-app&preset=pro&services=postgres": [200, { monthly_max_usd: largest + 0.47, preset: { name: "Pro" }, attached_services: database }],
  "GET /api/pricing?profile=static-site": [200, { monthly_max_usd: site, quote_scope: "account" }],
});
const REPO = { repo_url: "https://github.com/acme/app", app_name: "acme-app" };
const demo = (monthlyUsd) => ({ "GET /api/templates/demo": [200, { template: { id: "demo", name: "Demo", requiredEnv: [], pricing: { monthlyUsd } } }] });
const DEMO = { template: "demo", name: "acme-app" };

// Gateway public-api.ts: a ranked static rate has no server-plan components.
const ranked = fixed_monthly_cost_usd => ({
  billing_basis: fixed_monthly_cost_usd === 0 ? "free_allowance" : "paid", active_seconds_this_month: 100,
  state: "active", basis: null, priceVersion: null, monthlyBaseUsdE8: null,
  persistentStorageGb: null, storageUsdPerGbMonthE8: null, monthlyStorageUsdE8: null,
  monthlyTotalUsdE8: null, fixed_monthly_cost_usd, accrued_this_month_usd: 0, currency: "USD",
});
const siteRoutes = rate => ({
  ...priced(7, 56, 9), [APP]: live(ranked(rate), { runtime: "static", resource_profile: null }),
});
for (const rate of [0, 1]) {
  test(`R7 static: replace a $${rate} site only at its rank and the quoted server ceiling`, async () => {
    const routes = siteRoutes(rate);
    const first = await call("varity_deploy", REPO, routes);
    assert.deepEqual(first.sent, []);
    assert.equal(first.out.data?.confirmation_required, true, first.text);
    assert.equal(first.out.data.price.monthly_max_usd, rate);
    assert.equal(first.out.data.price.largest_plan_monthly_max_usd, 56.47);
    assert.match(first.text, rate ? /\$1\.00\/month/ : /free on this account/);
    assert.match(first.text, /server.*\$56\.47\/month.*database storage included/);
    assert.doesNotMatch(first.text, /\$9\.00|nothing is held/);
    const args = { ...REPO, confirm_replace: true, agreed_monthly_max_usd: rate };
    const agreed = { ...args, agreed_largest_plan_usd: 56.47 };
    for (const stale of [args, { ...agreed, agreed_monthly_max_usd: 1 - rate }, { ...agreed, agreed_largest_plan_usd: 56 }]) {
      assert.deepEqual((await call("varity_deploy", stale, routes)).sent, []);
    }
    for (const dialog of [YES, undefined]) {
      const result = await call("varity_deploy", dialog ? REPO : agreed, routes, { dialog });
      assert.equal(result.asked.length, dialog ? 1 : 0);
      assert.deepEqual(result.sent, ["POST /api/deployments"]);
    }
    const changed = await call("varity_deploy", REPO, routes, { dialog(count, current) {
      Object.assign(current, priced(7, 99));
      return count === 1 ? YES : { action: "decline" };
    } });
    assert.match(changed.asked[1], /\$99\.47/);
    assert.deepEqual(changed.sent, []);
  });
}

test("R7 static: an image uses server quotes, a template uses its catalog price, and storage is not inferred", async () => {
  const image = { image: "ghcr.io/acme/app:1", app_name: "acme-app" };
  for (const dialog of [YES, undefined]) {
    const routes = { ...siteRoutes(0), ...demo(20) };
    const result = await call("varity_deploy", { ...image, confirm_replace: true, agreed_monthly_max_usd: 7, agreed_largest_plan_usd: 56 }, routes, { dialog });
    assert.deepEqual(result.sent, ["POST /api/deployments"]);
    const template = await call("varity_deploy_template", { ...DEMO, confirm_replace: true, agreed_monthly_max_usd: 20 }, routes, { dialog });
    assert.deepEqual(template.sent, ["POST /api/templates/demo/deploy"]);
    const volume = await call("varity_deploy", { ...REPO, volume_size: 10, volume_path: "/data" }, routes, { dialog });
    assert.deepEqual([volume.asked, volume.sent], [[], []]);
    assert.equal(volume.out.error.code, "PRICE_UNAVAILABLE");
  }
});

test("R7 static: unknown dynamic components, missing rank or missing uplift never authorize replacement", async () => {
  for (const routes of [
    { ...siteRoutes(1), [APP]: live(ranked(1)) },
    { ...siteRoutes(1), [APP]: live({ ...ranked(1), monthlyTotalUsdE8: "700000000" }) },
    { ...siteRoutes(0), [APP]: live({ ...ranked(0), fixed_monthly_cost_usd: null }, { runtime: "static" }) },
    siteRoutes(null), siteRoutes(-1), { [APP]: siteRoutes(1)[APP], "GET /api/pricing": [503, { code: "unavailable" }] },
  ]) {
    for (const dialog of [YES, undefined]) {
      const result = await call("varity_deploy", { ...REPO, confirm_replace: true, agreed_monthly_max_usd: 1, agreed_largest_plan_usd: 56.47 }, routes, { dialog });
      assert.deepEqual([result.asked, result.sent], [[], []]);
      assert.equal(result.out.error.code, "PRICE_UNAVAILABLE");
    }
  }
});

test("R7 static: a restart reports the gateway remedy, not a missing server price", async () => {
  const result = await call("varity_redeploy", { name: "acme-app" }, {
    ...siteRoutes(0),
    [`POST ${RESTART_PATH}`]: () => [409, { code: "restart_unavailable", message: "No restart." }],
  });
  assert.equal(result.out.error.code, "restart_unavailable");
  assert.match(result.out.error.suggestion, /varity_deploy again with the same app_name/);
});

test("R7b: a second template call must agree to the exact setting names, including replacements", async () => {
  for (const [tool, input] of [["varity_deploy_template", DEMO], ["varity_deploy_agent", { agent: "demo", name: "acme-app" }]]) {
    for (const replace of [false, true]) {
      const routes = requiredEnv => ({
        "GET /api/templates/demo": [200, { template: { id: "demo", name: "Demo", pricing: { monthlyUsd: 20 }, requiredEnv } }],
        ...(replace ? { [APP]: live(PAID) } : {}),
      });
      const args = { ...input, path: project };
      const first = await call(tool, args, routes(["API_KEY"]));
      assert.deepEqual(first.sent, []);
      assert.match(first.text, /API_KEY/);
      const paid = { ...args, agreed_monthly_max_usd: 20, [replace ? "confirm_replace" : "confirm"]: true };
      const missing = await call(tool, paid, routes(["OTHER_KEY"]));
      assert.deepEqual(missing.sent, [], "price alone cannot authorize a different key");
      assert.deepEqual(first.out.data.keys, ["API_KEY"]);
      assert.match(first.text, /agreed_env_keys: \["API_KEY"\]/);
      const agreed = { ...paid, agreed_env_keys: first.out.data.keys };
      for (const keys of [["OTHER_KEY"], ["API_KEY", "OTHER_KEY"], []]) {
        const changed = await call(tool, agreed, routes(keys));
        assert.deepEqual(changed.sent, []);
        assert.equal(changed.out.data.confirmation_required, true);
        assert.deepEqual(changed.out.data.keys, keys);
        assert.doesNotMatch(JSON.stringify(changed), /do-not-show|also-private/);
      }
      const reordered = await call(tool, { ...paid, agreed_env_keys: ["OTHER_KEY", "API_KEY"] }, routes(["API_KEY", "OTHER_KEY"]));
      assert.deepEqual(reordered.sent, []);
      assert.deepEqual(reordered.out.data.keys, ["API_KEY", "OTHER_KEY"]);
      let submitted;
      const same = await call(tool, agreed, { ...routes(["API_KEY"]),
        "POST /api/templates/demo/deploy": init => { submitted = Object.keys(JSON.parse(init.body).env); } });
      assert.deepEqual(same.sent, ["POST /api/templates/demo/deploy"]);
      assert.deepEqual(submitted, ["API_KEY"]);
      assert.doesNotMatch(JSON.stringify([first, missing, same]), /do-not-show|also-private/);
    }
  }
});

const invalidAmounts = [-1, Infinity, NaN, "7", null];
const machineArgs = { ...BOX, agreed_hourly_usd: 1, agreed_hold_usd: 2, idempotency_key: "agreed-key-1" };
const appArgs = { ...REPO, confirm: true, agreed_monthly_max_usd: 56.47, agreed_smallest_plan_usd: 7, agreed_static_site_usd: 0 };
for (const [label, tool, args, quotes] of [
  ["app", "varity_deploy", appArgs, invalidAmounts.flatMap(n => [priced(n, 56), priced(7, 56, n)])],
  ["template", "varity_deploy_template", { ...DEMO, confirm: true, agreed_monthly_max_usd: 20 }, invalidAmounts.map(demo)],
  ["storage", "varity_deploy", appArgs, [...invalidAmounts, 0].flatMap(n => ["storage_gb", "monthly_amount_usd"].map(field =>
    priced(7, 56, 0, [{ ...DATABASE[0], [field]: n }]))).concat(priced(7, 56, 0, [{ ...DATABASE[0], storage_gb: 1.5 }]))],
  ["machine", "varity_machines_create", machineArgs, [...invalidAmounts, 0].flatMap(n => [machineQuote(n, 2), machineQuote(1, n)])],
]) {
  test(`R7b: invalid ${label} prices cannot reach a dialog or a create`, async () => {
    for (const routes of quotes) {
      for (const dialog of [YES, undefined]) {
        const { asked, sent, out } = await call(tool, args, routes, { dialog });
        assert.deepEqual(sent, []);
        assert.deepEqual(asked, []);
        assert.equal(out.error?.code, "PRICE_UNAVAILABLE");
      }
    }
  });
}

test("R7b: free app and template prices remain valid", async () => {
  for (const dialog of [YES, undefined]) {
    const app = await call("varity_deploy", { ...appArgs, agreed_smallest_plan_usd: 0 }, priced(0, 56), { dialog });
    const template = await call("varity_deploy_template", { ...DEMO, confirm: true, agreed_monthly_max_usd: 0 }, demo(0), { dialog });
    assert.deepEqual([app.sent.length, template.sent.length], [1, 1]);
  }
});

function originProject() {
  const path = tempDir("varity-origin-");
  mkdirSync(join(path, ".git"));
  writeFileSync(join(path, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/private\n');
  writeFileSync(join(path, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(path, "index.html"), "local-only");
  return path;
}

for (const dialog of [undefined, YES]) {
  test(`R7 inferred origin: price replacement storage before create (${dialog ? "dialog" : "arguments"})`, async () => {
    const args = { path: originProject(), app_name: "acme-app", volume_size: 10, volume_path: "/data",
      confirm_replace: true, agreed_monthly_max_usd: 14, agreed_largest_plan_usd: 56 };
    const source = { type: "repository", repo_url: "https://github.com/acme/private" };
    const billing = { ...PAID, monthlyTotalUsdE8: "1400000000" };
    const create = "POST /api/deployments";
    let body;
    const routes = { ...priced(7, 56), [APP]: live(billing, { source }), [create]: init => { body = JSON.parse(init.body); } };
    const missing = await call("varity_deploy", args, routes, { dialog });
    assert.deepEqual([missing.out.error?.code, missing.sent, missing.asked.length], ["PRICE_UNAVAILABLE", [], 0]);
    routes[APP] = live({ ...billing, storageUsdPerGbMonthE8: "10000000" }, { source });
    routes["GET /api/pricing?profile=web-app&persistent_gb=10&preset=pro"] = [200, { monthly_max_usd: 57, preset: { name: "Pro" } }];
    const paid = await call("varity_deploy", { ...args, agreed_monthly_max_usd: 15, agreed_largest_plan_usd: 57 }, routes, { dialog });
    assert.deepEqual(paid.sent, [create], paid.text);
    if (dialog) assert.match(paid.text, /\$15\.00\/month after this/);
    assert.deepEqual([body.repo_url, body.volume_size_gb, body.volume_path], [source.repo_url, 10, "/data"]);
  });
}

test("R7: repository approval alone never sends local files when the origin is unreadable", async () => {
  const path = originProject();
  const create = "POST /api/deployments";
  const routes = { ...priced(7, 56), [create]: () => [422, { code: "source_repository_unreadable" }] };
  const args = { path, app_name: "acme-app" };
  const result = await call("varity_deploy", args, routes, { dialog: n => n === 1 ? YES : { action: "decline" } });
  assert.deepEqual(result.sent, [create]);
  assert.match(result.asked[1], /send .*local files/i);
  assert.equal(result.out.error.code, "NOT_CONFIRMED");
  const paid = await call("varity_deploy", { ...args, confirm: true, agreed_monthly_max_usd: 56.47,
    agreed_smallest_plan_usd: 7, agreed_static_site_usd: 0 }, routes);
  assert.deepEqual(paid.sent, [create]);
  assert.match(paid.text, /confirm_upload: true/);
});

test("R7: upload approval does not authorize saving a private copy", async () => {
  const path = tempDir("varity-retention-");
  writeFileSync(join(path, "index.html"), "local-only");
  const slot = "POST /api/deployments/sources";
  const routes = { ...priced(7, 56), [slot]: () => [404, { code: "uploads_unavailable" }] };
  const args = { path, app_name: "acme-app" };
  const result = await call("varity_deploy", args, routes, { dialog: n => n === 1 ? YES : { action: "decline" } });
  assert.deepEqual(result.sent, [slot]);
  assert.match(result.asked[0], /send .*local files/i);
  assert.match(result.asked[1], /private copy.*until.*delet/i);
  assert.equal(result.out.error.code, "NOT_CONFIRMED");
  const paid = { ...args, confirm: true, agreed_monthly_max_usd: 56.47, agreed_smallest_plan_usd: 7, agreed_static_site_usd: 0 };
  const first = await call("varity_deploy", paid, routes);
  assert.deepEqual(first.sent, []);
  assert.match(first.text, /confirm_upload: true/);
  const second = await call("varity_deploy", { ...paid, confirm_upload: true }, routes);
  assert.deepEqual(second.sent, [slot]);
  assert.match(second.text, /confirm_private_copy: true/);
});

test("R7: a changed template key list aborts before sending settings", async () => {
  const route = "GET /api/templates/demo";
  const catalog = requiredEnv => [200, { template: { id: "demo", name: "Demo", pricing: { monthlyUsd: 20 }, requiredEnv } }];
  for (const after of [[], ["OTHER_KEY"], ["API_KEY", "OTHER_KEY"]]) {
    const result = await call("varity_deploy_template", { ...DEMO, path: project }, { [route]: catalog(["API_KEY"]) },
      { dialog: (_, routes) => { routes[route] = catalog(after); return YES; } });
    assert.match(result.asked[0], /API_KEY/);
    assert.deepEqual(result.sent, []);
    assert.equal(result.out.error.code, "TEMPLATE_SETTINGS_CHANGED");
  }
});

test("R7: invalid current prices cannot authorize a restart at the old price", async () => {
  for (const monthlyTotalUsdE8 of ["bad", "", "-1", "0", "1e9", "1.5", null, 123, "9007199254740992"]) {
    const result = await call("varity_redeploy", { name: "acme-app", confirm: true, agreed_monthly_max_usd: 14 },
      { [APP]: live({ ...PAID, monthlyTotalUsdE8 }) });
    assert.deepEqual(result.sent, [], String(monthlyTotalUsdE8));
    assert.equal(result.out.error.code, "APP_NOT_READ");
  }
});

test("a yes counts only for what the dialog said: the app and the price are read again, and a change is asked about again", async () => {
  const wentLive = { [APP]: live(PAID) };
  const at99 = { [APP]: live({ ...PAID, monthlyTotalUsdE8: "9900000000" }) };
  const at9 = { [APP]: live({ ...PAID, monthlyTotalUsdE8: "900000000" }) };
  const cases = [
    ["varity_deploy", REPO, priced(7, 56), wentLive, /Replace the existing app acme-app/],
    ["varity_deploy", REPO, priced(7, 56), priced(7, 99), /\$99\.47/],
    ["varity_deploy", REPO, priced(7, 56), priced(7, 56, 1), /static site .* costs \$1\.00\/month/],
    ["varity_deploy", REPO, { ...priced(7, 56), ...wentLive }, at99, /up to \$99\.00\/month after this/],
    ["varity_deploy_template", DEMO, demo(20), demo(90), /\$90\.00/],
    ["varity_deploy_template", DEMO, demo(20), wentLive, /Replace the existing app acme-app/],
    ["varity_deploy_agent", { agent: "demo", name: "acme-app" }, demo(20), wentLive, /Replace the existing app acme-app/],
    ["varity_redeploy", { name: "acme-app" }, at9, at99, /\$99\.00/],
    ["varity_set_env", { deployment: "acme-app", path: project, keys: ["API_KEY"] }, at9, at99, /\$99\.00/],
  ];
  for (const [tool, args, before, change, says] of cases) {
    const label = `${tool} ${says}`;
    const during = (then) => (count, routes) => { if (count === 1) Object.assign(routes, change); return count === 1 ? YES : then; };
    const no = await call(tool, args, { ...before }, { dialog: during({ action: "decline" }) });
    assert.equal(no.asked.length, 2, label);
    assert.match(no.asked[1], /^Something changed after your answer, so please answer again\. /, label);
    assert.match(no.asked[1], says, label);
    assert.deepEqual(no.sent, [], label);
    const yes = await call(tool, args, { ...before }, { dialog: during(YES) });
    assert.deepEqual([yes.asked.length, yes.sent.length], [2, 1], label);
    const same = await call(tool, args, { ...before }, { dialog: YES });
    assert.deepEqual([same.asked.length, same.sent.length], [1, 1], `${label}: nothing changed, so it is asked once`);
    const unread = await call(tool, args, { ...before }, { dialog: (_count, routes) => { routes[APP] = [503, { code: "x", message: "busy" }]; return YES; } });
    assert.deepEqual([unread.sent, unread.out.success], [[], false], `${label}: not read again`);
  }
});

test("the static-site price is part of the agreement, and the storage of an added database is named from the served price", async () => {
  const agreed = { confirm: true, agreed_monthly_max_usd: 56.47, agreed_smallest_plan_usd: 7, agreed_static_site_usd: 0 };
  for (const server of [undefined, REMOTE]) {
    const first = await call("varity_deploy", REPO, priced(7, 56), { server });
    assert.match(first.text, /agreed_static_site_usd: 0 and confirm: true/);
    assert.match(first.text, /If the code uses a database, its 3 GB of storage adds \$0\.47\/month\. If the app needs a larger plan, it costs at most \$56\.47\/month \(Pro\), database storage included\./);
    assert.deepEqual((await call("varity_deploy", { ...REPO, ...agreed, agreed_monthly_max_usd: 56 }, priced(7, 56), { server })).sent, [], "the largest amount covers the database");
    assert.equal((await call("varity_deploy", { ...REPO, ...agreed }, priced(7, 56), { server })).sent.length, 1);
    assert.deepEqual((await call("varity_deploy", { ...REPO, ...agreed }, priced(7, 56, 1), { server })).sent, [], "it is no longer free");
    const { agreed_static_site_usd: _left, ...without } = agreed;
    assert.deepEqual((await call("varity_deploy", { ...REPO, ...without }, priced(7, 56), { server })).sent, []);
    const anonymous = { "GET /api/pricing?profile=static-site": [200, { monthly_max_usd: 0, quote_scope: "anonymous" }] };
    for (const unread of [anonymous, { "GET /api/pricing?profile=static-site": [503, { code: "x" }] }, priced(7, 56, 0, null)]) {
      const { out, sent } = await call("varity_deploy", { ...REPO, ...agreed }, { ...priced(7, 56), ...unread }, { server });
      assert.deepEqual([out.error?.code, sent], ["PRICE_UNAVAILABLE", []]);
    }
  }
  const replace = await call("varity_deploy", REPO, { ...priced(7, 56), [APP]: live(PAID) });
  assert.match(replace.text, /If the new code needs a larger plan, the price and the hold go up to at most \$56\.00\/month \(Pro\)\. If the new code needs a database this app does not have, the update fails and the current version stays in place\. Deploy it under a new name instead\. .* agreed_largest_plan_usd: 56 /);
  assert.doesNotMatch(replace.text, /of storage adds|storage included/, "an update cannot add a database");
  const stopped = await call("varity_deploy", REPO, { ...priced(7, 56), [APP]: live({ ...PAID, state: "stopped" }) });
  assert.match(stopped.text, /the update fails and the app stays as it is\./, "nothing runs now");
  for (const server of [undefined, REMOTE]) {
    const routes = { ...priced(7, 56), [APP]: live(PAID, { resource_profile: { attached_resources: [{ service: "postgres", size_gb: 2 }] } }) };
    const database = await call("varity_deploy", REPO, routes, { server });
    assert.doesNotMatch(database.text, /larger plan|agreed_largest_plan_usd|of storage adds|does not have/, "an update of an app with a database keeps its plan and its databases");
    assert.equal((await call("varity_deploy", { ...REPO, confirm_replace: true, agreed_monthly_max_usd: 14 }, routes, { server })).sent.length, 1);
    assert.deepEqual((await call("varity_deploy", { ...REPO, confirm_replace: true, agreed_monthly_max_usd: 15 }, routes, { server })).sent, []);
  }
  const site = await call("varity_deploy", REPO, { ...priced(7, 56), [APP]: live(PAID, { runtime: "static" }) });
  assert.match(site.text, /If the new code uses a database, its 3 GB of storage adds \$0\.47\/month\. If the new code needs a larger plan, .* \$56\.47\/month \(Pro\), database storage included\./, "a static site has no server to update");
  const over = await call("varity_deploy", { image: "ghcr.io/acme/app:1", app_name: "acme-app" }, { ...priced(7, 56), [APP]: live(PAID) });
  assert.doesNotMatch(over.text, /database/);
  const image = await call("varity_deploy", { image: "ghcr.io/acme/app:1", app_name: "acme-app" }, priced(7, 56));
  assert.doesNotMatch(image.text, /database|static/, "an image brings neither");
  assert.match(image.text, /at most \$56\.00\/month \(Pro\)\./);
});

test("two identical confirming calls of a template without a name create one app", async () => {
  const [args, agreed] = [{ template: "demo" }, { confirm: true, agreed_monthly_max_usd: 20 }];
  for (const [tool, given, server] of [["varity_deploy_template", args], ["varity_deploy_template", args, REMOTE], ["varity_deploy_agent", { agent: "demo" }]]) {
    const routes = demo(20);
    const first = await call(tool, given, routes, { server });
    const { name } = first.out.data;
    assert.match(name, /^demo-[0-9a-f]{8}$/);
    assert.match(first.text, new RegExp(`^Deploy Demo as ${name}\\? .*agreed_monthly_max_usd: 20, name: "${name}" and confirm: true\\.$`));
    for (let i = 0; i < 2; i++) {
      const nameless = await call(tool, { ...given, ...agreed }, routes, { server });
      assert.deepEqual([nameless.sent, nameless.out.data.confirmation_required], [[], true], "without the name a repeat could not be told from a second app");
    }
    const made = [];
    for (let i = 0; i < 2; i++) {
      const { sent, out } = await call(tool, { ...given, ...agreed, name }, routes, { server });
      made.push(...sent);
      if (i) assert.equal(out.error.code, "DEPLOY_IN_PROGRESS");
      routes[`GET /api/deployments/${name}`] = [200, { deployment: { id: "d1", app_name: name, status: "deploying", membership: "durable_only", billing: null } }];
    }
    assert.equal(made.length, 1, tool);
  }
  const asked = await call("varity_deploy_template", args, demo(20), { dialog: YES });
  assert.match(asked.asked[0], /^Deploy Demo as demo-[0-9a-f]{8}\?/);
  assert.deepEqual([asked.asked.length, asked.sent.length], [1, 1]);
});

test("an app with a volume of its own is refused before any replacement question", async () => {
  const own = { ...priced(7, 56), ...demo(20), [APP]: live(PAID, { resource_profile: { persistent_storage_gb: 5, attached_resources: [] } }) };
  for (const [tool, args, server] of [["varity_deploy", REPO], ["varity_deploy", REPO, REMOTE], ["varity_deploy_template", DEMO]]) {
    for (const dialog of [undefined, YES]) {
      const { out, sent, asked, text } = await call(tool, args, own, { server, dialog });
      assert.deepEqual([out.error?.code, sent, asked], ["APP_HAS_OWN_VOLUME", [], []], tool);
      assert.match(text, /acme-app keeps its data on its own 5 GB volume.*new version.*Nothing was sent or changed\./);
    }
  }
});

test("each question says in short true words whether the app stays online, what is lost and what is held", async () => {
  const HOLD = "Varity holds one month's price from your balance ($14.00) and releases what you do not use, usually within 30 minutes after the app stops.";
  const RealDate = globalThis.Date;
  const at = (time) => { globalThis.Date = class extends RealDate { constructor(...given) { super(...(given.length ? given : [time])); } static now() { return RealDate.now(); } }; };
  try {
    for (const [time, monthEnd] of [["2026-12-31T21:59:00Z", false], ["2026-12-31T22:01:00Z", true], ["2027-01-01T00:01:00Z", false]]) {
      at(time);
      const { text } = await call("varity_deploy", REPO, { ...priced(7, 56), [APP]: live(PAID) });
      assert.match(text, /with the new code\? The current copy stays in place; visitors move to the new copy when it is ready\. It costs up to \$14\.00\/month, as now\./);
      assert.match(text, /Files the app wrote while running are lost\. Varity holds/);
      assert.ok(text.includes(HOLD), text);
      assert.equal(text.includes("The month is about to end, so Varity can hold another $14.00 for a few hours."), monthEnd, time);
      assert.doesNotMatch(text, /running version is replaced|already holds|nothing is stored|last two hours/);
    }
  } finally {
    globalThis.Date = RealDate;
  }
  const fresh = await call("varity_deploy", REPO, priced(7, 56));
  assert.match(fresh.text, /^Deploy acme-app\? An app with a server costs up to \$7\.00/);
  assert.doesNotMatch(fresh.text, /reads the code|Free accounts/);
  const site = await call("varity_deploy", REPO, { ...priced(7, 56), [APP]: live(PAID, { runtime: "static" }) });
  assert.doesNotMatch(site.text, /online|stops for|may be away|Files the app wrote/);
  const settings = await call("varity_set_env", { deployment: "acme-app", path: project, keys: ["API_KEY"] }, { [APP]: live(PAID) });
  assert.match(settings.text, /The app may be away for a short time\./, "a settings change stops any app");
  const restart = await call("varity_redeploy", { name: "acme-app" }, { [APP]: live({ ...PAID, monthlyTotalUsdE8: "1600000000" }) });
  assert.match(restart.text, /^Restart acme-app\? The current copy stays in place; .* \(\$16\.00, \$2\.00 more than now\)/);
  const agent = await (async () => {
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await createVarityServer().connect(serverSide);
    const client = new Client({ name: "gaps", version: "1" });
    await client.connect(clientSide);
    const { tools } = await client.listTools();
    await client.close();
    return tools.find((tool) => tool.name === "varity_deploy_agent");
  })();
  assert.match(agent.inputSchema.properties.name.description, /name of a live app replaces that app/);
});

test("a replacement needs the exact prices of now: one that rose, fell or was made up is asked about again", async () => {
  const args = { repo_url: "https://github.com/acme/app", app_name: "acme-app", confirm_replace: true };
  const at = (own, largest) => ({ [APP]: live({ state: "active", fixed_monthly_cost_usd: own }), "GET /api/pricing": [200, { monthly_max_usd: largest, preset: { name: "Pro" }, attached_services: DATABASE }] });
  const agreed = { agreed_monthly_max_usd: 14, agreed_largest_plan_usd: 56 };
  const first = await call("varity_deploy", args, at(14, 56));
  assert.match(first.text, /agreed_monthly_max_usd: 14, agreed_largest_plan_usd: 56 and confirm_replace: true/);
  for (const [own, largest, sent] of [[14, 56, 1], [15, 56, 0], [14, 99, 0], [13, 56, 0], [14, 50, 0], [14, 14, 1]]) {
    assert.equal((await call("varity_deploy", { ...args, ...agreed }, at(own, largest))).sent.length, sent, `${own} and ${largest}`);
  }
  const template = { "GET /api/templates/demo": [200, { template: { id: "demo", name: "Demo", pricing: { monthlyUsd: 20 } } }], [APP]: live(PAID) };
  for (const [price, sent] of [[19, 0], [20, 1], [21, 0], [9999, 0]]) {
    assert.equal((await call("varity_deploy_template", { template: "demo", name: "acme-app", confirm_replace: true, agreed_monthly_max_usd: price }, template)).sent.length, sent);
  }
});
