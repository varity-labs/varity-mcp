/**
 * mcp#111: deploying a repo or image to an app name that is already live
 * starts a new release run on the same deployment. The user must be told it
 * replaces their app and must pass confirm_replace: true; the unconfirmed
 * call sends no POST.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.VARITY_GATEWAY_URL = "https://gw.test";
process.env.VARITY_DEPLOY_KEY = "deploy-key";
process.env.HOME = mkdtempSync(join(tmpdir(), "varity-replace-"));
delete process.env.VARITY_API_KEY;

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createVarityServer } = await import("../dist/server.js");
const { ElicitRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
const { AGREED, DEPLOY_PRICE, PRICE_READ } = await import("./fixtures/priced-deploy.mjs");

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
    const [status, body] = routes[route] ?? [404, { code: "not_found", message: "Not found" }];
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
  deployment: { id: "d1", app_name: "acme-app", status: "live", public_url: "https://acme-app.varity.app" },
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
  assert.match(out.message, /already live/);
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
    { repo_url: "https://github.com/acme/app", app_name: "acme-app", confirm_replace: true },
    {
      "GET /api/deployments/acme-app": [200, LIVE],
      "POST /api/deployments": ACCEPTED,
    }
  );
  assert.equal(out.success, true, JSON.stringify(out));
  assert.equal(calls.filter((call) => call === "POST /api/deployments").length, 1, calls.join(", "));
});

test("2.3.31 live: replacing a paid live app needs its price agreed, and a client with a dialog is always asked", async () => {
  const REPO = { repo_url: "https://github.com/acme/app", app_name: "acme-app", confirm_replace: true };
  const routes = {
    "GET /api/deployments/acme-app": [200, { deployment: { ...LIVE.deployment, billing: { fixed_monthly_cost_usd: 14 } } }],
    "POST /api/deployments": ACCEPTED,
  };
  const sent = ({ calls }) => calls.filter((call) => call === "POST /api/deployments").length;

  const unseen = await run({ ...REPO, agreed_monthly_max_usd: undefined }, routes);
  assert.equal(unseen.out.data.confirmation_required, true);
  assert.match(unseen.out.message, /up to \$14\.00\/month .* with the same arguments, agreed_monthly_max_usd: 14 and confirm_replace: true\. Or pass a different app_name/);
  assert.equal(sent(unseen), 0);
  assert.equal(sent(await run({ ...REPO, agreed_monthly_max_usd: 7 }, routes)), 0, "a lower agreed price is not enough");
  assert.equal(sent(await run({ ...REPO, agreed_monthly_max_usd: 14 }, routes)), 1);

  const no = await run({ ...REPO, agreed_monthly_max_usd: 14 }, routes, { action: "decline" });
  assert.match(no.asked[0], /already live at https:\/\/acme-app\.varity\.app\. .* Replace it\?$/);
  assert.equal(no.out.error.code, "NOT_CONFIRMED");
  assert.equal(sent(no), 0);
  const yes = await run(REPO, routes, { action: "accept", content: { confirm: true } });
  assert.equal(yes.asked.length, 1);
  assert.equal(sent(yes), 1);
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
