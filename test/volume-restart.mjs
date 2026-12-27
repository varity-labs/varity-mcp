import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { tempDir } from "./helpers/tmp.mjs";
import { APP_ID, RESTART_PATH, PATCH_ENV } from "./fixtures/priced-deploy.mjs";
const stable = "dd774471-0e91-437c-ba79-6226b411ab13";
const other = "e8f63c92-8f72-47cc-a96e-ec9198da6212";

process.env.VARITY_GATEWAY_URL = "https://gw.test";
process.env.VARITY_DEPLOY_KEY = "test-key";
process.env.HOME = tempDir("volume-home-");
delete process.env.VARITY_API_KEY;
const { createVarityServer } = await import("../dist/server.js");
const project = tempDir("volume-project-");
writeFileSync(join(project, ".env"), "API_KEY=do-not-show\nOTHER=also-private\n");
const app = "/api/deployments/shop";
const run = "/api/deployments/runs/run-1";
const agreed = { confirm: true, agreed_monthly_max_usd: 14 };
const local = { name: "varity_redeploy", args: { name: "shop" }, write: `POST ${RESTART_PATH}` };
const remote = { ...local, server: { toolset: "remote", credentialProvider: async () => "k" } };
const settings = { name: "varity_set_env", args: { deployment: "shop", path: project, keys: ["API_KEY"] }, write: PATCH_ENV };

async function call(tool, { consent, storage = { own_volume: true }, dialog, changed, refusal } = {}) {
  const [server, transport] = InMemoryTransport.createLinkedPair();
  await createVarityServer(tool.server).connect(server);
  const client = new Client({ name: "volume", version: "1" }, { capabilities: { roots: {}, elicitation: dialog ? {} : undefined } });
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(project).href }] }));
  const asked = [];
  if (dialog) client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
    asked.push(params.message);
    return dialog;
  });
  await client.connect(transport);
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push(`${init.method} ${path}`);
    // The name is now bound to someone else's release. Only the approved ID can be used.
    if (path.startsWith(`${app}/`)) return { ok: false, status: 409, json: async () => ({ code: "wrong_app" }) };
    if (init.method === "PATCH" && refusal === "timeout") throw new DOMException("timeout", "AbortError");
    const deployment = { id: APP_ID, runtime: "dynamic", billing: { state: "active", fixed_monthly_cost_usd: 14 },
      ...storage, ...(asked.length ? changed : {}) };
    const [status, body] = init.method !== "GET"
      ? refusal ?? [202, { id: deployment.operation_deployment_id ?? deployment.id, status: "redeploying", run_id: "run-1" }]
      : [200, path === run ? { public_status: "deploying" } : { deployment }];
    return { ok: status < 300, status, json: async () => body };
  };
  try {
    const result = await client.callTool({ name: tool.name, arguments: { ...tool.args, ...consent } });
    assert.doesNotMatch(JSON.stringify([result, asked]), /do-not-show|also-private/);
    return { out: JSON.parse(result.content[0].text), calls, asked };
  } finally {
    globalThis.fetch = original;
    await client.close();
  }
}

for (const tool of [local, remote, settings]) {
  const label = `${tool.server ? "remote" : "local"} ${tool.name}`;
  test(`${label}: rebinding after the last GET never redirects a write to the name`, async () => {
    const storage = { own_volume: true, operation_deployment_id: stable };
    const dialog = { action: "accept", content: { confirm: true } };
    const result = await call(tool, { storage, dialog });
    const write = tool.write.replace(APP_ID, stable);
    assert.deepEqual(result.calls, [`GET ${app}`, `GET ${app}`, write, ...(tool === settings ? [] : [`GET ${run}`])]);
    assert.match(result.out.message, /shop/);
    const gone = await call(tool, { storage, dialog, refusal: [404, { code: "deployment_not_found" }] });
    assert.deepEqual(gone.calls, [`GET ${app}`, `GET ${app}`, write]);
    assert.match(gone.out.error.suggestion, /Do not repeat/);
    const mismatch = await call(tool, { storage, dialog, refusal: [409, { code: "deployment_identity_mismatch" }] });
    assert.deepEqual(mismatch.calls, gone.calls);
    assert.equal(mismatch.out.error.code, "deployment_identity_mismatch");
    assert.match(mismatch.out.error.suggestion, /Do not repeat/);
  });
  test(`${label}: two-call consent cannot follow the name to another app or storage configuration`, async () => {
    const volume = { own_volume: true, operation_deployment_id: stable };
    const plain = { own_volume: false, resource_profile: { attached_resources: [] } };
    const first = await call(tool, { storage: volume });
    const consent = { ...agreed, agreed_restart: first.out.data.agreed_restart };
    assert.ok(consent.agreed_restart);
    for (const identity of [{ id: undefined }, { id: " " }, { id: "shop" }, { operation_deployment_id: ".." },
      { operation_deployment_id: "shop" }, { operation_deployment_id: ` ${stable}` }]) {
      const missing = await call(tool, { storage: { ...plain, ...identity } });
      assert.deepEqual(missing.calls, [`GET ${app}`]);
      assert.equal(missing.out.error.code, "APP_NOT_READ");
    }
    for (const storage of [{ ...volume, id: other }, { ...volume, operation_deployment_id: other }, { ...plain, operation_deployment_id: stable },
      { ...volume, id: undefined }, { ...volume, id: " " }]) {
      const second = await call(tool, { storage, consent });
      assert.deepEqual(second.calls, [`GET ${app}`]);
    }
    const before = await call(tool, { storage: { ...plain, resource_profile: null } });
    const after = await call(tool, { storage: { own_volume: true }, consent: { ...agreed, agreed_restart: before.out.data.agreed_restart } });
    assert.deepEqual(after.calls, [`GET ${app}`]);
    if (tool === settings) {
      const renamed = await call({ ...tool, args: { ...tool.args, keys: ["OTHER"] } }, { storage: volume, consent });
      assert.deepEqual(renamed.calls, [`GET ${app}`]);
    }
  });
  test(`${label}: a saved release restarts in place only after consent to interruption, preserved data and hold`, async () => {
    for (const storage of [{ own_volume: true }, { resource_profile: { persistent_storage_gb: 5, attached_resources: [] } }]) {
      const first = await call(tool, { storage });
      assert.match(first.out.message, /stops.*volume.*kept/i);
      assert.match(first.out.message, /holds.*\$14\.00/);
      assert.match(first.out.message, /agreed_monthly_max_usd: 14/);
      if (tool === settings) assert.match(first.out.message, /API_KEY.*start command/);
      assert.deepEqual(first.calls, [`GET ${app}`]);
      const agreed_restart = first.out.data.agreed_restart;
      assert.ok(first.out.message.includes(`agreed_restart: "${agreed_restart}"`));
      for (const consent of [agreed, { confirm: true, agreed_restart }, { ...agreed, agreed_restart, agreed_monthly_max_usd: 15 }]) {
        assert.deepEqual((await call(tool, { storage, consent })).calls, [`GET ${app}`]);
      }
      const accepted = await call(tool, { storage, consent: { ...agreed, agreed_restart } });
      assert.deepEqual(accepted.calls, [`GET ${app}`, tool.write, ...(tool === settings ? [] : [`GET ${run}`])]);
      assert.equal(accepted.out.data.run_id, "run-1");
      assert.match(accepted.out.message, /accepted.*varity_deploy_status/i);
    }
  });

  test(`${label}: a dialog cannot approve a different app under the same name or a disappearing volume`, async () => {
    const denied = await call(tool, { consent: agreed, dialog: { action: "decline" } });
    assert.deepEqual(denied.calls, [`GET ${app}`]);
    for (const changed of [{ id: other }, { own_volume: false }]) {
      const result = await call(tool, { dialog: { action: "accept", content: { confirm: true } }, changed });
      assert.deepEqual(result.calls, [`GET ${app}`, `GET ${app}`]);
      assert.equal(result.out.error.code, "APP_CHANGED");
    }
  });

  test(`${label}: public 409s use the retry flag; no blind resend on 409 or 503`, async () => {
    const code = tool === settings ? "env_update_failed" : "redeploy_failed";
    const consent = { ...agreed, agreed_restart: (await call(tool)).out.data.agreed_restart };
    for (const retryable of [true, false]) {
      const refusal = [409, { code, retryable, message: "do-not-show", action: "also-private" }];
      const { calls, out } = await call(tool, { consent, refusal });
      assert.deepEqual(calls, [`GET ${app}`, tool.write]);
      assert.equal(out.error.code, code);
      assert.doesNotMatch(JSON.stringify(out), /static site|same app_name/i);
      assert.match(out.error.suggestion, /varity_deploy_status/);
      assert.match(out.error.suggestion, retryable ? /wait/i : /do not repeat/i);
      if (tool === settings && !retryable) assert.match(out.error.suggestion, /start command/);
    }
    for (const status of [408, 503]) {
      const ambiguous = await call(tool, { consent, refusal: [status, { code, action: "Retry now.", retryable: true }] });
      assert.deepEqual(ambiguous.calls.filter(c => !c.startsWith("GET")), [tool.write]);
      assert.match(ambiguous.out.error.suggestion, /Do not .*varity_deploy_status/);
    }
  });
}

test("ambiguous PATCH checks only the stable ID; neither live nor restarting proves delivery", async () => {
  for (const status of ["live", "redeploying"]) {
    const storage = { own_volume: true, operation_deployment_id: stable, status };
    const consent = { ...agreed, agreed_restart: (await call(settings, { storage })).out.data.agreed_restart };
    for (const refusal of ["timeout", [503, { code: "env_update_failed", retryable: true }]]) {
      const { calls, out } = await call(settings, { storage, consent, refusal });
      // The public client checks 503 codes against the served billing policy.
      const billing = refusal === "timeout" ? [] : ["GET /api/pricing"];
      assert.deepEqual(calls, [`GET ${app}`, PATCH_ENV.replace(APP_ID, stable), ...billing, `GET /api/deployments/${stable}`]);
      assert.equal(out.error.code, "ENV_UPDATE_UNCONFIRMED");
      assert.match(out.error.message, /not known whether/);
      assert.doesNotMatch(out.error.suggestion, /they arrived|resend|retry|try again/i);
      assert.match(out.error.suggestion, new RegExp(`Do not send.*varity_deploy_status.*${stable}`));
    }
  }
});

test("tool discovery distinguishes restarting the saved version from replacing a volume app", async () => {
  const [server, transport] = InMemoryTransport.createLinkedPair();
  await createVarityServer().connect(server);
  const client = new Client({ name: "volume", version: "1" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    for (const name of ["varity_redeploy", "varity_set_env", "varity_deploy"]) {
      const { description } = tools.find(t => t.name === name);
      assert.match(description, /volume/i);
      assert.match(description, /restart in place|restarts in place/i);
    }
  } finally {
    await client.close();
  }
});
