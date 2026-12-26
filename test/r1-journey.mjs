import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createVarityServer, VERSION } from "../dist/server.js";
import { tempDir } from "./helpers/tmp.mjs";
import { DEPLOY_PRICE, PRICE_READ } from "./fixtures/priced-deploy.mjs";
import { runJourney } from "../scripts/r1-journey.mjs";

const app = "r1-abc123def456";
const path = `/isolated/${app}`;
const marker = "unique-test-marker-123456";
const url = `https://varity.app/${app}/`;
const id = "11111111-aaaa-4444-aaaa-aaaaaaaaaaaa";
const run = "22222222-bbbb-4444-bbbb-bbbbbbbbbbbb";
const removal = "33333333-cccc-4444-cccc-cccccccccccc";
const name = `0123456789abcdef-${app}`;
const repo = { name, full_name: `sandbox/${name}`, private: true, created_by: "deploy_key", id: 77 };
const source = { type: "repository", repository_url: `https://github.com/${repo.full_name}` };
const price = {
  smallest_plan: "small", largest_plan: "large", app_monthly_max_usd: 2,
  largest_plan_monthly_max_usd: 17, static_site_monthly_usd: 0,
  database_storage: { gb: 1, monthly_usd: 1 },
};
const artifact = { version: "0.0.1", sha256: "a".repeat(64) };
const owner = "synthetic-a";
const other = "synthetic-b";

// Local toolset over real SDK transports. Only the gateway and operator evidence
// are synthetic; this does not attest a published artifact or a live deployment.
async function sdkJourney(t, refuseCommit) {
  const dir = join(tempDir("r1-sdk-"), app);
  mkdirSync(dir);
  writeFileSync(join(dir, "index.html"), marker);
  const events = [], unexpected = [], terms = [];
  const commit = "b".repeat(40);
  const outcome = { classification: "succeeded" };
  let repository, change, request, deployment, queued = false;
  const respond = (status, body) => Response.json(body, { status });
  t.mock.method(globalThis, "fetch", async (target, init) => {
    const route = `${init.method} ${new URL(target).pathname}`;
    if (target === url) {
      const live = deployment.status === "live";
      if (init.redirect === "manual") events.push(live ? "marker" : "retired");
      return live ? new Response(change.files[0].content) : new Response("gone", { status: 404 });
    }
    const body = init.body && JSON.parse(init.body);
    if (route === "POST /api/github/changes" && init.headers.Authorization === "Bearer synthetic-other") {
      if (body.repo.name === repository.name && body.repo.owner === repository.owner) events.push("cross");
      else if (body.repo.name !== "forbidden-control") unexpected.push("wrong cross-owner target");
      return respond(403, { code: "repo_authority_required", message: "Not allowed" });
    }
    if (init.headers.Authorization !== "Bearer synthetic") unexpected.push("wrong actor");
    switch (route) {
      case `GET /api/deployments/${app}`:
        return respond(404, { code: "deployment_not_found", message: "No app" });
      case PRICE_READ: return respond(...DEPLOY_PRICE);
      case "POST /api/deployments/sources":
        events.push("upload unavailable");
        return respond(404, { code: "uploads_unavailable", message: "Upload unavailable" });
      case "POST /api/github/hosted-repositories":
        events.push("repository");
        if (body.name !== app) unexpected.push("wrong repository");
        repository = { ...repo, owner: "sandbox", default_branch: "main" };
        return respond(201, { repository });
      case "POST /api/github/changes":
        events.push("commit");
        if (body.repo.name !== name || body.repo.owner !== "sandbox") unexpected.push("wrong commit target");
        if (refuseCommit) return respond(403, { code: "repo_authority_required", message: "Not allowed" });
        change = body;
        return respond(201, { branch: body.branch, commit_sha: commit, base_sha: "c".repeat(40) });
      case "POST /api/deployments":
        events.push("deploy");
        request = body;
        deployment = { id, app_name: body.app_name, status: "live", run_id: run, url, outcome,
          source: { type: "repository", repository_url: `${body.repo_url}.git` }, billing: { state: "active" } };
        return respond(202, { id, app_name: app, status: "deploying", run_id: run });
      case `GET /api/deployments/${id}`:
        events.push(deployment.billing.state);
        return respond(200, { deployment });
      case `GET /api/deployments/runs/${run}`:
        return respond(200, { public_status: "live", url, outcome });
      case "GET /api/github/hosted-repositories":
        return respond(200, { repositories: [repository], truncated: false });
      case "POST /v1/deployment-approvals":
        events.push("approve");
        if (body.action.fingerprint !== `${repo.full_name}:${repo.id}`) unexpected.push("wrong approval");
        return respond(201, { approval_id: "approval" });
      case `POST /api/github/hosted-repositories/${name}/deletion`:
        events.push("queue");
        queued = body.repository_id === repo.id && init.headers["X-Varity-Approval-Id"] === "approval";
        return respond(202, { status: "pending" });
      case `DELETE /api/deployments/${id}`:
        events.push("delete");
        if (queued) repository = undefined;
        deployment = { id, app_name: app, status: "deleted", run_id: removal, outcome, billing: { state: "stopped" } };
        return respond(202, { status: "deleting", run_id: removal });
      case `GET /api/deployments/runs/${removal}`:
        return respond(200, { public_status: "deleted", outcome });
      default:
        unexpected.push(route);
        return respond(400, { code: "unexpected" });
    }
  });
  const server = createVarityServer({ credentialProvider: async () => "synthetic" });
  const client = new Client({ name: "r1-sdk", version: "1" }, { capabilities: {} });
  const [local, peer] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(local);
  await client.connect(peer);
  const expected = { ...artifact, version: VERSION };
  const result = await runJourney({
    client, expected, folder: { app, marker, path: dir },
    attest: () => ({ ...expected, owner, other, synthetic: true, isolated: true, stdio: true, noDialog: true }),
    clock: { now: () => 0, sleep: () => { throw Error("unexpected polling"); } },
    consent({ permission, price }) { terms.push(price); events.push(permission); return true; },
    inventory() {
      if (repository && !deployment) events.push("orphan");
      return { owner, authoritative: true, fresh: true, complete: true, consistent: true,
        exclusive: true, truncated: false, deployments: deployment ? [deployment] : [],
        repositories: repository ? [repository] : [] };
    },
    async probe(target, init) {
      const response = await fetch(target, init);
      return { url: target, fresh: init.cache === "no-store", redirected: response.redirected,
        status: response.status, body: await response.text() };
    },
    async crossCheck(copy, signal) {
      if (copy.id !== repo.id) unexpected.push("wrong cross-owner id");
      const check = async name => {
        const reply = await fetch("https://gateway.invalid/api/github/changes", {
          method: "POST", signal, headers: { Authorization: "Bearer synthetic-other",
            "Content-Type": "application/json", "Idempotency-Key": `cross-${name}` },
          body: JSON.stringify({ ...change, repo: { owner: "sandbox", name } }),
        });
        return { status: reply.status, body: await reply.json() };
      };
      return { ...copy, owner: other, reference: await check("forbidden-control"), response: await check(copy.name) };
    },
  });
  assert.deepEqual(unexpected, []);
  assert.equal(terms.length, 2);
  assert.deepEqual(terms[0], terms[1]);
  assert.equal(terms[0].static_site_monthly_usd, DEPLOY_PRICE[1].monthly_max_usd);
  if (!refuseCommit) {
    assert.deepEqual(change.files, [{ path: "index.html", content: marker, encoding: "utf-8" }]);
    assert.deepEqual(request, { app_name: app, repo_url: source.repository_url, commit, source: "mcp" });
    assert.deepEqual(result, { ok: true, recoveryRequired: false });
    assert.equal(deployment.billing.state, "stopped");
    assert.equal(repository, undefined);
  }
  return { events, result };
}

const permissions = ["confirm_upload", "upload unavailable", "confirm_private_copy"];
test("SDK local server binds a bare create to .git inventory and verifies stopped billing and retirement", async t => {
  const { events } = await sdkJourney(t, false);
  assert.deepEqual(events, [...permissions, "repository", "commit", "deploy", "active", "marker", "cross",
    "active", "approve", "queue", "delete", "stopped", "retired"]);
});

test("SDK local server reports a refused commit and leaves the orphan for recovery", async t => {
  const { events, result } = await sdkJourney(t, true);
  assert.deepEqual(result, { ok: false, stage: "create", recoveryRequired: true });
  assert.deepEqual(events, [...permissions, "repository", "commit", "orphan"]);
});

function fixture() {
  const calls = [], events = [];
  let state = "empty", now = 0;
  const options = {
    expected: artifact, folder: { path, app, marker },
    clock: { now: () => now, sleep: ms => { now += ms; } },
    attest: () => ({ ...artifact, owner, other, synthetic: true, isolated: true, stdio: true, noDialog: true }),
    inventory() {
      events.push(`inventory:${state}`);
      return {
        owner, authoritative: true, fresh: true, complete: true, consistent: true, exclusive: true, truncated: false,
        deployments: state === "empty" ? [] : [{
          id, app_name: app, source, run_id: state === "deleted" ? removal : run, status: state,
        }],
        repositories: state === "live" ? [{ ...repo }] : [],
      };
    },
    consent({ permission }) { events.push(permission); return true; },
    probe(target) {
      events.push(`probe:${state}`);
      return { url: target, redirected: false, fresh: true, status: state === "live" ? 200 : 404,
        body: state === "live" ? marker : "missing" };
    },
    crossCheck(copy) {
      events.push("cross");
      const refusal = { status: 403, body: { code: "repo_authority_required", message: "Denied" } };
      return { owner: other, ...copy, reference: refusal, response: structuredClone(refusal) };
    },
    client: {
      getServerVersion: () => ({ name: "varity", version: artifact.version }),
      callTool({ name, arguments: args }, schema, opts) {
        assert.equal(schema, undefined);
        assert.ok(opts.timeout > 0 && opts.signal instanceof AbortSignal);
        calls.push({ name, args });
        events.push(name);
        let data;
        if (name === "varity_deploy" && !args.confirm_private_copy) {
          data = { app_name: app, live: false, confirmation_required: true, sent: false, price,
            file_permission: args.confirm_upload ? "confirm_private_copy" : "confirm_upload" };
        } else if (name === "varity_deploy") {
          state = "live";
          data = { accepted: true, id, app_name: app, run_id: run, public_status: "deploying",
            price, source: "varity_private_repository", saved_files: 1, secret_files_not_saved: [], left_out_count: 0 };
        } else if (name === "varity_delete_deployment") {
          state = "deleted";
          data = { deployment: id, run_id: removal, public_status: "deleting", source_copy: "deletion_queued", deleted: false };
        } else {
          assert.equal(name, "varity_deploy_status");
          const live = state === "live";
          data = { deployment: { id, appName: app, name: app, run_id: live ? run : removal, status: state,
            run_status: state, url: live ? url : undefined, billing: { state: live ? "active" : "stopped" },
            outcome: { classification: "succeeded" } } };
        }
        return { content: [{ type: "text", text: JSON.stringify({ success: true, data, message: "Terms" }) }] };
      },
    },
  };
  return { options, calls, events };
}

test("separate file permissions, one private create, bound status and deletion, independent retirement", async () => {
  const { options, calls, events } = fixture();
  assert.deepEqual(await runJourney(options), { ok: true, recoveryRequired: false });
  const initial = { app_name: app, path, source: "upload" };
  const upload = { ...initial, confirm: true, confirm_upload: true, agreed_monthly_max_usd: 17,
    agreed_smallest_plan_usd: 2, agreed_static_site_usd: 0 };
  assert.deepEqual(calls.map(c => c.args), [initial, upload, { ...upload, confirm_private_copy: true },
    { deployment_id: id }, { deployment_id: id }, { deployment_id: id }]);
  assert.deepEqual(events, [
    "inventory:empty", "varity_deploy", "confirm_upload", "inventory:empty", "varity_deploy",
    "confirm_private_copy", "inventory:empty", "varity_deploy", "inventory:live", "varity_deploy_status",
    "probe:live", "cross", "inventory:live", "varity_delete_deployment", "varity_deploy_status",
    "inventory:deleted", "probe:deleted",
  ]);
});

function editTool(options, at, edit) {
  const call = options.client.callTool;
  let number = 0;
  options.client.callTool = (...params) => {
    const result = call(...params);
    if (++number !== at) return result;
    const body = JSON.parse(result.content[0].text);
    const replacement = edit(body.data, body, params[2]);
    result.content[0].text = JSON.stringify(body);
    return replacement ?? result;
  };
}

function editView(options, at, edit) {
  const read = options.inventory;
  let number = 0;
  options.inventory = signal => {
    const view = read(signal);
    if (++number === at) edit(view);
    return view;
  };
}

async function refuses(modify, expectedCalls, recovery = false, stage) {
  const { options, calls, events } = fixture();
  modify(options);
  const result = await runJourney(options);
  assert.deepEqual(result, { ok: false, recoveryRequired: recovery, stage: stage ?? result.stage });
  assert.ok(["preflight", "upload", "retention", "create", "binding", "live", "marker", "isolation", "cleanup"].includes(result.stage));
  assert.equal(calls.length, expectedCalls);
  assert.ok(calls.filter(c => c.args.confirm_private_copy).length <= 1);
  assert.ok(calls.filter(c => c.name === "varity_delete_deployment").length <= 1);
  for (const { name, args } of calls) {
    assert.ok(!("confirm_replace" in args));
    if (name !== "varity_deploy") assert.deepEqual(args, { deployment_id: id });
  }
  return events;
}

test("no call on missing operators, wrong client/artifact, unsafe namespace or unverifiable baseline", async () => {
  for (const key of ["attest", "inventory", "probe", "crossCheck", "consent", "expected", "folder"]) {
    await refuses(o => { delete o[key]; }, 0);
  }
  for (const patch of [{ synthetic: false }, { isolated: undefined }, { stdio: false }, { noDialog: false },
    { owner: other }, { other: "" }, { version: "0.0.2" }, { sha256: "b".repeat(64) }]) {
    await refuses(o => { const evidence = o.attest(); o.attest = () => ({ ...evidence, ...patch }); }, 0);
  }
  await refuses(o => { o.client.getServerVersion = () => ({ name: "varity", version: "0.0.2" }); }, 0);
  await refuses(o => { o.folder.path = "/"; }, 0);
  await refuses(o => { o.folder.app = "../elsewhere"; }, 0);
  for (const patch of [{ deployments: [{ app_name: app }] }, { repositories: [repo] }, { truncated: true },
    { fresh: false }, { fresh: undefined }, { consistent: false }, { authoritative: false },
    { complete: false }, { exclusive: false }, { owner: other }]) {
    for (const at of [1, 2, 3]) await refuses(o => editView(o, at, v => Object.assign(v, patch)), at - 1, at > 1);
  }
});

test("unexpected deploy during either question reconciles app and copy without deleting by guess", async () => {
  for (const at of [1, 2]) {
    let reconciled = false;
    const events = await refuses(o => {
      editTool(o, at, (_data, body) => {
        body.data = { accepted: true, id, app_name: app, run_id: run, public_status: "live",
          source: "varity_private_repository", price, saved_files: 1, secret_files_not_saved: [], left_out_count: 0 };
      });
      editView(o, at + 1, view => {
        reconciled = true;
        view.deployments = [{ id, app_name: app, run_id: run, status: "live", source }];
        view.repositories = [repo];
      });
    }, at, true);
    assert.ok(reconciled);
    assert.equal(events.filter(e => e.startsWith("confirm_")).length, at - 1);
  }
});

test("lost response or ambiguous question requires recovery even if the next inventory looks empty", async () => {
  for (const at of [1, 2]) {
    for (const edit of [() => { throw Error("lost reply"); }, d => { d.run_id = run; }, d => { d.id = id; }]) {
      const events = await refuses(o => editTool(o, at, edit), at, true);
      assert.equal(events.at(-1), "inventory:empty");
    }
  }
});

test("contradictory structured acceptance cannot hide behind an unsent text question", async () => {
  for (const at of [1, 2]) {
    await refuses(o => editTool(o, at, (_data, body) => ({
      content: [{ type: "text", text: JSON.stringify(body) }],
      structuredContent: { success: true, data: { accepted: true, id, run_id: run } },
    })), at, true);
  }
});

test("consent refusal or exception clears recovery only after a fresh empty read", async () => {
  for (const at of [1, 2]) {
    for (const stop of [() => false, () => { throw Error("consent failed"); }]) {
      for (const orphan of [false, true]) {
        const events = await refuses(o => {
          let asked = 0;
          o.consent = () => ++asked === at ? stop() : true;
          if (orphan) editView(o, at + 1, v => { v.repositories = [repo]; });
        }, at, orphan);
        assert.equal(events.at(-1), "inventory:empty");
      }
    }
  }
});

for (const at of [4, 5]) {
  test(`failed pinned run on inventory ${at} fails the journey but permits verified cleanup`, async () => {
    for (const patch of [{ status: "failed" }, { outcome: { classification: "cancelled" } }]) {
      const events = await refuses(o => editView(o, at, v => Object.assign(v.deployments[0], patch)),
        at === 4 ? 5 : 6, false, at === 4 ? "binding" : "live");
      assert.equal(events.at(-1), "probe:deleted");
    }
  });
}

test("orphan after upload requires recovery even on denied retention or price drift", async () => {
  for (const stop of ["allow", "deny", "drift"]) {
    await refuses(o => {
      editView(o, 3, v => { v.repositories = [repo]; });
      if (stop === "deny") o.consent = q => q.permission === "confirm_upload";
      if (stop === "drift") editTool(o, 2, d => { d.price.static_site_monthly_usd++; });
    }, 2, true, "retention");
  }
});

test("cancelled delete acceptance or inventory requires recovery", async () => {
  const cancelled = { classification: "cancelled" };
  await refuses(o => editTool(o, 5, d => { d.outcome = cancelled; }), 5, true, "cleanup");
  await refuses(o => editView(o, 6, v => { v.deployments[0].outcome = cancelled; }), 6, true, "cleanup");
  await refuses(o => editView(o, 6, v => { v.deployments[0].billing = { state: "active" }; }), 6, true, "cleanup");
  await refuses(o => editTool(o, 3, d => { d.outcome = cancelled; }), 5, false, "binding");
  await refuses(o => editTool(o, 6, d => { d.deployment.outcome = cancelled; }), 6, true, "cleanup");
});

test("a pinned run cannot move from live back to deploying", async () => {
  await refuses(o => editView(o, 5, v => { v.deployments[0].status = "deploying"; }), 6, false, "live");
  await refuses(o => editTool(o, 4, d => {
    Object.assign(d.deployment, { status: "deploying", run_status: "deploying", outcome: null });
  }), 6, false, "live");
});

test("reject malformed/error envelopes, replacement, denial and any reprice without committing", async () => {
  for (const result of [{ content: [] }, { content: [{ type: "text", text: "not JSON" }] },
    { isError: true, content: [{ type: "text", text: "{}" }] }]) {
    await refuses(o => editTool(o, 1, () => result), 1, true);
  }
  for (const patch of [{ live: true }, { serving_status: {} }, { app_name: "someone-else" }, { sent: true },
    { file_permission: "confirm_private_copy" }, { price: { ...price, static_site_monthly_usd: null } }]) {
    await refuses(o => editTool(o, 1, data => { Object.assign(data, patch); }), 1, true);
  }
  for (const permission of ["confirm_upload", "confirm_private_copy"]) {
    await refuses(o => { o.consent = q => q.permission !== permission; }, permission === "confirm_upload" ? 1 : 2);
  }
  for (const patch of [{ static_site_monthly_usd: 1 }, { largest_plan_monthly_max_usd: 18 },
    { app_monthly_max_usd: 4 }, { database_storage: { gb: 2, monthly_usd: 1 } }]) {
    await refuses(o => editTool(o, 2, d => { Object.assign(d.price, patch); }), 2);
  }
  await refuses(o => editTool(o, 2, d => { d.live = true; }), 2, true);
  await refuses(o => editTool(o, 2, () => { throw Error("private diagnostic"); }), 2, true);
});

test("lost acceptance or orphaned private save reconciles even without a deployment id; never name-delete", async () => {
  for (const patch of [{ id: null }, { id: app }, { run_id: "" }, { app_name: "other" },
    { accepted: false }, { source: "upload" }, { update: "in_place" }]) {
    const events = await refuses(o => editTool(o, 3, d => { Object.assign(d, patch); }), 3, true);
    assert.equal(events.at(-1), "inventory:live");
  }
  const events = await refuses(o => {
    editTool(o, 3, () => ({ isError: true, content: [{ type: "text", text: "commit failed" }] }));
    editView(o, 4, v => { v.deployments = []; });
  }, 3, true, "create");
  assert.equal(events.at(-1), "inventory:live");
});

test("only bare and literal .git repository URLs bind, including on the cleanup recheck", async () => {
  const bare = source.repository_url;
  for (const repository_url of [
    ...[".git.evil", ".git.git", ".GIT", "?q", ".git?q", "#fragment", "/", ".git/", "%2Egit"].map(s => bare + s),
    bare.replace("github.com", "user@github.com"), bare.replace("github.com", "github.com.evil"),
    bare.replace("sandbox", "other"), bare.replace("https:", "http:"),
  ]) {
    for (const at of [4, 5]) {
      await refuses(o => editView(o, at, v => { v.deployments[0].source = { ...source, repository_url }; }), at - 1, true);
    }
  }
});

test("before deletion even on failure: reject ambiguous, stale, divergent or rebound owner data", async () => {
  for (const edit of [
    v => { v.repositories = []; }, v => v.repositories.push(repo), v => { v.repositories[0].private = false; },
    v => { v.repositories[0].created_by = "portal"; }, v => { v.deployments[0].id = removal; },
    v => { v.deployments[0].run_id = removal; }, v => { v.deployments[0].source = { ...source, repository_url: `${source.repository_url}.evil` }; },
    v => { v.owner = other; }, v => { v.complete = false; }, v => { v.fresh = false; },
    v => { v.consistent = false; }, v => { v.exclusive = false; },
  ]) {
    await refuses(o => editView(o, 4, edit), 3, true);
    await refuses(o => {
      editView(o, 5, edit);
      o.probe = () => { throw Error("private"); };
    }, 4, true);
  }
  await refuses(o => editView(o, 5, v => { v.repositories[0].id++; }), 4, true);
});

test("bind status to app and run; failed or contradictory status cannot pass on reachable HTTP", async () => {
  for (const patch of [{ id: removal }, { appName: "other" }, { run_id: removal }]) {
    await refuses(o => editTool(o, 4, d => { Object.assign(d.deployment, patch); }), 4, true);
  }
  for (const patch of [{ status: "failed" }, { run_status: "failed" }, { outcome: { classification: "cancelled" } },
    { url: `${url}other/` }, { url: "https://varity.app.example/" }, { url: url.replace("https", "http") }]) {
    await refuses(o => editTool(o, 4, d => { Object.assign(d.deployment, patch); }), 6, false, "live");
  }
  await refuses(o => editTool(o, 3, d => { d.price.static_site_monthly_usd = 1; }), 5, false, "binding");
});

test("exact fresh marker and other-owner reference denial, never a shell, redirect or generic forbidden", async () => {
  for (const patch of [{ fresh: false }, { redirected: true }, { url: "https://example.org/" },
    { body: `<html>${marker}</html>` }, { status: 302 }]) {
    await refuses(o => {
      const read = o.probe;
      o.probe = (target, init) => {
        assert.equal(target, url);
        assert.equal(init.redirect, "manual");
        assert.equal(init.cache, "no-store");
        const response = read(target);
        return response.status === 200 ? { ...response, ...patch } : response;
      };
    }, 6, false, "marker");
  }
  for (const patch of [{ owner }, { id: 1 }, { name: "wrong" }, { response: { status: 401 } },
    { response: { status: 403, body: { code: "repo_authority_required", message: "leak" } } }]) {
    await refuses(o => {
      const check = o.crossCheck;
      o.crossCheck = copy => ({ ...check(copy), ...patch });
    }, 6, false, "isolation");
  }
});

test("stale absence, ID reuse, incomplete deletion and mismatched delete run require recovery", async () => {
  for (const patch of [{ fresh: false }, { truncated: true }, { complete: false }, { consistent: false },
    { repositories: [{ ...repo, id: 88 }] }, { repositories: [{ ...repo, name: "renamed" }] }]) {
    await refuses(o => editView(o, 6, v => Object.assign(v, patch)), 6, true, "cleanup");
  }
  await refuses(o => editTool(o, 6, d => { d.deployment.run_id = run; }), 6, true);
  for (const patch of [{ deployment: app }, { run_id: run }, { source_copy: "not_queued" }]) {
    await refuses(o => editTool(o, 5, d => { Object.assign(d, patch); }), 5, true);
  }
});

test("a lost delete response still triggers a fresh orphan check without a second write", async () => {
  const events = await refuses(o => editTool(o, 5, () => { throw Error("sensitive diagnostic"); }), 5, true);
  assert.equal(events.at(-1), "inventory:deleted");
});

test("clock advances while waiting for live, copy removal and cache retirement", async () => {
  const { options, calls } = fixture();
  editView(options, 4, v => { v.deployments[0].status = "deploying"; });
  editTool(options, 4, d => {
    Object.assign(d.deployment, { status: "deploying", run_status: "deploying", outcome: null });
  });
  editView(options, 6, v => { v.repositories = [repo]; });
  const probe = options.probe;
  let first = true;
  options.probe = target => {
    const result = probe(target);
    if (result.status === 404 && first) {
      first = false;
      return { ...result, status: 200, body: marker };
    }
    return result;
  };
  assert.equal((await runJourney(options)).ok, true);
  assert.equal(options.clock.now(), 15_000);
  assert.equal(calls.filter(c => c.name === "varity_delete_deployment").length, 1);
});

test("timeout while deploying starts a separate cleanup budget; billing, remaining copy or route hang cannot pass", async () => {
  for (const stuck of ["deploying", "billing", "copy", "route"]) {
    const { options, calls } = fixture();
    if (stuck === "deploying") editView(options, 4, v => { v.deployments[0].status = "deploying"; });
    const call = options.client.callTool;
    options.client.callTool = (...params) => {
      const result = call(...params);
      const body = JSON.parse(result.content[0].text);
      const d = body.data.deployment;
      if (stuck === "deploying" && d?.status === "live") {
        Object.assign(d, { status: "deploying", run_status: "deploying", outcome: null });
      }
      if (stuck === "billing" && d?.status === "deleted") d.billing.state = "active";
      result.content[0].text = JSON.stringify(body);
      return result;
    };
    if (stuck === "copy") {
      const inventory = options.inventory;
      options.inventory = () => {
        const view = inventory();
        if (view.deployments[0]?.status === "deleted") view.repositories = [repo];
        return view;
      };
    }
    if (stuck === "route") options.probe = target => ({
      url: target, status: 200, fresh: true, redirected: false, body: marker,
    });
    const result = await runJourney(options);
    assert.deepEqual(result, stuck === "deploying"
      ? { ok: false, recoveryRequired: false, stage: "live" }
      : { ok: false, recoveryRequired: true, stage: "cleanup" });
    assert.equal(calls.filter(c => c.name === "varity_delete_deployment").length, 1);
    assert.equal(options.clock.now(), stuck === "deploying" ? 600_000 : 240_000);
  }
});

test("even uncooperative adapters time out and get an abort signal", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const at of [1, 2, 3, 4, 5, 6]) {
    const { options, calls } = fixture();
    let signal, entered;
    const started = new Promise(resolve => { entered = resolve; });
    editTool(options, at, (_data, _body, opts) => {
      signal = opts.signal;
      entered();
      return new Promise(() => {});
    });
    const pending = runJourney(options);
    await started;
    t.mock.timers.tick(240_000);
    const result = await pending;
    assert.equal(signal.aborted, true);
    assert.equal(result.ok, false);
    assert.equal(result.recoveryRequired, at !== 4);
    assert.equal(calls.filter(c => c.name === "varity_delete_deployment").length, at <= 3 ? 0 : 1);
  }
});

test("contradictory status, delete or refusal evidence is not success", async () => {
  await refuses(o => editTool(o, 4, d => { d.deployment.no_active_release = true; }), 6, false, "live");
  await refuses(o => editTool(o, 4, d => { d.outcome = { classification: "user_workload_failure" }; }), 6);
  await refuses(o => editTool(o, 5, d => { d.deleted = true; }), 5, true);
  await refuses(o => {
    const check = o.crossCheck;
    o.crossCheck = copy => {
      const denial = check(copy);
      denial.reference.body.code = denial.response.body.code = "unrelated";
      return denial;
    };
  }, 6, false, "isolation");
});
