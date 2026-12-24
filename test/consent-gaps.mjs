/**
 * engineering#402: the ways past the price question that the packed 2.3.32 still had.
 * A template over a live app, a restart whose app, price or billing state was not
 * read, a restart that starts billing again, and a price that rose after the question.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { tempDir } from "./helpers/tmp.mjs";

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
writeFileSync(join(project, ".env"), "API_KEY=do-not-show\n");

/** One tool call against a stub gateway; `sent` lists every request that is not a read or a quote. */
async function call(name, args, routes = {}, { dialog, server } = {}) {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createVarityServer(server).connect(serverSide);
  const client = new Client({ name: "gaps", version: "1" }, { capabilities: { roots: {}, ...(dialog ? { elicitation: {} } : {}) } });
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(project).href }] }));
  const asked = [];
  if (dialog) client.setRequestHandler(ElicitRequestSchema, async ({ params }) => { asked.push(params.message); return dialog; });
  await client.connect(clientSide);
  const sent = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const { pathname, search } = new URL(url);
    const route = `${init.method ?? "GET"} ${pathname}`;
    if (init.method && init.method !== "GET" && pathname !== "/api/pricing/machine-quote") { sent.push(route); return { ok: true, status: 202, json: async () => ACCEPTED[1] }; }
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

const PAID = { state: "active", fixed_monthly_cost_usd: 14 };
const live = (billing, extra = {}) => [200, { deployment: {
  id: "d1", app_name: "acme-app", status: "live", runtime: "dynamic", membership: "registry_durable", public_url: "https://acme-app.varity.app",
  resource_profile: { attached_resources: [] }, billing, ...extra,
} }];

test("a template with the name of a live app asks the replacement question; only confirm_replace with its price replaces it", async () => {
  const template = (extra) => ({ "GET /api/templates/demo": [200, { template: { id: "demo", name: "Demo", requiredEnv: [], pricing: { monthlyUsd: 23.19 }, ...extra } }] });
  const database = live(PAID, { resource_profile: { persistent_storage_gb: 5, attached_resources: [{ service: "postgres", size_gb: 10 }] } });
  const routes = { ...template(), [APP]: database };
  const AGREED = { confirm_replace: true, agreed_monthly_max_usd: 23.19 };
  const cases = [["varity_deploy_template", { template: "demo", name: "acme-app" }], ["varity_deploy_template", { template: "demo", name: "acme-app" }, REMOTE], ["varity_deploy_agent", { agent: "demo", name: "acme-app" }]];
  for (const [tool, args, server] of cases) {
    for (const early of [{}, { confirm: true, agreed_monthly_max_usd: 23.19 }, { confirm_replace: true }, { ...AGREED, agreed_monthly_max_usd: 23 }]) {
      const first = await call(tool, { ...args, ...early }, routes, { server });
      assert.deepEqual(first.sent, [], `${tool} ${JSON.stringify(early)}`);
      assert.match(first.text, /An app named acme-app is already live at https:\/\/acme-app\.varity\.app\. Deploying Demo replaces its running version/);
      assert.match(first.text, /It costs up to \$14\.00\/month .* now\. The new version costs up to \$23\.19\/month/);
      assert.match(first.text, /stores data in postgres and its own 5 GB volume: Varity refuses a new version that leaves out postgres and its own 5 GB volume, and the app stays as it is/);
      assert.match(first.text, new RegExp(`call ${tool} again with the same arguments, agreed_monthly_max_usd: 23\\.19 and confirm_replace: true\\.`));
    }
    const no = await call(tool, { ...args, ...AGREED }, routes, { server, dialog: { action: "decline" } });
    assert.match(no.asked[0], /already live .* Replace it\?$/);
    assert.deepEqual(no.sent, []);
    assert.equal((await call(tool, { ...args, ...AGREED }, routes, { server })).sent.length, 1);
    assert.deepEqual((await call(tool, { ...args, confirm: true, ...AGREED }, { ...routes, [APP]: [500, { code: "x" }] }, { server })).sent, [], "a name that was not read may be a live app");
  }
  const settings = await call("varity_deploy_template", { template: "demo", name: "acme-app", path: project }, { ...routes, ...template({ requiredEnv: ["API_KEY"] }) }, { dialog: { action: "decline" } });
  assert.match(settings.asked[0], /Deploying Demo with API_KEY from your \.env file replaces/);
  assert.equal(settings.asked.length, 1);
});

test("an app name that Varity rewrites is looked up as rewritten, so it cannot replace a live app unasked", async () => {
  const pricing = { "GET /api/pricing": [200, { monthly_max_usd: 7, quote_scope: "account", preset: { name: "Starter" } }] };
  const cases = [
    ["varity_deploy", { repo_url: "https://github.com/acme/app", app_name: "Acme App", confirm: true, agreed_monthly_max_usd: 7, agreed_smallest_plan_usd: 7 }, pricing],
    ["varity_deploy_template", { template: "demo", name: "Acme App", confirm: true, agreed_monthly_max_usd: 23.19 }, { "GET /api/templates/demo": [200, { template: { id: "demo", name: "Demo", pricing: { monthlyUsd: 23.19 } } }] }],
  ];
  for (const [tool, args, routes] of cases) {
    const { sent, text } = await call(tool, args, { ...routes, [APP]: live(PAID) });
    assert.deepEqual(sent, [], tool);
    assert.match(text, /already live/, tool);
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
        assert.match(text, /[Nn]othing was sent or changed\..*Trying again is safe/s);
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
    assert.match(first.text, /Its billing has stopped: the restart starts billing again, up to \$14\.00\/month/);
    assert.match(first.text, /holds one month's maximum of its plan from the account balance \(\$14\.00\)/);
    assert.doesNotMatch(first.text, /nothing more is held/, "the old hold ended with the billing");
    assert.match(first.text, /agreed_monthly_max_usd: 14 and confirm: true/);
    assert.equal((await call(tool, { ...args, confirm: true, agreed_monthly_max_usd: 14 }, stopped, { server })).sent.length, 1);
  }
  for (const billing of [PAID, { ...PAID, billing_basis: "free_allowance" }]) {
    assert.equal((await call("varity_redeploy", { name: "acme-app" }, { [APP]: live(billing) })).sent.length, 1, "the same price asks nothing");
  }
});

test("a machine names its hourly price and its hold, and a rise in either asks again", async () => {
  const args = { name: "box", profile_id: "mp-1", os_image: "os-1", ssh_public_key: "ssh-ed25519 AAAA", confirm: true };
  const quote = (hourly_usd, authorization_usd) => ({ "POST /api/pricing/machine-quote": [200, { quote_token: "aq1.token-abcdefgh", hourly_usd, authorization_usd }] });
  const agreed = { agreed_hourly_usd: 0.0137, agreed_hold_usd: 0.0274 };
  const first = await call("varity_machines_create", args, quote(0.0137, 0.0274));
  assert.match(first.text, /It costs \$0\.0137\/hour .* Varity holds \$0\.0274 .* minimum charge .* agreed_hourly_usd: 0\.0137, agreed_hold_usd: 0\.0274 and confirm: true/);
  assert.deepEqual(first.sent, []);
  assert.deepEqual((await call("varity_machines_create", { ...args, agreed_hourly_usd: 0.0137 }, quote(0.0137, 0.0274))).sent, []);
  assert.equal((await call("varity_machines_create", { ...args, ...agreed }, quote(0.0137, 0.0274))).sent.length, 1);
  for (const [risen, says] of [[quote(0.0137, 2.74), /The price is now \$2\.74, not the agreed \$0\.0274/], [quote(0.02, 0.0274), /The price is now \$0\.02, not the agreed \$0\.0137/]]) {
    const again = await call("varity_machines_create", { ...args, ...agreed }, risen);
    assert.deepEqual(again.sent, []);
    assert.match(again.text, says);
  }
});

test("a replacement asks again when a price rose since the question, not when it fell", async () => {
  const args = { repo_url: "https://github.com/acme/app", app_name: "acme-app", confirm_replace: true };
  const at = (own, largest) => ({ [APP]: live({ state: "active", fixed_monthly_cost_usd: own }), "GET /api/pricing": [200, { monthly_max_usd: largest, preset: { name: "Pro" } }] });
  const agreed = { agreed_monthly_max_usd: 14, agreed_largest_plan_usd: 56 };
  const first = await call("varity_deploy", args, at(14, 56));
  assert.match(first.text, /agreed_monthly_max_usd: 14, agreed_largest_plan_usd: 56 and confirm_replace: true/);
  for (const [own, largest, sent] of [[14, 56, 1], [15, 56, 0], [14, 99, 0], [13, 56, 1], [14, 50, 1], [14, 14, 1]]) {
    assert.equal((await call("varity_deploy", { ...args, ...agreed }, at(own, largest))).sent.length, sent, `${own} and ${largest}`);
  }
  const template = { "GET /api/templates/demo": [200, { template: { id: "demo", name: "Demo", pricing: { monthlyUsd: 20 } } }], [APP]: live(PAID) };
  for (const [price, sent] of [[19, 0], [20, 1], [21, 1]]) {
    assert.equal((await call("varity_deploy_template", { template: "demo", name: "acme-app", confirm_replace: true, agreed_monthly_max_usd: price }, template)).sent.length, sent);
  }
});
