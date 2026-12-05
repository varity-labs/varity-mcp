/**
 * varity_deploy issue #111: a deploy to an app_name that is already live is
 * silently accepted as a second run with a second hold. Before creating, the
 * tool reads the owner's deployment for that app_name; if it is live it
 * returns a prompt that says the deploy replaces the live app and places a
 * second hold, and asks update-this-app vs pick-a-new-name, offering the
 * explicit `confirm: true` path. A fresh name (or no existing app) proceeds
 * unchanged.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

process.env.VARITY_GATEWAY_URL = "https://gw.test";
process.env.VARITY_DEPLOY_KEY = "deploy-key";

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createVarityServer } = await import("../dist/server.js");

const RUN_ID = "19c9f0b2-5ffa-4391-a096-dd964787f929";
const CREATE = "POST /api/deployments";
const REPO = "https://github.com/acme/my-site";
const RUN = "GET /api/deployments/runs/" + RUN_ID;
const ACCEPTED = [202, { id: "d-2", app_name: "my-site", status: "deploying", run_id: RUN_ID }];
const NO_APP = [404, { code: "deployment_not_found", message: "Deployment not found." }];
const LIVE = [200, { deployment: { id: "d-1", app_name: "my-site", status: "live", url: "https://my-site.varity.app" } }];
const STAGING = [200, { deployment: { id: "d-1", app_name: "my-site", status: "deleted" } }];

/** Routes `METHOD path` to a queue of responses (the last one repeats); records every call. */
function stubGateway(routes) {
  const calls = [];
  const original = globalThis.fetch;
  const used = {};
  globalThis.fetch = async (url, init) => {
    const route = `${init.method} ${new URL(url).pathname}`;
    calls.push({ route, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const queue = routes[route] ?? [[404, { code: "not_found", message: "Not found" }]];
    const index = Math.min(used[route] ?? 0, queue.length - 1);
    used[route] = (used[route] ?? 0) + 1;
    const [status, body] = queue[index];
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

async function deploy(routes, args) {
  const stub = stubGateway(routes);
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createVarityServer().connect(serverSide);
  const client = new Client({ name: "same-name-test", version: "1" });
  await client.connect(clientSide);
  try {
    const result = await client.callTool({ name: "varity_deploy", arguments: args });
    return { out: JSON.parse(result.content[0].text), calls: stub.calls };
  } finally {
    await client.close();
    stub.restore();
  }
}

const creates = (calls) => calls.filter((call) => call.route === CREATE);

test("a live same-name app gets a replace-and-second-hold prompt and no create; confirm: true proceeds", async () => {
  const routes = {
    "GET /api/deployments/my-site": [LIVE],
    [CREATE]: [ACCEPTED],
    [RUN]: [[200, { public_status: "deploying" }]],
  };
  const first = await deploy(routes, { repo_url: REPO, app_name: "my-site" });
  assert.equal(creates(first.calls).length, 0, "nothing is created before the user answers");
  assert.equal(first.out.data.confirmation_required, true);
  assert.match(first.out.message, /replac/i, "says the deploy replaces the live app");
  assert.match(first.out.message, /second hold/i, "says it places a second hold");
  assert.match(first.out.message, /my-site/, "names the app");
  assert.match(first.out.message, /confirm: true/, "offers the explicit confirm path");

  const second = await deploy(routes, { repo_url: REPO, app_name: "my-site", confirm: true });
  assert.equal(creates(second.calls).length, 1, "the confirmed call creates");
  assert.equal(creates(second.calls)[0].body.app_name, "my-site");
  assert.equal(second.out.success, true);
});

test("a fresh name (or an app that is not live) creates with no prompt", async () => {
  const fresh = await deploy({ "GET /api/deployments/fresh-app": [NO_APP], [CREATE]: [ACCEPTED], [RUN]: [[200, { public_status: "deploying" }]] }, { repo_url: REPO, app_name: "fresh-app" });
  assert.equal(fresh.out.success, true);
  assert.equal(fresh.out.data.confirmation_required, undefined);
  assert.equal(creates(fresh.calls).length, 1);

  const deleted = await deploy({ "GET /api/deployments/my-site": [STAGING], [CREATE]: [ACCEPTED], [RUN]: [[200, { public_status: "deploying" }]] }, { repo_url: REPO, app_name: "my-site" });
  assert.equal(deleted.out.success, true);
  assert.equal(creates(deleted.calls).length, 1);
});
