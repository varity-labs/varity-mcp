/**
 * Journey copy rows for a non-coder (journey 2.3.26/2.3.27 FIX-ROWS):
 * J-13 never "URL not assigned yet" on deleting/deleted; J-14 a private repo
 * never leads with "make it public"; J-17 the live message says how long it
 * took and the estimate has no billing jargon; J-18 while deploying, the
 * stage, elapsed time and what happens next. J-16 lives in test/balance.mjs.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { tempDir } from "./helpers/tmp.mjs";

process.env.VARITY_GATEWAY_URL = "https://gw.test";
process.env.VARITY_DEPLOY_KEY = "api-key";
process.env.HOME = tempDir("varity-copy-");
delete process.env.VARITY_API_KEY;

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createVarityServer } = await import("../dist/server.js");
const { DEPLOY_PRICE, withAgreement } = await import("./fixtures/priced-deploy.mjs");
const { deployingProgress, plainDuration } = await import("../dist/tools/deploy-status.js");

async function call(name, args, routes, calls = [], options = {}) {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createVarityServer(options).connect(serverSide);
  const client = new Client({ name: "copy", version: "1" });
  await client.connect(clientSide);
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push([init.method, path]);
    const [status, body] = routes[path] ?? (path === "/api/pricing" ? DEPLOY_PRICE : undefined) ?? [404, { code: "not_found" }];
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  try {
    return JSON.parse((await client.callTool({ name, arguments: withAgreement(name, args) })).content[0].text);
  } finally {
    globalThis.fetch = original;
    await client.close();
  }
}

test("J-13: deleting and deleted never say 'URL not assigned yet'", async () => {
  for (const status of ["deleting", "deleted"]) {
    const row = { id: "op-d", operation_deployment_id: "op-d", app_name: "gone", status, url: "https://reused.varity.app/", run_id: "run-d" };
    const single = await call("varity_deploy_status", { deployment_id: "op-d" }, {
      "/api/deployments/op-d": [200, { deployment: row }],
      "/api/deployments/runs/run-d": [200, { public_status: status }],
    });
    const list = await call("varity_deploy_status", {}, { "/api/deployments": [200, { deployments: [row] }] });
    for (const out of [single, list]) {
      const record = out.data.deployment ?? out.data.deployments[0];
      assert.equal(record.url, undefined);
      assert.ok(!record.http_probe || record.http_probe.outcome === "not_applicable");
      assert.doesNotMatch(out.message, /URL not assigned yet/, `${status}: ${out.message}`);
      assert.match(out.message, status === "deleted" ? /Delete operation succeeded.*Access unverified/ : /deleting/);
    }
  }
});

test("J-14: a private repository is explained plainly and offers the no-GitHub path, then private paths, before 'make it public'", async () => {
  const out = await call("varity_deploy", { repo_url: "https://github.com/acme/secret-app" }, {
    "/api/deployments/secret-app": [404, { code: "deployment_not_found", message: "Deployment not found." }],
    "/api/deployments": [422, { code: "source_repository_unreadable", message: "supplied token cannot read" }],
  });
  assert.equal(out.error.code, "source_repository_unreadable");
  assert.match(out.error.message, /private or does not exist/);
  assert.match(out.error.message, /nothing was deployed or charged/i);
  const suggestion = out.error.suggestion;
  const template = suggestion.indexOf("varity_list_templates");
  const image = suggestion.indexOf("image argument");
  const publish = suggestion.indexOf("public on GitHub");
  assert.ok(template >= 0 && image >= 0 && publish > template && publish > image, suggestion);
  assert.match(suggestion, /ask first/);
  // J-23/E3 (journey 2.3.29): no upload has worked in this process, so Chat and Build leads, never an upload promise.
  const chat = out.error.message.indexOf("Chat and Build");
  assert.ok(chat >= 0, out.error.message);
  assert.doesNotMatch(`${out.error.message} ${suggestion}`, /your code stays private|gh repo edit|--visibility public/);
});

test("J-17: the live message states how long it took", async () => {
  const out = await call("varity_deploy_status", { deployment_id: "op-l" }, {
    "/api/deployments/op-l": [200, { deployment: { id: "op-l", status: "live", run_id: "run-l", url: "https://shop.varity.app" } }],
    "/api/deployments/runs/run-l": [200, {
      public_status: "live", stage: "terminal", accepted_at: "2026-11-18T00:03:09Z",
      outcome: { classification: "succeeded", stage: "terminal", terminal_at: "2026-11-18T00:03:31Z" },
    }],
  });
  assert.equal(out.message, "Deployment op-l: Unverified at https://shop.varity.app. It took 22 seconds to deploy.");
});

test("J-17: the estimate is in plain words; the served note stays exact in data", async () => {
  const note = "Up to $7/mo for this reserved deployment, prorated by running time";
  const out = await call("varity_cost_calculator", { app_profile: "web-app" }, {
    "/api/pricing": [200, { profile: "web-app", currency: "USD", monthly_max_usd: 7, billing_model: "reserved_monthly_max_prorated", billing_note: note, mode: "dynamic" }],
  });
  assert.equal(out.message,
    "web-app: up to $7.00/month (monthly maximum, USD). You pay for running time, subject to a minimum charge when you delete a paid app, and never more than that price in a month.");
  assert.doesNotMatch(out.message, /pricing interface|reserved deployment|prorated/);
  assert.equal(out.data.billing_note, note);
});

// Listings audit F5: "Traffic alone does not change an app's monthly price." is not in control PRICING.md and
// breaks marketing-canon section 5, so no estimate, README or ARCHITECTURE text promises a price traffic cannot move.
test("F5: no monthly estimate and no shipped doc carries a traffic price promise", async () => {
  const out = await call("varity_cost_calculator", { app_profile: "web-app" }, {
    "/api/pricing": [200, { profile: "web-app", currency: "USD", monthly_max_usd: 7, billing_model: "reserved_monthly_max_prorated", billing_note: "x", mode: "dynamic" }],
  });
  assert.doesNotMatch(out.message, /traffic/i);
  for (const doc of ["../README.md", "../ARCHITECTURE.md"]) {
    assert.doesNotMatch(readFileSync(new URL(doc, import.meta.url), "utf8"), /Traffic alone|traffic sentence/i, doc);
  }
});

test("J-17/V9-9: an hourly (machine) projection is priced by the hour and says nothing about a month", async () => {
  const out = await call("varity_cost_calculator", { subdomain: "vm-1" }, {
    "/api/deployments/vm-1": [200, { deployment: { id: "vm-1", status: "live", billing: { currency: "USD", hourly_cost_usd: 0.05 } } }],
  });
  assert.equal(out.data.hourly_cost_usd, 0.05);
  assert.equal(out.data.monthly_max_usd, undefined);
  assert.match(out.message, /^vm-1: \$0\.05\/hour \(USD\)\.$/);
  assert.doesNotMatch(out.message, /month/i);
});

test("J-18: while deploying, the stage, time so far and what happens next", async () => {
  const now = Date.now();
  const out = await call("varity_deploy_status", { deployment_id: "op-p" }, {
    "/api/deployments/op-p": [200, { deployment: { id: "op-p", status: "deploying", run_id: "run-p" } }],
    "/api/deployments/runs/run-p": [200, {
      public_status: "deploying", stage: "build", progress: { stage: "allocation" },
      accepted_at: new Date(now - 125_000).toISOString(),
      execution_deadline_at: new Date(now + 475_000).toISOString(),
    }],
  });
  assert.match(out.message, /^Deployment op-p: deploying\. Serving: Unverified \(URL not assigned yet\)\. Now finding a server for your app, 2 minutes \d+ seconds so far\. Next, Varity starts it and checks that it responds\. If it is not live by \d\d:\d\d UTC, Varity stops trying and reports why\.$/);
  assert.equal(out.data.run_stage, "allocation");
});

test("J-18: the optional attempt field, when served, says which try", async () => {
  const now = Date.parse("2026-11-18T00:10:00Z");
  const base = { status: "deploying", outcome: null, stage: "health", accepted_at: "2026-11-18T00:07:00Z" };
  assert.equal(deployingProgress(base, now),
    "Now starting your app on a server and checking that it responds, 3 minutes so far. Next, it gets its web address.");
  assert.equal(deployingProgress({ ...base, attempt: 2 }, now),
    "Now starting your app on a server and checking that it responds (attempt 2, 3 minutes so far). Next, it gets its web address.");
  const served = await call("varity_deploy_status", { deployment_id: "op-a" }, {
    "/api/deployments/op-a": [200, { deployment: { id: "op-a", status: "deploying", run_id: "run-a" } }],
    "/api/deployments/runs/run-a": [200, {
      public_status: "deploying", stage: "build", accepted_at: new Date(Date.now() - 30_000).toISOString(),
      progress: { stage: "provider_attempt", attempt: 3 },
    }],
  });
  assert.match(served.message, /Now starting your app on a server \(attempt 3, \d+ seconds so far\)\. Next, Varity checks that it responds and gives it its web address\./);
  assert.doesNotMatch(served.message, /provider/i);
  assert.equal(served.data.run_stage, "provider_attempt");
});

test("J-18: before any attempt (no progress block) only the elapsed time is said; the top-level stage is not read", async () => {
  const out = await call("varity_deploy_status", { deployment_id: "op-b" }, {
    "/api/deployments/op-b": [200, { deployment: { id: "op-b", status: "deploying", run_id: "run-b" } }],
    "/api/deployments/runs/run-b": [200, { public_status: "deploying", stage: "build", accepted_at: new Date(Date.now() - 10_000).toISOString() }],
  });
  assert.match(out.message, /^Deployment op-b: deploying\. Serving: Unverified \(URL not assigned yet\)\. \d+ seconds so far\.$/);
  assert.equal("run_stage" in out.data, false);
});

test("J-18: an unknown stage is never guessed; durations read plainly", () => {
  const now = Date.parse("2026-11-18T00:10:00Z");
  assert.equal(deployingProgress({ status: "deploying", outcome: null, stage: "mystery", accepted_at: "2026-11-18T00:09:00Z" }, now), "1 minute so far.");
  assert.equal(deployingProgress({ status: "deploying", outcome: null }, now), null);
  assert.equal(plainDuration(1000), "1 second");
  assert.equal(plainDuration(61_000), "1 minute 1 second");
});

for (const toolset of ["local", "remote"]) {
  test(`J-18 (${toolset}): failure alone cannot confirm a hold release or rule out charges`, async () => {
    const options = toolset === "remote" ? { toolset, credentialProvider: async () => "k" } : {};
    const outcome = { classification: "user_workload_failure", code: "health_check_failed" };
    const row = { id: "op-x", operation_deployment_id: "op-x", status: "failed", run_id: "run-x", billing: null, outcome };
    const calls = [];
    const out = await call("varity_deploy_status", { deployment_id: row.id }, {
      "/api/deployments/op-x": [200, { deployment: row }],
      "/api/deployments/runs/run-x": [200, { public_status: "failed", outcome }],
    }, calls, options);
    assert.match(out.message, /If an attempt never served the app, Varity automatically releases eligible temporary holds\./);
    assert.match(out.message, /Previously served usage can still be charged\./);
    assert.doesNotMatch(out.message, /is released automatically|refund|nothing is being charged|not charged|no charge/i);
    assert.equal(out.data.deployment.billing, null);
    assert.deepEqual(calls, [
      ["GET", "/api/deployments/op-x"],
      ["GET", "/api/deployments/runs/run-x"],
      ["GET", "/api/deployments/runs/run-x/logs"],
    ]);

    const live = await call("varity_deploy_status", { deployment_id: row.id }, {
      "/api/deployments/op-x": [200, { deployment: { ...row, status: "live", url: "https://y.varity.app" } }],
      "/api/deployments/runs/run-x": [200, { public_status: "failed", active_release_id: "previous" }],
    }, [], options);
    assert.equal(live.data.deployment.status, "live");
    assert.match(live.message, /retains its previous release/);
    assert.doesNotMatch(live.message, /hold|released automatically|refund|charged/i);
  });
}

const capacity = {
  classification: "platform_failure", stage: "allocation", code: "platform_error",
  action_code: "contact_support", diagnostic_code: "no_reliable_provider_bid",
};
const machine = {
  classification: "infrastructure_failure", stage: "allocation", code: "provider_unreachable",
  action_code: "retry", diagnostic_code: "machine_access_authoritatively_absent",
};
const retryAdvice = /try again|trying again|retry|deploy again/i;

for (const toolset of ["local", "remote"]) {
  const options = toolset === "remote" ? { toolset, credentialProvider: async () => "copy-key" } : {};
  async function summary(args, outcome, run = {}, logs = [], status = run.active_release_id ? "deploying" : "failed") {
    const row = { id: "op-x", app_name: "shop", status, run_id: "run-x", outcome };
    const calls = [];
    const path = `/api/deployments/${args.deployment_id ?? args.deployment}`;
    const runPath = "/api/deployments/runs/run-x";
    const list = !args.deployment_id && !args.deployment;
    const out = await call("varity_deploy_status", args, {
      "/api/deployments": [200, { deployments: [row] }],
      [path]: [200, { deployment: row }],
      [runPath]: [200, { public_status: "failed", outcome, error_message: "private details", ...run }],
      [`${runPath}/logs`]: [200, { lines: logs }],
    }, calls, options);
    assert.deepEqual(calls, list ? [["GET", "/api/deployments"]] :
      [["GET", path], ["GET", runPath], ["GET", `${runPath}/logs`]]);
    const expected = status === "deploying" ? run.outcome ?? outcome : outcome;
    assert.deepEqual(list ? out.data.deployments[0].outcome : out.data.outcome, expected);
    assert.doesNotMatch(out.message, /private details|provider|reference ID/i);
    if (!logs.length) assert.doesNotMatch(out.message, /[a-z]+_[a-z]+/i);
    return out;
  }

  for (const [view, args, outcome] of [
    ["name", { deployment: "shop" }, { ...capacity, diagnostic_code: "size_unavailable" }],
    ["ID", { deployment_id: "op-x" }, { ...machine, action_code: "contact_support", retryable: true }],
    ["latest list", {}, capacity],
  ]) {
    test(`${toolset} ${view}: support action does not authorize another attempt`, async () => {
      const { message } = await summary(args, outcome);
      assert.doesNotMatch(message, retryAdvice);
      assert.match(message, /Contact Varity support/);
      if (view === "name") assert.match(message, /same size will not help.*can choose a larger size/i);
    });
  }

  test(`${toolset}: only matching machine allocation guidance suggests a retry`, async () => {
    const args = { deployment_id: "op-x" };
    const { action_code, ...withoutAction } = machine;
    assert.doesNotMatch((await summary(args, withoutAction)).message, retryAdvice);
    for (const change of [
      { action_code: "unknown" }, { retryable: false },
      { classification: "cancelled" }, { code: "operation_cancelled" },
      { stage: "health" }, { diagnostic_code: "size_unavailable" },
      { ...capacity, action_code: "retry" },
    ]) {
      assert.doesNotMatch((await summary(args, { ...machine, ...change })).message, retryAdvice);
    }
    const conflict = await summary(args, machine, { outcome: { ...machine, action_code: "contact_support" } });
    assert.doesNotMatch(conflict.message, retryAdvice);
    const { message } = await summary(args, machine);
    assert.match(message, /If you still want this machine, you can try again/);
    assert.doesNotMatch(message, /will retry|no charge|free|approved/i);
  });

  for (const status of ["failed", "deploying"]) {
    test(`${toolset}: ${status} row and failed run must agree on machine retry`, async () => {
      for (const [first, second] of [
        ["contact_support", "retry"], ["retry", "contact_support"],
        [null, "retry"], ["retry", null], ["retry", "retry"],
      ]) {
        const row = { ...machine, action_code: first };
        const run = { ...machine, action_code: second };
        const out = await summary({ deployment_id: "op-x" }, row, { outcome: run }, [], status);
        assert.deepEqual(out.data.deployment.outcome, status === "deploying" ? run : row);
        if (first === "retry" && second === "retry") assert.match(out.message, /you can try again/);
        else assert.doesNotMatch(out.message, retryAdvice);
        if ([first, second].includes("contact_support")) assert.match(out.message, /Contact Varity support/);
      }
    });
  }

  for (const [rowAction, runAction] of [["check_logs", "contact_support"], ["contact_support", "check_logs"]]) {
    test(`${toolset}: saved logs with row ${rowAction} and run ${runAction} do not authorize redeployment`, async () => {
      const build = { classification: "user_workload_failure", stage: "build", code: "build_failed" };
      const out = await summary({ deployment_id: "op-x" }, { ...build, action_code: rowAction },
        { outcome: { ...build, action_code: runAction } }, ["compile error"]);
      assert.deepEqual(out.data.build_error.lines, ["compile error"]);
      assert.match(out.message, /The build failed.*build_error\.lines/);
      assert.doesNotMatch(out.message, retryAdvice);
      assert.match(out.message, /Contact Varity support/);
    });
  }

  test(`${toolset}: restoration, billing and saved build errors retain their own guidance`, async () => {
    const args = { deployment_id: "op-x" };
    const retained = await summary(args, {
      classification: "platform_failure", stage: "health", code: "health_check_failed",
      diagnostic_code: "container_unhealthy", action_code: "retry",
    }, { active_release_id: "previous", previous_version_confirmed: false });
    assert.match(retained.message, /retains its previous release/);
    assert.doesNotMatch(retained.message, retryAdvice);
    const refused = await summary(args, capacity, {}, ["saved diagnostic"]);
    assert.deepEqual(refused.data.build_error.lines, ["saved diagnostic"]);
    assert.match(refused.message, /Contact Varity support/);
    assert.doesNotMatch(refused.message, retryAdvice);
    const billing = await summary(args, {
      classification: "expected_rejection", stage: "admission", code: "billing_declined",
      diagnostic_code: "prepaid_balance_frozen", action_code: "contact_support",
    });
    assert.match(billing.message, /frozen/);
    assert.doesNotMatch(billing.message, retryAdvice);
    const build = await summary(args, {
      classification: "user_workload_failure", stage: "build", code: "build_failed", action_code: "check_logs",
    }, {}, ["compile error"]);
    assert.deepEqual(build.data.build_error.lines, ["compile error"]);
    assert.match(build.message, /The build failed.*Fix that in the app's code/);
  });
}

test("J-20: each failed state leads with plain words, never raw codes or 'URL not assigned yet'", async () => {
  const states = [
    [{ classification: "user_workload_failure", stage: "build", code: "build_failed", action_code: "check_logs" }, "The build failed, so the app is not online."],
    [{ classification: "infrastructure_failure", code: "provider_unavailable", retryable: true }, "Varity had a problem starting this app, so the app is not online."],
    [{ classification: "expected_rejection", code: "configuration_rejected", action_code: "check_configuration" }, "Varity could not accept this deploy as it is set up, so the app is not online."],
    [{ classification: "cancelled", code: "deployment_cancelled" }, "The latest deploy was cancelled, so the app is not online."],
  ];
  for (const [outcome, plain] of states) {
    const row = { id: "op-z", operation_deployment_id: "op-z", status: "failed", run_id: "run-z", outcome };
    const out = await call("varity_deploy_status", { deployment_id: "op-z" }, {
      "/api/deployments/op-z": [200, { deployment: row }],
      "/api/deployments/runs/run-z": [200, { public_status: "failed", outcome }],
    });
    assert.ok(out.message.startsWith(`Deployment op-z: ${plain}`), out.message);
    assert.doesNotMatch(out.message, retryAdvice);
      const record = out.data.deployment ?? out.data.deployments[0];
      assert.equal(record.url, undefined);
      assert.ok(!record.http_probe || record.http_probe.outcome === "not_applicable");
    assert.doesNotMatch(out.message, /URL not assigned yet|_rejection|_failure|_failed|check_|provider|try again in a few/);
    assert.deepEqual(out.data.outcome, outcome);
  }
  const list = await call("varity_deploy_status", {}, {
    "/api/deployments": [200, { deployments: [{ id: "op-z", app_name: "z", status: "failed", created_at: "2026-11-18T00:00:00Z", run_id: "run-z", outcome: states[0][0] }] }],
  });
  assert.match(list.message, /Most recent: z \(failed\)\. The build failed, so the app is not online\.$/);
});

test("own-volume preflight refuses unpriced restarts and settings, and every replacement without a write", async () => {
  for (const [tool, args] of [
    ["varity_redeploy", { name: "shop" }],
    ["varity_set_env", { deployment: "shop", path: "/tmp", keys: ["API_KEY"], confirm: true }],
    ["varity_deploy", { repo_url: "https://github.com/acme/shop", app_name: "shop", confirm_replace: true }],
  ]) {
    const calls = [];
    const out = await call(tool, args, {
      "/api/deployments/shop": [200, { deployment: { id: "826458fc-4ebb-4429-9f4f-22963c031b48", status: "live", own_volume: true } }],
    }, calls);
    assert.equal(out.error?.code, tool === "varity_deploy" ? "OWN_VOLUME_UNSUPPORTED" : "APP_NOT_READ", JSON.stringify(out));
    assert.deepEqual(calls, [["GET", "/api/deployments/shop"]]);
  }
});

test("serving evidence is independent of the latest run and expires or retires", async () => {
  const now = Date.now();
  const proof = { state: "live", checked_at: new Date(now - 1000).toISOString(), expires_at: new Date(now + 60000).toISOString() };
  for (const [serving_status, run, label] of [
    [proof, { public_status: "failed" }, "Live (checked " + proof.checked_at + ")"],
    [proof, { public_status: "failed", serving_status: { ...proof, state: "not_responding" } }, "Not responding (checked " + proof.checked_at + ")"],
    [proof, { public_status: "deleting" }, "deleting"],
    [{ ...proof, checked_at: "invalid" }, {}, "Unverified"],
    [{ ...proof, expires_at: new Date(now).toISOString() }, {}, "Unverified"],
    [{ ...proof, checked_at: proof.expires_at }, {}, "Unverified"],
  ]) {
    const out = await call("varity_deploy_status", { deployment_id: "shop" }, {
      "/api/deployments/shop": [200, { deployment: { id: "shop", status: "live", serving_status, run_id: "r1" } }],
      "/api/deployments/runs/r1": [200, run],
    });
    assert.ok(out.message.includes(label), out.message);
    if (run.public_status === "failed") assert.match(out.message, /previous release/);
  }
});

test("the machine can still be deleting after billing stops", async () => {
  const machine_id = "0b0c7a8e-4d4f-4b6a-9e53-3f1a2b3c4d5e";
  const out = await call("varity_machines_delete", { machine_id }, {
    ["/api/machines/" + machine_id]: [200, {
      machine_id, operation: { operation_id: "op1", status: "accepted" }, billing: { state: "stopped" },
      lifecycle: { operation: "delete_deployment", operation_id: "op1", status: "running" },
    }],
  });
  assert.equal(out.data.billing_stopped, true);
  assert.match(out.message, /delete operation running/i);
  assert.match(out.message, /access unverified/i);
  assert.doesNotMatch(out.message, /deleted/i);
});

test("A missing deployment gives recovery steps usable on both transports", async () => {
  const out = await call("varity_deploy_status", { deployment_id: "missing" }, {});
  assert.match(out.error.suggestion, /deployment id and account/);
});
