/**
 * R1 M4: deleting a deployment that a deploy key built from a private copy
 * (a hosted repository the key created, `created_by: "deploy_key"`) queues
 * that copy's durable deletion BEFORE the app delete, in the Portal's order
 * (gateway POST /v1/deployment-approvals, then POST
 * /api/github/hosted-repositories/:name/deletion {repository_id} with
 * X-Varity-Approval-Id; the worker removes it once no deployment uses it). A
 * failure to queue never blocks the app delete.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.VARITY_GATEWAY_URL = "https://gw.test";
process.env.VARITY_DEPLOY_KEY = "deploy-key";
process.env.HOME = mkdtempSync(join(tmpdir(), "varity-r1-del-"));
delete process.env.VARITY_API_KEY;

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createVarityServer } = await import("../dist/server.js");

const ORG = "Varity-Hosted";
const NAME = "u1a2b3c4d5e6f7a8-my-site";
const RUN_ID = "19c9f0b2-5ffa-4391-a096-dd964787f929";
const GET = "GET /api/deployments/my-site";
const LIST = "GET /api/github/hosted-repositories";
const APPROVE = "POST /v1/deployment-approvals";
const QUEUE = `POST /api/github/hosted-repositories/${NAME}/deletion`;
const DELETE = "DELETE /api/deployments/my-site";
const RETRY = 'call varity_delete_deployment again with "my-site" to retry the source cleanup; this also deletes any app now named "my-site".';

const deployment = (repoUrl) => [200, {
  deployment: { id: "d-1", app_name: "my-site", url: "https://varity.app/my-site/", source: { type: "repository", repository_url: repoUrl } },
}];
const listing = (createdBy) => [200, {
  repositories: [{ id: 42, name: NAME, full_name: `${ORG}/${NAME}`, default_branch: "main", private: true, created_by: createdBy }],
  truncated: false,
}];
const base = {
  [GET]: deployment(`https://github.com/${ORG}/${NAME}`),
  [LIST]: listing("deploy_key"),
  [APPROVE]: [201, { approval_id: "apr_1", expires_at: "2026-11-18T07:00:00Z" }],
  [QUEUE]: [202, { id: "job-1", status: "pending" }],
  [DELETE]: [202, { status: "deleting", run_id: RUN_ID }],
};

async function remove(routes, deploymentArg = "my-site", name = "varity_delete_deployment") {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const route = `${init?.method ?? "GET"} ${new URL(url).pathname}`;
    calls.push({ route, headers: init.headers, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
    const [status, body] = routes[route] ?? [404, { code: "not_found", message: "Not found" }];
    return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => body };
  };
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createVarityServer().connect(serverSide);
  const client = new Client({ name: "r1-delete", version: "1" });
  await client.connect(clientSide);
  try {
    const result = await client.callTool({ name, arguments: typeof deploymentArg === "string" ? { deployment: deploymentArg } : deploymentArg });
    return { isError: Boolean(result.isError), out: JSON.parse(result.content[0].text), calls };
  } finally {
    await client.close();
    globalThis.fetch = original;
  }
}

const routes = (calls) => calls.map((c) => c.route).filter((r) => !r.startsWith("GET /api/deployments/runs/"));

test("a deploy-key private copy is queued for deletion with its exact approval before the app delete", async () => {
  const { isError, out, calls } = await remove(base);
  assert.equal(isError, false);
  assert.deepEqual(routes(calls), [GET, LIST, APPROVE, QUEUE, DELETE]);
  const full = `${ORG}/${NAME}`.toLowerCase();
  assert.deepEqual(calls.find((c) => c.route === APPROVE).body, {
    action: { kind: "delete_hosted_repository", target: `repository:${full}`, fingerprint: `${full}:42` },
  });
  const queued = calls.find((c) => c.route === QUEUE);
  assert.equal(queued.headers["X-Varity-Approval-Id"], "apr_1");
  assert.deepEqual(queued.body, { repository_id: 42 });
  assert.match(out.message, /[Ii]ts private source copy is deleted once the app is gone\./);
  assert.equal(out.data.source_copy, "deletion_queued");
});

test("a Portal-made repository, another repository, or a gateway without the route is never queued; the app is still deleted", async () => {
  for (const variant of [
    { [LIST]: listing("portal") },
    { [GET]: deployment("https://github.com/acme/shop") },
    { [LIST]: [403, { code: "repo_authority_required", message: "Not allowed." }] },
    { [LIST]: [404, { code: "hosted_repositories_unavailable", message: "Off." }] },
  ]) {
    const { isError, out, calls } = await remove({ ...base, ...variant });
    assert.equal(isError, false, JSON.stringify(variant));
    assert.ok(!routes(calls).includes(APPROVE) && !routes(calls).includes(QUEUE), JSON.stringify(variant));
    assert.ok(routes(calls).includes(DELETE));
    assert.doesNotMatch(out.message, /source copy|source cleanup/);
  }
});

test("a failure to queue the copy's deletion never blocks the app delete, and the text ends with the retry action", async () => {
  for (const variant of [
    { [QUEUE]: [503, { code: "repository_usage_unavailable", message: "Try again." }] },
    { [APPROVE]: [503, { code: "approvals_unavailable", message: "Try again." }] },
    { [LIST]: [503, { code: "github_unavailable", message: "Try again." }] },
  ]) {
    const { isError, out, calls } = await remove({ ...base, ...variant });
    assert.equal(isError, false, JSON.stringify(variant));
    assert.ok(routes(calls).includes(DELETE));
    assert.ok(out.message.endsWith(RETRY), out.message);
    assert.equal(out.data.source_copy, "not_queued");
  }
});

// ST-1: the gateway names a hosted copy `<16 hex owner prefix>-<slug>` (github-authority.ts
// HOSTED_REPO_NAME), and varity_deploy uses the app name as the slug.
const HEX_NAME = "1a2b3c4d5e6f7a8b-my-site";
const hexListing = (repos) => [200, { repositories: repos, truncated: false }];
const hexRepo = (name, createdBy = "deploy_key", id = 77) => ({ id, name, full_name: `${ORG}/${name}`, default_branch: "main", private: true, created_by: createdBy });
const HEX_QUEUE = `POST /api/github/hosted-repositories/${HEX_NAME}/deletion`;

test("ST-1: a retry after the app is already gone still queues its private copy by app name, and says so", async () => {
  const { isError, out, calls } = await remove({
    [GET]: [404, { code: "deployment_not_found", message: "Deployment not found." }],
    [LIST]: hexListing([hexRepo(HEX_NAME), hexRepo("1a2b3c4d5e6f7a8b-my-site-old", "deploy_key", 78), hexRepo("1a2b3c4d5e6f7a8b-shop", "deploy_key", 79)]),
    [APPROVE]: [201, { approval_id: "apr_2", expires_at: "2026-11-18T07:00:00Z" }],
    [HEX_QUEUE]: [202, { id: "job-2", status: "pending" }],
    [DELETE]: [404, { code: "deployment_not_found", message: "Deployment not found." }],
  });
  assert.equal(isError, false, JSON.stringify(out));
  assert.deepEqual(routes(calls), [GET, LIST, APPROVE, HEX_QUEUE, DELETE]);
  const full = `${ORG}/${HEX_NAME}`.toLowerCase();
  assert.deepEqual(calls.find((c) => c.route === APPROVE).body, {
    action: { kind: "delete_hosted_repository", target: `repository:${full}`, fingerprint: `${full}:77` },
  });
  assert.deepEqual(calls.find((c) => c.route === HEX_QUEUE).body, { repository_id: 77 });
  assert.equal(out.data.source_copy, "deletion_queued");
  assert.match(out.message, /No deployment "my-site" is left to delete\. Its private source copy is queued for deletion and is removed once no deployment uses it\./);
});

test("ST-1: the name fallback never touches a Portal-made copy, another app's copy, or a copy looked up by deployment id", async () => {
  const gone = [404, { code: "deployment_not_found", message: "Deployment not found." }];
  for (const [listed, arg] of [
    [[hexRepo(HEX_NAME, "portal")], "my-site"],
    [[hexRepo("1a2b3c4d5e6f7a8b-my-site-old")], "my-site"],
    [[hexRepo(HEX_NAME)], "0e9c1d2a-1111-4222-8333-944455556666"],
  ]) {
    const { calls } = await remove({
      [GET]: gone,
      [`GET /api/deployments/${arg}`]: gone,
      [LIST]: hexListing(listed),
      [APPROVE]: [201, { approval_id: "apr_3" }],
      [`DELETE /api/deployments/${arg}`]: gone,
    }, arg);
    assert.ok(!routes(calls).includes(APPROVE), JSON.stringify(listed));
  }
});

test("ST-2: when the app delete is refused after the copy was queued, the error says the copy is already queued", async () => {
  const { isError, out } = await remove({
    ...base,
    [DELETE]: [409, { code: "deployment_delete_rejected", message: "The delete was refused.", action: "Retry the request." }],
  });
  assert.equal(isError, true);
  assert.equal(out.error.code, "deployment_delete_rejected");
  assert.match(out.error.message, /^The delete was refused\. Its private source copy is already queued for deletion and is removed once no deployment uses it\.$/);
});

test("2.3.31 live: a copy missing from a list up to 60 s old is found by reading again; one that stays unlisted is named, never left without a word", async () => {
  const url = `https://github.com/${ORG}/${HEX_NAME}`;
  const queued = {
    [APPROVE]: [201, { approval_id: "apr_6" }], [HEX_QUEUE]: [202, { id: "job-6", status: "pending" }],
    [DELETE]: [202, { status: "deleting", run_id: RUN_ID }],
  };
  let reads = 0;
  const stale = await remove({ ...queued, [GET]: deployment(url), get [LIST]() { return hexListing(++reads < 3 ? [] : [hexRepo(HEX_NAME)]); } });
  assert.equal(stale.out.data.source_copy, "deletion_queued", stale.out.message);
  assert.ok(routes(stale.calls).indexOf(HEX_QUEUE) < routes(stale.calls).indexOf(DELETE));

  const unlisted = await remove({ ...queued, [GET]: deployment(url), [LIST]: hexListing([]) });
  assert.equal(unlisted.isError, false);
  assert.ok(routes(unlisted.calls).includes(DELETE) && !routes(unlisted.calls).includes(APPROVE));
  assert.equal(unlisted.out.data.source_copy, "not_listed");
  assert.match(unlisted.out.message, /private repository, which was not deleted: .* wait a minute and call varity_delete_deployment again with "my-site" to delete that copy; .* made in the Varity dashboard is managed there/);

  // The app is gone and its copy too: nothing remains to name.
  const done = await remove({ ...queued, [GET]: [200, { deployment: { id: "d-1", app_name: "my-site", status: "deleted", source: { type: "repository", repository_url: url } } }], [LIST]: hexListing([]) });
  assert.equal(done.out.data.source_copy, undefined);
});

test("402: a repository source served without its URL says that a private copy may remain, and how to delete it", async () => {
  const source = (value) => ({ ...base, [GET]: [200, { deployment: { id: "d-1", app_name: "my-site", url: "https://varity.app/my-site/", source: value } }] });
  const { out, calls } = await remove(source({ type: "repository" }));
  assert.ok(routes(calls).includes(DELETE));
  assert.equal(out.data.source_copy, "source_unread");
  assert.match(out.message, /the private copy of that folder may remain: in a minute, call varity_delete_deployment again with "my-site" to delete it; this also deletes any app now named "my-site"\.$/);
  assert.equal((await remove(source({ type: "image" }))).out.data.source_copy, undefined);
});

test("the delete and status tools both take deployment and deployment_id; two different names delete nothing", async () => {
  const byId = await remove(base, { deployment_id: "my-site" });
  assert.equal(byId.isError, false);
  assert.ok(routes(byId.calls).includes(DELETE));
  assert.equal((await remove(base, { deployment: "my-site", deployment_id: "my-site" })).isError, false);
  for (const args of [{}, { deployment: "my-site", deployment_id: "shop" }]) {
    const { isError, out, calls } = await remove(base, args);
    assert.equal(isError, true);
    assert.equal(out.error.code, "INVALID_INPUT");
    assert.equal(calls.length, 0);
  }
  for (const args of [{ deployment: "my-site" }, { deployment_id: "my-site" }]) {
    const { out } = await remove(base, args, "varity_deploy_status");
    assert.equal(out.data.deployment.id, "d-1", JSON.stringify(out));
  }
});

test("SP-7: the delete tool and README say the private copy is deleted too", async () => {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createVarityServer().connect(serverSide);
  const client = new Client({ name: "r1-delete-desc", version: "1" });
  await client.connect(clientSide);
  const tool = (await client.listTools()).tools.find((t) => t.name === "varity_delete_deployment");
  await client.close();
  const line = "If Varity saved a private copy of a folder for this app, that copy is deleted too.";
  assert.ok(tool.description.includes(line), tool.description);
  const { readFileSync } = await import("node:fs");
  const row = readFileSync(new URL("../README.md", import.meta.url), "utf8").split("\n").find((l) => l.startsWith("| `varity_delete_deployment`"));
  assert.ok(row.includes(line), row);
});

test("STN-1: a read that fails for any reason but 404 never takes the name fallback; the app is still deleted", async () => {
  for (const failure of [
    [500, { code: "internal_error", message: "Boom." }],
    [503, { code: "ownership_check_unavailable", message: "Try again." }],
  ]) {
    const { isError, out, calls } = await remove({
      [GET]: failure,
      [LIST]: hexListing([hexRepo(HEX_NAME)]),
      [APPROVE]: [201, { approval_id: "apr_4" }],
      [HEX_QUEUE]: [202, { id: "job-4", status: "pending" }],
      [DELETE]: [202, { status: "deleting", run_id: RUN_ID }],
    });
    assert.equal(isError, false, JSON.stringify(out));
    assert.ok(!routes(calls).includes(LIST) && !routes(calls).includes(APPROVE), JSON.stringify(failure));
    assert.ok(routes(calls).includes(DELETE));
    assert.equal(out.data.source_copy, undefined);
  }
  // A read that shows the app deleted with no source still takes it.
  const { calls } = await remove({
    [GET]: [200, { deployment: { id: "d-1", app_name: "my-site", status: "deleted", source: { type: "unknown" } } }],
    [LIST]: hexListing([hexRepo(HEX_NAME)]),
    [APPROVE]: [201, { approval_id: "apr_5" }],
    [HEX_QUEUE]: [202, { id: "job-5", status: "pending" }],
    [DELETE]: [202, { status: "deleted", deleted: true }],
  });
  assert.ok(routes(calls).includes(HEX_QUEUE));
});
