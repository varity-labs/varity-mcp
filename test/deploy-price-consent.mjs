/** ux402 findings 11 and 13-15: served-price consent, repo copy, docs search and HTML folders. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { APP_ID, PATCH_ENV, RESTART_PATH } from "./fixtures/priced-deploy.mjs";

process.env.VARITY_GATEWAY_URL = "https://gw.test";
process.env.VARITY_DEPLOY_KEY = "deploy-key";
process.env.HOME = mkdtempSync(join(tmpdir(), "varity-price-"));
delete process.env.VARITY_API_KEY;

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { ElicitRequestSchema, ListRootsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
const { createVarityServer } = await import("../dist/server.js");

const CREATE = "POST /api/deployments";
/** Prices no code could hold as a constant: the text must carry what the API served. */
const PRICES = {
  "GET /api/deployments/acme-app": [404, { code: "deployment_not_found", message: "none" }],
  "GET /api/pricing?profile=web-app": [200, { monthly_max_usd: 7.31, preset: { id: "starter", name: "Starter" } }],
  "GET /api/pricing?profile=web-app&preset=pro": [200, { monthly_max_usd: 56.42, preset: { id: "pro", name: "Pro" } }],
  "GET /api/pricing?profile=web-app&preset=pro&services=postgres": [200, { monthly_max_usd: 56.42, preset: { name: "Pro" }, attached_services: [{ service: "postgres", storage_gb: 3, monthly_amount_usd: 0.47 }] }],
  "GET /api/pricing?profile=static-site": [200, { monthly_max_usd: 1.17, quote_scope: "account" }],
  [CREATE]: [202, { id: "d1", app_name: "acme-app", status: "deploying", run_id: "19c9f0b2-5ffa-4391-a096-dd964787f929" }],
};
const TEMPLATE_CREATE = "POST /api/templates/demo/deploy";
const MACHINE_CREATE = "POST /api/machines";
const QUOTE = "POST /api/pricing/machine-quote";
const template = (extra) => [200, { template: { id: "demo", name: "Demo", private: false, requiredEnv: [], pricing: { monthlyUsd: 23.19 }, ...extra } }];
Object.assign(PRICES, {
  "GET /api/templates/demo": template({}),
  [TEMPLATE_CREATE]: PRICES[CREATE],
  [QUOTE]: [200, { quote_token: "aq1.token-abcdefgh", hourly_usd: 0.0137, authorization_usd: 0.0274, valid_until: "2999-01-01T00:00:00Z" }],
  [MACHINE_CREATE]: [202, { machine_id: "m-1", operation: {} }],
});
const TEMPLATE_TERMS = [/up to \$23\.19\/month/, /Billing starts when the app is live/, /holds one month's price from your balance \(\$23\.19\) and releases/];
const PAID_CREATES = [
  ["varity_deploy", { repo_url: "https://github.com/acme/app", app_name: "acme-app" }, CREATE, [/^Deploy acme-app\?/, /at most \$56\.42\/month/],
    { "GET /api/pricing?profile=web-app&preset=pro&services=postgres": [503, { code: "x" }] }],
  ["varity_deploy_template", { template: "demo", name: "acme-app" }, TEMPLATE_CREATE, [/^Deploy Demo as acme-app\?/, ...TEMPLATE_TERMS],
    { "GET /api/templates/demo": template({ pricing: { monthlyUsd: null } }) }],
  ["varity_deploy_agent", { agent: "demo" }, TEMPLATE_CREATE, [/^Deploy Demo as demo-[0-9a-f]{8}\?/, ...TEMPLATE_TERMS],
    { "GET /api/templates/demo": template({ pricing: undefined }) }],
  ["varity_machines_create", {
    name: "box", profile_id: "mp-0123456789abcdef01234567", os_image: "os-ubuntu-24-04-0123456789ab", ssh_public_key: "ssh-ed25519 AAAA",
  }, MACHINE_CREATE, [
    /^Create the CPU virtual machine box\? It costs \$0\.0137\/hour/, /holds \$0\.0274 .* minimum charge .* first 2 hours and is not returned/,
    /Billing starts when the machine is ready to log in to and runs until you delete it/, /shut down or restarted still costs the same/,
  ], { [QUOTE]: [200, { quote_token: "aq1.token-abcdefgh" }] }],
];
/** What the server makes up for each first call. */
const KEY = /idempotency_key: "[^"]+"|demo-[0-9a-f]{8}/g;
const REPO = { repo_url: "https://github.com/acme/app", app_name: "acme-app" };
/** A client without a dialog that agrees to the prices `confirmation_required` gave. */
const AGREED = { confirm: true, agreed_monthly_max_usd: 56.42, agreed_smallest_plan_usd: 7.31, agreed_static_site_usd: 1.17 };

const DASHBOARD = "https://developer.store.varity.so/dashboard";
const YES = { action: "accept", content: { confirm: true } };
/** `answer`: how the client's dialog replies (a function runs when it is asked); without it the client has no dialog. */
async function call(name, args, routes = {}, answer) {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createVarityServer().connect(serverSide);
  const client = new Client({ name: "price", version: "1" }, { capabilities: answer ? { elicitation: {} } : {} });
  const asked = [];
  if (answer) client.setRequestHandler(ElicitRequestSchema, async (request) => { asked.push(request.params.message); return typeof answer === "function" ? answer(request.params) : answer; });
  await client.connect(clientSide);
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const { pathname, search } = new URL(url);
    const route = `${init.method ?? "GET"} ${pathname}${search}`;
    calls.push(route);
    const [status, body] = routes[route] ?? PRICES[route] ?? [404, { code: route.includes("/demo-") ? "deployment_not_found" : "not_found" }];
    if (typeof body === "string") return new Response(body, { status });
    return { ok: status < 300, status, json: async () => body };
  };
  try {
    return { out: JSON.parse((await client.callTool({ name, arguments: args })).content[0].text), calls, asked };
  } finally {
    globalThis.fetch = original;
    await client.close();
  }
}

const creates = (calls) => calls.filter((route) => route === CREATE).length;

function assertStatesPrice(text) {
  assert.match(text, /^Deploy acme-app\?/);
  assert.match(text, /up to \$7\.31\/month \(USD\) on the smallest plan \(Starter\)\./);
  assert.match(text, /larger plan, it costs at most \$56\.42\/month \(Pro\), database storage included\./);
  assert.match(text, /static site .* costs \$1\.17\/month on this account/);
  assert.match(text, /Billing starts when the app is live/);
  assert.match(text, /holds one month's price from your balance \(\$7\.31 on Starter\) and releases what you do not use, usually within 30 minutes after the app stops/);
}

test("finding 11: a client with a dialog asks the user the served price; only a yes creates the app", async () => {
  const yes = await call("varity_deploy", REPO, {}, { action: "accept", content: { confirm: true } });
  assert.equal(yes.asked.length, 1);
  assertStatesPrice(yes.asked[0]);
  assert.equal(creates(yes.calls), 1, yes.calls.join(", "));

  const no = await call("varity_deploy", REPO, {}, { action: "decline" });
  assert.equal(no.out.error.code, "NOT_CONFIRMED");
  assert.equal(creates(no.calls), 0);
});

test("finding 11: a client with no dialog gets the price and confirmation_required; confirm: true with the agreed prices then deploys", async () => {
  const first = await call("varity_deploy", REPO);
  assert.equal(first.out.data.confirmation_required, true);
  assert.equal(first.out.data.sent, false);
  assertStatesPrice(first.out.message);
  assert.match(first.out.message, /Nothing has been sent yet\. .*, agreed_monthly_max_usd: 56\.42, agreed_smallest_plan_usd: 7\.31, agreed_static_site_usd: 1\.17 and confirm: true\.$/);
  assert.equal(creates(first.calls), 0);

  const second = await call("varity_deploy", { ...REPO, ...AGREED });
  assert.equal(second.out.data.accepted, true);
  assert.equal(creates(second.calls), 1);
});

test("a client with a dialog is asked the price whatever the call confirms, and confirm_replace never stands in for it", async () => {
  for (const args of [{ confirm: true }, { confirm_replace: true }, { confirm: true, confirm_replace: true }]) {
    const { out, calls, asked } = await call("varity_deploy", { ...REPO, ...args }, {}, { action: "decline" });
    assert.equal(asked.length, 1);
    assertStatesPrice(asked[0]);
    assert.equal(out.error.code, "NOT_CONFIRMED");
    assert.equal(creates(calls), 0);
  }
  const mistyped = await call("varity_deploy", { ...REPO, confirm_replace: true });
  assert.equal(mistyped.out.data.confirmation_required, true, "no app of that name: this is a new app and a new cost");
  assertStatesPrice(mistyped.out.message);
  assert.equal(creates(mistyped.calls), 0);
  const live = { "GET /api/deployments/acme-app": [200, { deployment: { id: "d1", status: "live", billing: { fixed_monthly_cost_usd: 14 } } }] };
  const unasked = await call("varity_deploy", { ...REPO, confirm: true }, live);
  assert.equal(unasked.out.data.live, null);
  assert.equal(unasked.out.data.serving_status.state, "unverified");
  assert.equal(unasked.out.data.confirmation_required, true, "agreeing to a price is not agreeing to replace a live app");
  assert.match(unasked.out.message, /balance \(\$14\.00\)/);
  assert.match(unasked.out.message, /Serving: Unverified/);
  assert.equal(creates(unasked.calls), 0);
});

test("the user has four minutes to answer, a form without the value is a no, and the wait does not use up a folder deploy", async () => {
  const waits = [];
  const original = { setTimeout: globalThis.setTimeout, now: Date.now };
  globalThis.setTimeout = (run, ms, ...rest) => { waits.push(ms); return original.setTimeout(run, ms, ...rest); };
  const dir = mkdtempSync(join(tmpdir(), "varity-slow-"));
  writeFileSync(join(dir, "index.html"), "<h1>hi</h1>\n");
  try {
    const empty = await call("varity_deploy", REPO, {}, (question) => {
      assert.equal(question.requestedSchema.required, undefined);
      return { action: "accept", content: {} };
    });
    assert.equal(empty.out.error.code, "NOT_CONFIRMED");
    assert.ok(waits.includes(240_000));

    const slow = await call("varity_deploy", { path: dir, app_name: "acme-app" }, {
      "POST /api/deployments/sources": [404, { code: "uploads_unavailable", message: "off" }],
      "POST /api/github/hosted-repositories": [201, { repository: { id: 42, owner: "varity-hosted", name: "u1-acme-app", full_name: "varity-hosted/u1-acme-app", default_branch: "main", private: true } }],
      "POST /api/github/changes": [201, { branch: "varity/x", commit_sha: "a".repeat(40), base_sha: "b".repeat(40) }],
    }, () => { Date.now = () => original.now() + 235_000; return YES; });
    assert.equal(slow.out.data?.accepted, true, JSON.stringify(slow.out));
    assert.equal(slow.asked.length, 2);
  } finally {
    globalThis.setTimeout = original.setTimeout;
    Date.now = original.now;
  }
});

test("with no served price nothing is asked, guessed or created, also with confirm: true", async () => {
  const unread = { "GET /api/pricing?profile=web-app": [503, { code: "x" }] };
  for (const [args, answer] of [[REPO, { action: "accept", content: { confirm: true } }], [{ ...REPO, confirm: true, confirm_replace: true }, undefined]]) {
    const { out, calls, asked } = await call("varity_deploy", args, unread, answer);
    assert.equal(out.error.code, "PRICE_UNAVAILABLE");
    assert.match(out.error.message, /Nothing was created or charged\.$/);
    assert.equal(asked.length + creates(calls), 0);
  }
});

test("an accepted new app states its price; repository approval does not authorize sending local files", async () => {
  const direct = await call("varity_deploy", { ...REPO, ...AGREED });
  assert.equal(direct.out.data.price.largest_plan_monthly_max_usd, 56.42);
  assert.match(direct.out.message, /Price: up to \$7\.31\/month .* on Starter, at most \$56\.42\/month on Pro/);

  const dir = mkdtempSync(join(tmpdir(), "varity-private-"));
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/secret\n');
  writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(dir, "index.html"), "<h1>hi</h1>\n");
  let creating = 0;
  const { out, asked } = await call("varity_deploy", { path: dir, app_name: "acme-app" }, {
    get [CREATE]() { return creating++ === 0 ? [422, { code: "source_repository_unreadable", message: "x" }] : PRICES[CREATE]; },
    "POST /api/deployments/sources": [201, {
      source_id: "src_0123456789abcdef0123456789abcdef", upload_url: "/api/deployments/sources/src_0123456789abcdef0123456789abcdef",
      upload_method: "PUT", upload_headers: {}, max_bytes: 52428800, expires_at: "2999-01-01T00:00:00Z",
    }],
    "PUT /api/deployments/sources/src_0123456789abcdef0123456789abcdef": [200, { state: "sealed", digest: `sha256:${"a".repeat(64)}`, size: 1, file_count: 1, format: "tar.gz" }],
  }, { action: "accept", content: { confirm: true } });
  assert.equal(out.data?.accepted, true, JSON.stringify(out));
  assert.equal(asked.length, 2, "repository and local files require separate answers");
  assert.match(asked[1], /send .*local files/i);
  assert.equal(out.data.price.app_monthly_max_usd, 7.31);
});

for (let [tool, args, create, terms, unpriced] of PAID_CREATES) {
  test(`${tool}: the served price is agreed before anything is created`, async () => {
    const sent = (calls) => calls.filter((route) => route === create).length;
    const ACCEPT = { action: "accept", content: { confirm: true } };

    const yes = await call(tool, args, {}, ACCEPT);
    assert.equal(yes.asked.length, 1);
    for (const term of terms) assert.match(yes.asked[0], term);
    assert.equal(sent(yes.calls), 1);

    const no = await call(tool, args, {}, { action: "decline" });
    assert.equal(no.out.error.code, "NOT_CONFIRMED");
    assert.equal(sent(no.calls), 0);

    const first = await call(tool, args);
    assert.equal(first.out.data.confirmation_required, true);
    for (const term of terms) assert.match(first.out.message, term);
    assert.match(first.out.message, new RegExp(`call ${tool} again with the same arguments, (agreed_\\w+_usd: [\\d.]+(, )?)+((idempotency_key|name): "[^"]+")? and confirm: true\\.$`));
    assert.doesNotMatch(JSON.stringify(first.out), /aq1\./, "the quote token is not shown");
    assert.equal(sent(first.calls), 0);

    const declined = await call(tool, { ...args, confirm: true }, {}, { action: "decline" });
    assert.equal(declined.asked.length, 1, "confirm: true does not replace a dialog the client has");
    assert.equal(sent(declined.calls), 0);
    for (const nobody of [{ action: "cancel" }, () => { throw new Error("no window"); }]) {
      const { out, calls } = await call(tool, { ...args, confirm: true }, {}, nobody);
      assert.equal(out.error.code, "QUESTION_NOT_ANSWERED", "nobody answered: neither a yes nor a refusal");
      for (const term of terms) assert.match(out.error.message.replace(/^.*?: "/, ""), term);
      assert.match(out.error.suggestion, /confirm: true does not replace the question .* do not repeat the call there/);
      assert.ok(out.error.suggestion.includes(DASHBOARD));
      assert.equal(sent(calls), 0);
    }

    const unseen = await call(tool, { ...args, confirm: true });
    assert.equal(unseen.out.message.replace(KEY, ""), first.out.message.replace(KEY, ""), "confirm: true alone, with no price from an earlier answer, is a first call");
    assert.equal(sent(unseen.calls), 0);

    const stated = Object.fromEntries([...first.out.message.matchAll(/(agreed_\w+_usd): ([\d.]+)/g)].map(([, name, amount]) => [name, Number(amount)]));
    for (const [, name, value] of first.out.message.matchAll(/(idempotency_key|name): "([^"]+)"/g)) args = { ...args, [name]: value };
    const agreed = await call(tool, { ...args, confirm: true, ...stated });
    assert.equal(sent(agreed.calls), 1);
    for (const [name, amount] of Object.entries(stated)) {
      for (const [other, shown] of [[amount / 2, ""], [9999, "$9,999.00"]]) {
        const differs = await call(tool, { ...args, confirm: true, ...stated, [name]: other });
        assert.equal(differs.out.data.confirmation_required, true, `${name}: only the exact price now is agreed`);
        assert.match(differs.out.message, /^The price is now \$[\d.]+, not the agreed \$[\d.,]+\. /);
        assert.ok(differs.out.message.includes(shown), differs.out.message);
        assert.equal(sent(differs.calls), 0);
      }
      const partly = await call(tool, { ...args, confirm: true, ...stated, [name]: undefined });
      assert.equal(sent(partly.calls), 0, `every agreed price is needed: ${name}`);
    }

    const noPrice = await call(tool, { ...args, confirm: true }, unpriced);
    assert.equal(noPrice.out.error.code, "PRICE_UNAVAILABLE");
    assert.equal(sent(noPrice.calls), 0, "confirm: true cannot agree to a price nobody stated");
  });
}

/** Calls a tool that the client ends (its own time limit sends the same message): while the question is open, or (`afterYes`) right after the yes. */
async function endedCall(name, args, route, afterYes) {
  const ended = new AbortController();
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  let asked = 0;
  let withdrawn = false;
  await createVarityServer({
    // Read once more for the paid request itself: the last wait before it is sent.
    credentialProvider: async () => { if (afterYes && asked) { ended.abort(); await wait(20); } return "deploy-key"; },
  }).connect(serverSide);
  const client = new Client({ name: "price", version: "1" }, { capabilities: { elicitation: {}, roots: {} } });
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(process.cwd()).href }] }));
  client.setRequestHandler(ElicitRequestSchema, async (_question, { signal }) => { asked++; if (!afterYes) { ended.abort(); await wait(60); } withdrawn = signal.aborted; return YES; });
  await client.connect(clientSide);
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const { pathname, search } = new URL(url);
    const sent = `${init.method ?? "GET"} ${pathname}${search}`;
    calls.push(sent);
    const [status, body] = { ...PRICES, "GET /api/deployments/shop": [200, { deployment: { id: APP_ID, runtime: "dynamic", status: "live", billing: { state: "active", fixed_monthly_cost_usd: 14 } } }],
      [PATCH_ENV]: PRICES[CREATE] }[sent] ?? [404, { code: "not_found" }];
    return { ok: status < 300, status, json: async () => body };
  };
  try {
    await assert.rejects(client.callTool({ name, arguments: args }, undefined, { signal: ended.signal }));
    await wait(200);
    assert.equal(asked, 1, name);
    // The SDK client ignores the withdrawal of request id 0; here the roots question takes that id.
    if (name === "varity_set_env") assert.equal(withdrawn, !afterYes, "the question of an ended call is withdrawn");
    return calls.filter((sent) => sent === route).length;
  } finally {
    globalThis.fetch = original;
    await client.close();
  }
}

for (const afterYes of [false, true]) {
  test(`a call the client ended ${afterYes ? "between the yes and the create" : "before a late yes"} sends nothing that is paid`, async () => {
    const dir = mkdtempSync(join(process.cwd(), ".consent-"));
    writeFileSync(join(dir, ".env"), "API_KEY=do-not-show\n");
    const sent = {};
    try {
      for (const [tool, args, create] of PAID_CREATES) sent[tool] = await endedCall(tool, args, create, afterYes);
      sent.varity_set_env = await endedCall("varity_set_env", { deployment: "shop", path: dir, keys: ["API_KEY"] }, PATCH_ENV, afterYes);
    } finally {
      rmSync(dir, { recursive: true });
    }
    assert.deepEqual(sent, { varity_deploy: 0, varity_deploy_template: 0, varity_deploy_agent: 0, varity_machines_create: 0, varity_set_env: 0 });
  });
}

/** One `varity_deploy` whose create or upload the test answers with `route`; counts the progress messages the client gets. */
async function openCall(args, options, route) {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createVarityServer().connect(serverSide);
  const client = new Client({ name: "price", version: "1" });
  await client.connect(clientSide);
  const seen = { progress: [], calls: [] };
  const deliver = clientSide.onmessage;
  clientSide.onmessage = (message, extra) => { if (message.method === "notifications/progress") seen.progress.push(message.params); return deliver(message, extra); };
  const original = { fetch: globalThis.fetch, setInterval: globalThis.setInterval };
  globalThis.setInterval = (run, ms, ...rest) => original.setInterval(run, ms / 1000, ...rest);
  globalThis.fetch = async (url, init = {}) => {
    const { pathname, search } = new URL(url);
    const sent = `${init.method ?? "GET"} ${pathname}${search}`;
    seen.calls.push(sent);
    const [status, body] = (await route(sent)) ?? PRICES[sent] ?? [404, { code: "not_found" }];
    return { ok: status < 300, status, json: async () => body };
  };
  try {
    seen.result = await client.callTool({ name: "varity_deploy", arguments: { app_name: "acme-app", ...AGREED,
      confirm_upload: true, confirm_private_copy: true, ...args } }, undefined, options);
  } catch (err) {
    seen.ended = err;
  }
  seen.close = async () => { Object.assign(globalThis, original); await client.close(); };
  return seen;
}

test("a slow folder deploy sends progress to a client that asked for it, none to another, and none after the call ended", async () => {
  const dir = mkdtempSync(join(tmpdir(), "varity-progress-"));
  writeFileSync(join(dir, "index.html"), "<h1>hi</h1>\n");
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const slot = "/api/deployments/sources/src_0123456789abcdef0123456789abcdef";
  let slow = () => wait(1200);
  const uploads = async (sent) => {
    if (sent === "POST /api/deployments/sources") return [201, { source_id: "src_0123456789abcdef0123456789abcdef", upload_url: slot, max_bytes: 52428800 }];
    if (sent === `PUT ${slot}`) { await slow(); return [200, { state: "sealed" }]; }
  };
  const saves = async (sent) => {
    if (sent === "POST /api/deployments/sources") return [404, { code: "uploads_unavailable" }];
    if (sent === "POST /api/github/hosted-repositories") return [201, { repository: { id: 42, owner: "varity-hosted", name: "u1-acme-app", full_name: "varity-hosted/u1-acme-app", default_branch: "main" } }];
    if (sent === "POST /api/github/changes") { await slow(); return [201, { commit_sha: "a".repeat(40) }]; }
  };
  try {
    for (const route of [uploads, saves]) {
      // The call takes longer than the client's limit; only the progress keeps it open.
      const kept = await openCall({ path: dir }, { timeout: 500, resetTimeoutOnProgress: true, onprogress: () => {} }, route);
      await kept.close();
      assert.equal(kept.ended, undefined);
      assert.equal(JSON.parse(kept.result.content[0].text).data.accepted, true);
      assert.ok(kept.progress.length > 3);
      assert.match(kept.progress[0].message, /your folder and starting the deploy\.$/);
      assert.ok(kept.progress.every(({ progress }, i, all) => i === 0 || progress > all[i - 1].progress), "progress always grows");
    }

    slow = () => wait(100);
    const silent = await openCall({ path: dir }, {}, uploads);
    await silent.close();
    assert.equal(JSON.parse(silent.result.content[0].text).data.accepted, true);
    assert.equal(silent.progress.length, 0, "no token, no progress");

    // The client ends the call at the second progress message; the upload goes on for a while after that.
    const stop = new AbortController();
    const stopped = new Promise((resolve) => stop.signal.addEventListener("abort", resolve));
    slow = () => stopped.then(() => wait(200));
    let heard = 0;
    const ended = await openCall({ path: dir }, { signal: stop.signal, onprogress: () => { if (++heard === 2) stop.abort(); } }, uploads);
    assert.ok(ended.ended);
    await wait(20);
    const before = ended.progress.length;
    await wait(300);
    await ended.close();
    assert.ok(before > 0);
    assert.equal(ended.progress.length, before, "nothing after the call ended");
    assert.equal(creates(ended.calls), 0);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("the confirming resend after a 504 is not sent once the client has ended the call", async () => {
  for (const [ends, sent] of [[false, 2], [true, 1]]) {
    const stop = new AbortController();
    let creating = 0;
    const call = await openCall({ repo_url: REPO.repo_url }, { signal: stop.signal }, async (route) => {
      if (route !== CREATE || creating++ > 0) return undefined;
      if (ends) stop.abort();
      await new Promise((resolve) => setTimeout(resolve, 20));
      return [504, { code: "deploy_acceptance_unconfirmed" }];
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    await call.close();
    assert.equal(creates(call.calls), sent);
  }
});

const RESTART = `POST ${RESTART_PATH}`;
test("varity_redeploy says what the new run holds, from the app's served price", async () => {
  const { out } = await call("varity_redeploy", { name: "acme-app" }, {
    [RESTART]: PRICES[CREATE],
    "GET /api/deployments/acme-app": [200, { deployment: { id: APP_ID, status: "live", resource_profile: { attached_resources: [] }, billing: { state: "active", fixed_monthly_cost_usd: 14 } } }],
  });
  assert.match(out.message, /holds one month's price from your balance \(\$14\.00\)/);
});

const writes = ({ calls }) => calls.filter((route) => route.startsWith("POST "));
test("varity_redeploy asks first when the app stops: with an attached database, or when that is not known", async () => {
  const routes = (app) => ({ [RESTART]: PRICES[CREATE], "GET /api/deployments/acme-app": app });
  const app = (...attached_resources) => [200, { deployment: { id: APP_ID, status: "live", runtime: "dynamic", resource_profile: { attached_resources }, billing: { state: "active", fixed_monthly_cost_usd: 14 } } }];
  const database = routes(app({ service: "postgres", size_gb: 10 }));
  const STOPS = /^Restart acme-app\? The app stops for a short time while it restarts\. It costs up to \$14\.00\/month, as now\. The app's data in postgres is kept\. Varity holds/;

  const restart = (args, dialog) => call("varity_redeploy", { name: "acme-app", ...args }, database, dialog);
  const first = await restart();
  assert.equal(first.out.data.confirmation_required, true);
  assert.match(first.out.message, STOPS);
  assert.deepEqual(writes(first), []);
  assert.deepEqual(writes(await restart({ confirm: true })), []);
  assert.deepEqual(writes(await restart({ confirm: true, agreed_restart: first.out.data.agreed_restart })), [RESTART]);
  const no = await restart({ confirm: true }, { action: "decline" });
  assert.match(no.asked[0], STOPS);
  assert.equal(no.out.error.code, "NOT_CONFIRMED");
  assert.deepEqual(writes(no), []);

  const unread = await call("varity_redeploy", { name: "acme-app" }, routes([200, { deployment: { id: APP_ID, status: "live", runtime: "dynamic", resource_profile: null, billing: { state: "active", fixed_monthly_cost_usd: 14 } } }]));
  assert.match(unread.out.message, /^Restart acme-app\? The app may be away for a short time\. .* If the app has a database, its data is kept\./);
  assert.deepEqual(writes(unread), []);
  assert.deepEqual(writes(await call("varity_redeploy", { name: "acme-app" }, routes(app({ service: "redis", size_gb: 0 })))), [RESTART], "nothing stops, nothing is asked");

  const site = await call("varity_deploy", REPO, routes([200, { deployment: { id: "d1", status: "live", runtime: "static", billing: { fixed_monthly_cost_usd: 1 } } }]));
  assert.doesNotMatch(site.out.message, /away|online|stops for a short time/, "a static site has no running copy to stop");
  const update = await call("varity_deploy", REPO, database);
  assert.match(update.out.message, /The app stops for a short time while it restarts\. .* The app's data in postgres is kept: Varity refuses a new version without it, and the running version stays\. .* confirm_replace: true/);
  assert.doesNotMatch(update.out.message, /Redis/);
  const redis = await call("varity_deploy", REPO, routes(app({ service: "postgres", size_gb: 10 }, { service: "redis", size_gb: 0 })));
  assert.match(redis.out.message, /running version stays\. The app uses Redis, which this tool cannot add: the new version runs without it\. To keep Redis, use the Varity CLI or dashboard\./);
  const unknown = await call("varity_deploy", REPO, routes([200, { deployment: { id: "d1", status: "live", runtime: "dynamic", resource_profile: null, billing: { fixed_monthly_cost_usd: 14 } } }]));
  assert.match(unknown.out.message, /could not read whether the app has a database: if it does, Varity refuses a new version without it/);
});

test("402: varity_redeploy asks when the restart changes the app's price, and confirm: true needs that price", async () => {
  const app = (monthlyTotalUsdE8) => ({
    [RESTART]: PRICES[CREATE],
    "GET /api/deployments/acme-app": [200, { deployment: { id: APP_ID, status: "live", runtime: "dynamic", resource_profile: { attached_resources: [] }, billing: { state: "active", fixed_monthly_cost_usd: 7, monthlyTotalUsdE8 } } }],
  });
  assert.deepEqual(writes(await call("varity_redeploy", { name: "acme-app" }, app("700000000"))), [RESTART], "the same price is not asked about");
  const retry = (consent) => call("varity_redeploy", { name: "acme-app", confirm: true, ...consent }, app("900000000"));
  const first = await retry();
  assert.match(first.out.message, /^Restart acme-app\? .*It costs up to \$7\.00\/month now and up to \$9\.00\/month after this\. .* from your balance \(\$9\.00, \$2\.00 more than now\).* agreed_monthly_max_usd: 9 and confirm: true\. Include agreed_restart: "[^"]+" on that call\.$/);
  assert.deepEqual(writes(first), []);
  assert.deepEqual(writes(await retry({ agreed_restart: first.out.data.agreed_restart, agreed_monthly_max_usd: 9 })), [RESTART]);
});

test("a template that needs settings asks once, for the setting names and the price together", async () => {
  const dir = mkdtempSync(join(process.cwd(), ".consent-"));
  writeFileSync(join(dir, ".env"), "API_KEY=do-not-show\n");
  try {
    const { out, calls, asked } = await call("varity_deploy_template", { template: "demo", path: dir }, {
      "GET /api/templates/demo": template({ requiredEnv: ["API_KEY"] }),
    }, { action: "accept", content: { confirm: true } });
    assert.equal(asked.length, 1);
    assert.match(asked[0], /^Deploy Demo as demo-[0-9a-f]{8} with API_KEY from your \.env file\? It costs up to \$23\.19/);
    assert.doesNotMatch(asked[0] + JSON.stringify(out), /do-not-show/);
    assert.equal(calls.filter((route) => route === TEMPLATE_CREATE).length, 1);

    const declined = await call("varity_deploy_template", { template: "demo", path: dir, confirm: true }, {
      "GET /api/templates/demo": template({ requiredEnv: ["API_KEY"] }),
    }, { action: "decline" });
    assert.equal(declined.asked.length, 1, "the values of a .env file are never sent past the client's own dialog");
    assert.equal(declined.calls.filter((route) => route === TEMPLATE_CREATE).length, 0);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("finding 13: varity_create_repo does not say a deploy needs a repository", async () => {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createVarityServer().connect(serverSide);
  const client = new Client({ name: "price", version: "1" });
  await client.connect(clientSide);
  const { description } = (await client.listTools()).tools.find((tool) => tool.name === "varity_create_repo");
  await client.close();
  assert.doesNotMatch(description, /call this before varity_deploy/);
  assert.match(description, /varity_deploy also takes a local project folder/);
});

const DOCS = `# Varity Docs

## Deploy Command

URL: https://docs.varity.so/cli/deploy/
Description: Deploy from GitHub.

Deploy a static website:

\`\`\`bash
# Deploy from the folder of a GitHub checkout, static website
varitykit app deploy
\`\`\`

### Static Websites

Deploy static websites with the CLI.

---

## Deploy From Your Editor

URL: https://docs.varity.so/guides/editor/

Your editor can deploy a project folder. To upload a local copy, open it in your editor.

---

## Custom Domains

URL: https://docs.varity.so/guides/domains/

Add a custom domain to your app.
`;

test("a docs read that stalls in its body or is far too large ends with a plain answer", async () => {
  const original = { fetch: globalThis.fetch, timeout: AbortSignal.timeout };
  AbortSignal.timeout = () => { const stop = new AbortController(); setTimeout(() => stop.abort(new Error("timed out")), 20); return stop.signal; };
  const stalled = (signal) => new ReadableStream({ start: (body) => signal.addEventListener("abort", () => body.error(signal.reason)) });
  const huge = () => new ReadableStream({ pull: (body) => body.enqueue(new Uint8Array(1_000_000)) });
  try {
    for (const [body, reason] of [[stalled, /timed out/], [huge, /larger than expected/]]) {
      const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
      await createVarityServer().connect(serverSide);
      const client = new Client({ name: "price", version: "1" });
      await client.connect(clientSide);
      globalThis.fetch = async (_url, init) => new Response(body(init.signal));
      const { data, message } = JSON.parse((await client.callTool({ name: "varity_search_docs", arguments: { query: "domains" } })).content[0].text);
      assert.deepEqual(data.results, []);
      assert.match(message, reason);
      await client.close();
    }
  } finally {
    globalThis.fetch = original.fetch;
    AbortSignal.timeout = original.timeout;
  }
});

test("finding 14: docs results carry their page's address, and say which asked words they do not mention", async () => {
  const { out } = await call("varity_search_docs", { query: "deploy a static website from a folder" }, {
    "GET /llms-full.txt": [200, DOCS],
  });
  const { results } = out.data;
  assert.ok(results.length > 0);
  for (const result of results) {
    assert.match(result.url, /^https:\/\/docs\.varity\.so\/(cli\/deploy|guides\/(editor|domains))\/$/);
    assert.doesNotMatch(result.title, /^Deploy from the folder/, "a shell comment is not a heading");
    assert.equal(result.does_not_mention?.includes("folder") ?? false, !/folder/i.test(`${result.title} ${result.content}`));
  }
  const editor = results.find((result) => result.url.endsWith("/guides/editor/"));
  assert.deepEqual(editor.does_not_mention, ["static", "website"]);
});

test("a docs question that names a source word is not limited to pages with that word", async () => {
  const best = async (query) =>
    (await call("varity_search_docs", { query, maxResults: 1 }, { "GET /llms-full.txt": [200, DOCS] })).out.data.results[0]?.url;
  assert.match(await best("add a custom domain to my repository app"), /\/guides\/domains\/$/);
  assert.match(await best("how do I upload a local directory from my editor"), /\/guides\/editor\/$/);
});

test("finding 15: a plain HTML folder is told it needs no server or build, not to install dependencies", async () => {
  const dir = mkdtempSync(join(tmpdir(), "varity-html-"));
  writeFileSync(join(dir, "index.html"), "<h1>hi</h1>");
  const server = (await call("varity_dev_server", { action: "start", path: dir })).out;
  assert.equal(server.success, true);
  assert.equal(server.data.running, false);
  assert.match(server.data.url, /^file:\/\/.*\/index\.html$/);
  assert.match(server.message, /varity_open_browser.*varity_deploy/);
  assert.doesNotMatch(server.message, /varity_install_deps/);
  const build = (await call("varity_build", { path: dir })).out;
  assert.equal(build.data.build_needed, false);

  const empty = (await call("varity_dev_server", { action: "start", path: mkdtempSync(join(tmpdir(), "varity-none-")) })).out;
  assert.equal(empty.error.code, "NO_DEV_SERVER");
});
