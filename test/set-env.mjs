/**
 * P9-ENV (plan rev 9, V9-1..V9-4, V9-14): varity_set_env reads values only
 * from the project's own .env (inside the project folder after symlinks are
 * resolved), sends all keys in ONE PATCH /api/deployments/:id/env without
 * `replace`, never retries, says the app restarts, and no value ever reaches
 * a response, an error, stderr or telemetry. Template deploy takes required
 * env the same way; both paths share one value scrub (`withoutValues`).
 */
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { test } from "node:test";
import { tempDir } from "./helpers/tmp.mjs";

process.env.VARITY_GATEWAY_URL = "https://gw.test";
process.env.VARITY_DEPLOY_KEY = "api-key";
process.env.HOME = tempDir("varity-setenv-home-");
delete process.env.VARITY_API_KEY;

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createVarityServer } = await import("../dist/server.js");
const { withAgreement } = await import("./fixtures/priced-deploy.mjs");
const { ElicitRequestSchema, ListRootsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");

/** Every test project lives under this folder, which the test client declares as its root. */
const WORKSPACE = realpathSync(tempDir("varity-ws-"));

const SECRET = "sk-test-SECRETVALUE-9f8e7d6c5b4a";
const OTHER = "second \"quoted\" value 42";

function project(files) {
  const dir = tempDir("proj-", WORKSPACE);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

/**
 * Calls one tool with a stubbed gateway; captures every request, stderr write
 * and the result. The client declares `roots` (default: WORKSPACE) and, when
 * `elicit` is given, answers elicitation with it; without `elicit` the call
 * passes `confirm: true` unless the args say otherwise.
 */
async function run(name, args, routes, { roots = [WORKSPACE], elicit } = {}) {
  // set_env reads the app first (J-19); a running app unless the test says otherwise.
  routes = { "GET /api/deployments/shop": [200, { deployment: { id: "shop", runtime: "dynamic", status: "live", billing: { state: "active", fixed_monthly_cost_usd: 7, billing_basis: "paid" } } }], ...routes };
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createVarityServer().connect(serverSide);
  const capabilities = { ...(roots ? { roots: {} } : {}), ...(elicit ? { elicitation: {} } : {}) };
  const client = new Client({ name: "set-env", version: "1" }, { capabilities });
  const asked = [];
  if (roots) client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: roots.map((r) => ({ uri: pathToFileURL(r).href })) }));
  if (elicit) client.setRequestHandler(ElicitRequestSchema, async (request) => { asked.push(request.params.message); return elicit; });
  if (!elicit && !("confirm" in args) && name !== "varity_set_env") args = withAgreement(name, args);
  await client.connect(clientSide);
  const calls = [];
  const stderr = [];
  const original = globalThis.fetch;
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => { stderr.push(String(chunk)); return write(chunk, ...rest); };
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push({ path, method: init.method, body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers });
    const route = routes[`${init.method} ${path}`] ?? routes[path];
    if (route === "timeout") throw new DOMException("aborted", "AbortError");
    const [status, body] = route ?? [404, { code: "not_found" }];
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  try {
    if (name === "varity_set_env" && !elicit && !("confirm" in args)) {
      const first = await client.callTool({ name, arguments: args });
      const question = JSON.parse(first.content[0].text);
      assert.ok(calls.every(c => c.method === "GET"));
      if (!question.data?.confirmation_required) return { out: question, raw: first.content[0].text, calls, stderr: stderr.join(""), asked };
      args = { ...args, confirm: true, agreed_restart: question.data.agreed_restart };
      calls.length = 0; // Subsequent assertions count the confirming call only.
    }
    const result = await client.callTool({ name, arguments: args });
    return { out: JSON.parse(result.content[0].text), raw: result.content[0].text, calls, stderr: stderr.join(""), asked };
  } finally {
    globalThis.fetch = original;
    process.stderr.write = write;
    await client.close();
  }
}

/** What a restart of the $7.00 stub app holds and when it is released. */
const RESTART =
  "Your app restarts to use the new settings. The app may be away for a short time. It costs up to $7.00/month, as now. If the app has a database, its data is kept. " +
  "Varity holds one month's price from your balance ($7.00) and releases what you do not use, usually within 30 minutes after the app stops.";
const ACCEPTED = [202, { id: "d1", status: "redeploying", run_id: "run-1", env: { keys: ["API_KEY", "OTHER"], count: 2 } }];
const ENV_TEXT = `# settings\nexport API_KEY=${SECRET}\nOTHER="${OTHER.replace(/"/g, '\\"')}"\nUNUSED=nope\n`;

function assertNoValues(result) {
  for (const value of [SECRET, OTHER, JSON.stringify(OTHER).slice(1, -1)]) {
    assert.ok(!result.raw.includes(value), `value leaked into output: ${result.raw}`);
    assert.ok(!result.stderr.includes(value), "value leaked into stderr");
  }
}

test("volume settings: only approved names are merged once and acceptance points to status", async () => {
  const result = await run("varity_set_env", {
    deployment: "shop", path: project({ ".env": ENV_TEXT }), keys: ["API_KEY"], agreed_monthly_max_usd: 7,
  }, {
    "GET /api/deployments/shop": [200, { deployment: { id: "shop", runtime: "dynamic", own_volume: true, billing: { state: "active", fixed_monthly_cost_usd: 7 } } }],
    "PATCH /api/deployments/shop/env": ACCEPTED,
  });
  assert.deepEqual(result.calls.map(c => c.method), ["GET", "PATCH"]);
  assert.deepEqual(result.calls[1].body, { env: { API_KEY: SECRET } });
  assert.deepEqual(result.out.data.keys_set, ["API_KEY"]);
  assert.equal(result.out.data.run_id, "run-1");
  assert.match(result.out.message, /accepted.*varity_deploy_status/i);
  assertNoValues(result);
});

test("one PATCH with all requested keys, merge only, says the app restarts; values never echoed", async () => {
  const dir = project({ ".env": ENV_TEXT });
  const result = await run("varity_set_env", { deployment: "shop", path: dir, keys: ["API_KEY", "OTHER"] }, {
    "PATCH /api/deployments/shop/env": ACCEPTED,
  });
  const patches = result.calls.filter((call) => call.method === "PATCH");
  assert.equal(patches.length, 1);
  assert.deepEqual(patches[0].body, { env: { API_KEY: SECRET, OTHER } }, "only the named keys, no replace");
  assert.equal(result.out.success, true);
  assert.equal(result.out.data.count, 2);
  assert.ok(result.out.message.includes(RESTART), result.out.message);
  assertNoValues(result);
});

test("a gateway error that echoes a value comes back redacted", async () => {
  const dir = project({ ".env": ENV_TEXT });
  const result = await run("varity_set_env", { deployment: "shop", path: dir, keys: ["API_KEY", "OTHER"] }, {
    "PATCH /api/deployments/shop/env": [400, { code: "invalid_env", message: `bad value ${SECRET} and ${OTHER}`, action: `retry with ${SECRET}` }],
  });
  assert.equal(result.out.success, false);
  assert.equal(result.out.error.code, "invalid_env");
  assertNoValues(result);
  assert.equal(result.calls.filter((call) => call.method === "PATCH").length, 1, "never retried");
});

test("a 5xx env_update_failed may have arrived: status read, never resent, values scrubbed", async () => {
  const dir = project({ ".env": ENV_TEXT });
  const result = await run("varity_set_env", { deployment: "shop", path: dir, keys: ["API_KEY"] }, {
    "PATCH /api/deployments/shop/env": [502, { code: "env_update_failed", message: `rejected ${SECRET}`, action: "retry later" }],
    "GET /api/deployments/shop": [200, { deployment: { id: "shop", status: "live", billing: { state: "active", fixed_monthly_cost_usd: 7 } } }],
  });
  assert.equal(result.out.error.code, "ENV_UPDATE_UNCONFIRMED");
  assert.equal(result.calls.filter((call) => call.method === "PATCH").length, 1);
  assert.doesNotMatch(JSON.stringify(result.out), /retry later/);
  assertNoValues(result);
});

test("ordinary values like true or 3000 are scrubbed from strings without breaking the JSON", async () => {
  const dir = project({ ".env": "DEBUG=true\nPORT=3000\n" });
  const result = await run("varity_set_env", { deployment: "shop", path: dir, keys: ["DEBUG", "PORT"] }, {
    "PATCH /api/deployments/shop/env": [202, { id: "shop", status: "redeploying", run_id: "run-1", env: { keys: ["DEBUG", "PORT"], count: 2 } }],
  });
  assert.equal(result.out.success, true, "valid JSON with a real boolean");
  assert.equal(result.out.data.count, 2);
  assert.equal(result.out.data.deployment, "shop");
});

test("a timeout is never resent: the tool reads the status instead", async () => {
  const dir = project({ ".env": ENV_TEXT });
  const result = await run("varity_set_env", { deployment: "shop", path: dir, keys: ["API_KEY"] }, {
    "PATCH /api/deployments/shop/env": "timeout",
    "GET /api/deployments/shop": [200, { deployment: { id: "shop", status: "redeploying", billing: { state: "active", fixed_monthly_cost_usd: 7 } } }],
  });
  assert.equal(result.out.error.code, "ENV_UPDATE_UNCONFIRMED");
  assert.equal(result.calls.filter((call) => call.method === "PATCH").length, 1);
  assert.ok(result.calls.some((call) => call.method === "GET" && call.path === "/api/deployments/shop"));
  assert.match(result.out.error.message, /redeploying/);
  assert.match(result.out.error.suggestion, /Do not send the settings again\. .*status alone cannot confirm/);
  assertNoValues(result);
});

test("an approval requirement is said plainly (VARITY_DESTRUCTIVE_APPROVAL_REQUIRED on)", async () => {
  const dir = project({ ".env": ENV_TEXT });
  const result = await run("varity_set_env", { deployment: "shop", path: dir, keys: ["API_KEY"] }, {
    "PATCH /api/deployments/shop/env": [403, { code: "approval_required", message: "needs X-Varity-Approval-Id", action: "POST /v1/deployment-approvals" }],
  });
  assert.equal(result.out.error.code, "approval_required");
  assert.match(result.out.error.message, /approval/);
  assert.doesNotMatch(JSON.stringify(result.out), /POST \/v1|X-Varity/);
});

test("example files give key names only, never values, and send nothing", async () => {
  for (const name of [".env.example", ".env.sample", ".env.template"]) {
    const dir = project({ [name]: `API_KEY=${SECRET}\n` });
    const result = await run("varity_set_env", { deployment: "shop", path: dir, keys: ["API_KEY"], env_file: name }, {});
    assert.equal(result.out.error.code, "ENV_FILE_HAS_NO_VALUES", name);
    assert.match(result.out.error.message, /API_KEY/);
    assert.equal(result.calls.filter((call) => call.method !== "GET").length, 0);
    assertNoValues(result);
  }
});

test("only .env files inside the project folder are a value source", async () => {
  const outside = project({ ".env": ENV_TEXT });
  const dir = project({ "config.json": `{"API_KEY":"${SECRET}"}`, ".env.local": ENV_TEXT });
  symlinkSync(join(outside, ".env"), join(dir, ".env"));
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", ".env"), ENV_TEXT);
  const cases = [
    [{ env_file: "config.json" }, "ENV_FILE_NOT_ALLOWED"],
    [{ env_file: ".env" }, "ENV_FILE_OUTSIDE_PROJECT"],
    [{ env_file: "../x/.env" }, "ENV_FILE_NOT_ALLOWED"],
    [{ env_file: "sub/.env" }, "ENV_FILE_NOT_ALLOWED"],
  ];
  for (const [args, code] of cases) {
    const result = await run("varity_set_env", { deployment: "shop", path: dir, keys: ["API_KEY"], ...args }, {});
    assert.equal(result.out.error.code, code, JSON.stringify(args));
    assert.equal(result.calls.filter((call) => call.method !== "GET").length, 0);
    assertNoValues(result);
  }
  const local = await run("varity_set_env", { deployment: "shop", path: dir, keys: ["API_KEY"], env_file: ".env.local" }, {
    "PATCH /api/deployments/shop/env": ACCEPTED,
  });
  assert.equal(local.out.success, true, ".env.<name> is a value source");
});

test("every requested key must exist; a missing file is a plain message", async () => {
  const dir = project({ ".env": ENV_TEXT });
  const missing = await run("varity_set_env", { deployment: "shop", path: dir, keys: ["API_KEY", "NOT_THERE"] }, {});
  assert.equal(missing.out.error.code, "ENV_KEYS_MISSING");
  assert.match(missing.out.error.message, /NOT_THERE/);
  assert.equal(missing.calls.filter((call) => call.method !== "GET").length, 0);
  assertNoValues(missing);
  const none = await run("varity_set_env", { deployment: "shop", path: project({}), keys: ["API_KEY"] }, {});
  assert.equal(none.out.error.code, "ENV_FILE_NOT_FOUND");
  assert.match(none.out.error.suggestion, /Never put the values in chat/);
});

test("the tool takes names, not values, in its arguments", async () => {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createVarityServer().connect(serverSide);
  const client = new Client({ name: "set-env", version: "1" });
  await client.connect(clientSide);
  const { tools } = await client.listTools();
  await client.close();
  const tool = tools.find((t) => t.name === "varity_set_env");
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ["agreed_monthly_max_usd", "agreed_restart", "confirm", "deployment", "env_file", "keys", "path"]);
  assert.match(tool.description, /the app restarts/);
});

test("PLUGIN-S4: the description asks consent for the names, the restart and the possible additional balance hold before calling", async () => {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createVarityServer().connect(serverSide);
  const client = new Client({ name: "set-env", version: "1" });
  await client.connect(clientSide);
  const { tools } = await client.listTools();
  await client.close();
  const tool = tools.find((t) => t.name === "varity_set_env");
  const consent = tool.description.split(/(?<=\.) /).filter((sentence) => /confirm/.test(sentence));
  assert.ok(consent.length > 0, tool.description);
  for (const sentence of consent) {
    assert.match(sentence, /names/, sentence);
    assert.match(sentence, /restart/, sentence);
    assert.match(sentence, /hold/, sentence);
  }
  assert.match(tool.description, /the question states the amount Varity holds for the app and when it is released/);
  assert.match(tool.inputSchema.properties.confirm.description, /balance hold/);
});

const TEMPLATE = {
  id: "n8n", name: "n8n", required_env: ["API_KEY"], requiredEnv: ["API_KEY"], private: false,
  pricing: { monthlyUsd: 14 }, certification: { state: "certified" },
};

test("template deploy reads required env from .env and scrubs values from accepted output and errors", async () => {
  const dir = project({ ".env": ENV_TEXT });
  const ok = await run("varity_deploy_template", { template: "n8n", name: "my-n8n", path: dir }, {
    "GET /api/deployments/my-n8n": [404, { code: "deployment_not_found" }],
    "GET /api/templates/n8n": [200, { template: TEMPLATE }],
    "POST /api/templates/n8n/deploy": [202, { id: "d2", app_name: SECRET, run_id: "run-2" }],
    "GET /api/deployments/runs/run-2": [200, { public_status: "deploying" }],
  });
  const post = ok.calls.find((call) => call.method === "POST");
  assert.deepEqual(post.body.env, { API_KEY: SECRET });
  assert.equal(ok.out.success, true);
  assertNoValues(ok);

  const refused = await run("varity_deploy_template", { template: "n8n", name: "my-n8n", path: dir }, {
    "GET /api/deployments/my-n8n": [404, { code: "deployment_not_found" }],
    "GET /api/templates/n8n": [200, { template: TEMPLATE }],
    "POST /api/templates/n8n/deploy": [400, { code: "invalid_env", message: `rejected ${SECRET}`, action: `fix ${SECRET}` }],
  });
  assert.equal(refused.out.success, false);
  assertNoValues(refused);

  const noPath = await run("varity_deploy_template", { template: "n8n" }, { "GET /api/templates/n8n": [200, { template: TEMPLATE }] });
  assert.equal(noPath.out.error.code, "SECURE_ENV_CONFIGURATION_REQUIRED");
  assert.match(noPath.out.error.suggestion, /\.env file in their project folder/);
});

test("a project folder outside the client's roots is refused; with no roots, only the working directory is trusted", async () => {
  const outside = tempDir("varity-outside-");
  writeFileSync(join(outside, ".env"), ENV_TEXT);
  for (const options of [{}, { roots: null }]) {
    const result = await run("varity_set_env", { deployment: "shop", path: outside, keys: ["API_KEY"] }, {}, options);
    assert.equal(result.out.error.code, "PROJECT_OUTSIDE_WORKSPACE", JSON.stringify(options));
    assert.equal(result.calls.filter((call) => call.method !== "GET").length, 0);
    assertNoValues(result);
  }
});

test("the user confirms key names and the app before anything is sent", async () => {
  const dir = project({ ".env": ENV_TEXT });
  const args = { deployment: "shop", path: dir, keys: ["API_KEY", "OTHER"] };
  const routes = { "PATCH /api/deployments/shop/env": ACCEPTED };

  const declined = await run("varity_set_env", args, routes, { elicit: { action: "decline" } });
  assert.equal(declined.out.error.code, "ENV_NOT_CONFIRMED");
  assert.equal(declined.calls.filter((call) => call.method !== "GET").length, 0, "decline: nothing sent");
  assert.deepEqual(declined.asked, [`Set API_KEY, OTHER on shop? ${RESTART}`]);
  assertNoValues(declined);

  const cancelled = await run("varity_set_env", { ...args, confirm: true }, routes, { elicit: { action: "cancel" } });
  assert.equal(cancelled.out.error.code, "QUESTION_NOT_ANSWERED", "a client cancels by itself when nobody is there: that is not a refusal");
  assert.match(cancelled.out.error.suggestion, /confirm: true does not replace the question .* normal session, or in the Varity dashboard at https:\/\/developer\.store\.varity\.so\/dashboard\.$/);
  assert.doesNotMatch(cancelled.raw, /call this tool again with the same arguments/);
  assert.equal(cancelled.calls.filter((call) => call.method !== "GET").length, 0);
  assertNoValues(cancelled);

  const accepted = await run("varity_set_env", args, routes, { elicit: { action: "accept", content: { confirm: true } } });
  assert.equal(accepted.out.success, true);
  assert.equal(accepted.calls.filter((call) => call.method === "PATCH").length, 1);

  const unconfirmed = await run("varity_set_env", { ...args, confirm: undefined }, routes);
  assert.equal(unconfirmed.out.data.confirmation_required, true);
  assert.equal(unconfirmed.out.data.sent, false);
  assert.ok(unconfirmed.out.message.startsWith(`Set API_KEY, OTHER on shop? ${RESTART} Nothing has been sent yet.`), unconfirmed.out.message);
  assert.equal(unconfirmed.calls.filter((call) => call.method !== "GET").length, 0, "no elicitation and no confirm: nothing sent");
  assertNoValues(unconfirmed);
});

test("J-19: a static site is told plainly it has no settings; nothing is asked or sent", async () => {
  const dir = project({ ".env": ENV_TEXT });
  const result = await run("varity_set_env", { deployment: "shop", path: dir, keys: ["API_KEY"] }, {
    "GET /api/deployments/shop": [200, { deployment: { id: "shop", runtime: "static", status: "live" } }],
  }, { elicit: { action: "accept", content: { confirm: true } } });
  assert.equal(result.out.error.code, "STATIC_SITE_HAS_NO_SETTINGS");
  assert.match(result.out.error.message, /^shop is a static site: it is served as files, so it has no settings to change\. Settings work on apps that run a server\./);
  assert.equal(result.asked.length, 0, "no confirm question");
  assert.equal(result.calls.filter((call) => call.method === "PATCH").length, 0);
  assertNoValues(result);
});

test("J-19, ux402 finding 12: the confirm question states the held amount from the app's served price and when it is released", async () => {
  const dir = project({ ".env": ENV_TEXT });
  const result = await run("varity_set_env", { deployment: "shop", path: dir, keys: ["API_KEY"] }, {
    "PATCH /api/deployments/shop/env": ACCEPTED,
  }, { elicit: { action: "accept", content: { confirm: true } } });
  assert.equal(result.out.success, true);
  assert.equal(result.asked.length, 1);
  assert.ok(result.asked[0].includes(RESTART), result.asked[0]);

  const changed = { "PATCH /api/deployments/shop/env": ACCEPTED, "GET /api/deployments/shop": [200, { deployment: { id: "shop", runtime: "dynamic", billing: { state: "active", fixed_monthly_cost_usd: 7, monthlyTotalUsdE8: "900000000" } } }] };
  const patches = async (agreed) => (await run("varity_set_env", { deployment: "shop", path: dir, keys: ["API_KEY"], ...agreed }, changed)).calls.filter((call) => call.method === "PATCH").length;
  assert.equal(await patches({}), 0, "a restart that changes the price needs the new price agreed");
  assert.equal(await patches({ agreed_monthly_max_usd: 9 }), 1);

  const hold = async (deployment) => (await run("varity_set_env", { deployment: "shop", path: dir, keys: ["API_KEY"], confirm: undefined }, {
    "GET /api/deployments/shop": [200, { deployment: { id: "shop", runtime: "dynamic", ...deployment } }],
  })).out.message;
  assert.match(await hold({ billing: { state: "active", fixed_monthly_cost_usd: 7, billing_basis: "free_allowance" } }), /It is free on this account, so nothing is held/);
  const attached = (size_gb) => hold({ billing: { state: "active", fixed_monthly_cost_usd: 7 }, resource_profile: { attached_resources: [{ service: "postgres", size_gb }] } });
  assert.match(await attached(10), /The app may be away for a short time\. .* The app's data in postgres is kept\./);
  assert.match(await attached(0), /may be away for a short time/, "no app is promised an uninterrupted settings change");
});

test("J-19: a gateway 409 refusal is mapped to plain words with no 'retry later'", async () => {
  const dir = project({ ".env": ENV_TEXT });
  const result = await run("varity_set_env", { deployment: "shop", path: dir, keys: ["API_KEY"] }, {
    "PATCH /api/deployments/shop/env": [409, { code: "env_update_failed", message: "Durable environment update was rejected.", action: "retry later", retryable: false }],
  });
  assert.equal(result.out.error.code, "env_update_failed");
  assert.match(result.out.error.message, /did not change the settings on shop/);
  assert.match(result.out.error.message, /Nothing was changed\./);
  assert.doesNotMatch(JSON.stringify(result.out), /Durable environment update|retry later/i);
});
