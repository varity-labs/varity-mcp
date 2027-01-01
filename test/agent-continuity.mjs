import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

process.env.VARITY_GATEWAY_URL = "https://gw.test";
process.env.VARITY_DEPLOY_KEY = "local-test";
const { createVarityServer } = await import("../dist/server.js");
const D = "7d9c1e2f-3a4b-4c5d-9e8f-1a2b3c4d5e6f";
const A = "19c9f0b2-5ffa-4391-a096-dd964787f929";
const B = "e939238d-6129-4379-80ca-925c98e641ef";
const receipt = { deployment_id: D, run_id: A };
const run = `/api/deployments/runs/${A}`;
const detail = `/api/deployments/${D}`;
const logs = `${run}/logs`;
const failed = { ...receipt, id: D, public_status: "failed", progress: { stage: "terminal" },
  outcome: { classification: "user_workload_failure", code: "build_failed", stage: "build", detail: "PRIVATE" },
  active_release_id: "PRIVATE", url: "https://PRIVATE.test", events: ["PRIVATE"] };
const latest = { deployment: { id: "0b7e4f3a-1c2d-4e5f-8a9b-0c1d2e3f4a5b", operation_deployment_id: D,
  run_id: B, status: "live", active_release_id: "PRIVATE", url: "https://PRIVATE.test" } };

async function call(tool, args = receipt, owner, options) {
  const [server, transport] = InMemoryTransport.createLinkedPair();
  await createVarityServer(options ?? (owner === undefined ? {} : {
    toolset: "remote", credentialProvider: async () => owner,
  })).connect(server);
  const client = new Client({ name: "fresh-agent", version: "1" });
  await client.connect(transport);
  try {
    return await client.callTool({ name: `varity_deploy_${tool}`, arguments: args });
  } finally {
    await client.close();
  }
}

function gateway(t, routes) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = String(url).replace(/^https:\/\/gw\.test/, "");
    calls.push([init.method, path, init.redirect]);
    const body = typeof routes[path] === "function" ? routes[path](init) : routes[path];
    if (body instanceof Response) return body;
    return Response.json(body ?? { message: "PRIVATE" }, { status: body ? 200 : 404 });
  });
  return calls;
}

test("a fresh agent sees failed A separately from latest B", async (t) => {
  const serving_status = { state: "live", checked_at: new Date(Date.now() - 60000).toISOString(),
    expires_at: new Date(Date.now() + 60000).toISOString() };
  const calls = gateway(t, { [run]: failed, [detail]: { deployment: { ...latest.deployment, serving_status } } });
  for (const owner of [undefined, "remote-test"]) {
    const data = success(await call("status", receipt, owner));
    assert.deepEqual(data, { ...receipt, public_status: "failed", stage: "terminal",
      outcome: { classification: "user_workload_failure", code: "build_failed", stage: "build" },
      current: { run_id: B, serving_status } });
  }
  const pair = [["GET", run, "error"], ["GET", detail, "error"]];
  assert.deepEqual(calls, [...pair, ...pair]);
});

const saved = { source: "build", lines: ["first", "failed: local-test vk_testsecret"], count: 2,
  complete: true, observed_at: "2026-11-18T12:00:00.000Z", detail: "PRIVATE" };
const savedPartial = { ...saved, complete: false, warning_code: "logs_incomplete", retryable: false };

function success(result) {
  assert.ok(!result.isError, result.content[0].text);
  assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|vk_testsecret|local-test|B_LOG/);
  return result.structuredContent.data;
}

test("both clients read only A's saved, redacted build tail", async (t) => {
  const calls = gateway(t, { [run]: failed, [logs]: saved, [`${detail}/logs`]: { lines: ["B_LOG"] } });
  for (const owner of [undefined, "local-test"]) {
    const data = success(await call("logs", { ...receipt, limit: 1 }, owner));
    assert.deepEqual(data, { ...receipt, source: "build", log_lines: ["failed: [redacted] [redacted-key]"],
      complete: false, observed_at: saved.observed_at });
  }
  const pair = [["GET", run, "error"], ["GET", logs, "error"]];
  assert.deepEqual(calls, [...pair, ...pair]);
});

function refused(result, code) {
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|B_LOG/);
  if (code) assert.equal(JSON.parse(result.content[0].text).error.code, code);
}

test("no lookup for malformed or ambiguous receipt selectors", async (t) => {
  const calls = gateway(t, {});
  for (const tool of ["logs", "status"]) {
    for (const args of [
      { run_id: A }, { deployment: D, run_id: A }, { ...receipt, deployment: D },
      { ...receipt, deployment: "other" }, { ...receipt, path: "" },
      { ...receipt, deployment_id: "my-app" }, { ...receipt, deployment_id: D.toUpperCase() },
      { ...receipt, run_id: "" }, { ...receipt, run_id: A.toUpperCase() },
      { ...receipt, run_id: A.replaceAll("-", "") }, { ...receipt, run_id: `${A}/logs` },
    ]) refused(await call(tool, args));
  }
  assert.deepEqual(calls, []);
});

test("same-owner conflicts, missing IDs and malformed runs stop before the second GET", async (t) => {
  const routes = {};
  const calls = gateway(t, routes);
  for (const tool of ["logs", "status"]) {
    for (const patch of [
      { run_id: B }, { deployment_id: B }, { id: B }, { id: null }, { deployment_id: undefined },
      { run_id: undefined }, { public_status: "PRIVATE" }, { public_status: null },
      { outcome: { classification: "succeeded", code: { raw: "PRIVATE" } } },
    ]) {
      routes[run] = { ...failed, ...patch };
      refused(await call(tool, receipt, "remote-test"));
      assert.deepEqual(calls.splice(0), [["GET", run, "error"]]);
    }
  }
});

const error = (status, code = "PRIVATE") => () => Response.json({ code, message: "PRIVATE", action: "PRIVATE" }, { status });
const timeout = () => { throw new DOMException("PRIVATE", "AbortError"); };

test("denied, foreign, interrupted and redirected reads never fall back or echo errors", async (t) => {
  const routes = {};
  const calls = gateway(t, routes);
  refused(await call("status", receipt, null), "NOT_AUTHENTICATED");
  assert.deepEqual(calls, []);
  for (const [response, code] of [
    [error(401), "NOT_AUTHENTICATED"], [error(403), "ACCESS_DENIED"], [error(404), "RUN_NOT_FOUND"],
    [error(429), "RATE_LIMITED"], [error(503), "RUN_UNAVAILABLE"], [timeout, "RUN_UNAVAILABLE"],
    [() => Response.redirect("https://PRIVATE.test"), "RUN_UNAVAILABLE"],
    [() => Response.json(failed, { status: 202 }), "INVALID_RUN_RESPONSE"],
  ]) {
    routes[run] = response;
    refused(await call("status", receipt, "remote-test"), code);
    assert.deepEqual(calls.splice(0), [["GET", run, "error"]]);
  }
});

test("successful A never proves current serving; stale or unavailable detail stays unverified", async (t) => {
  const stale = { state: "live", checked_at: "2020-01-01T00:00:00Z", expires_at: "2020-01-02T00:00:00Z" };
  const routes = { [run]: { ...receipt, public_status: "live", serving_status: stale, url: "PRIVATE" } };
  const calls = gateway(t, routes);
  for (const response of [{ deployment: { ...latest.deployment, serving_status: stale } }, error(404), error(503), timeout]) {
    routes[detail] = response;
    const data = success(await call("status"));
    assert.equal(data.public_status, "live");
    assert.equal(data.current.run_id, response.deployment ? B : null);
    assert.equal(data.current.serving_status.state, "unverified");
    assert.deepEqual(calls.splice(0), [["GET", run, "error"], ["GET", detail, "error"]]);
  }
  for (const response of [{ deployment: { id: D, operation_deployment_id: B, run_id: A } },
    { deployment: { id: B, run_id: A } }, {}, error(401), error(403)]) {
    routes[detail] = response;
    refused(await call("status"));
  }
});

test("missing saved log, temporary failure and malformed or wrong-source output stay distinct", async (t) => {
  const routes = { [run]: failed };
  const calls = gateway(t, routes);
  for (const [response, code] of [
    [error(404, "build_log_not_found"), "build_log_not_found"], [error(404), "RUN_NOT_FOUND"],
    [error(503), "LOGS_UNAVAILABLE"], [timeout, "LOGS_UNAVAILABLE"],
    ...[{ source: "runtime" }, { source: undefined }, { lines: [1, {}] }, { observed_at: "PRIVATE" },
      { count: 1 }, { run_id: B }, { deployment_id: B }].map(patch => [{ ...saved, ...patch }, "INVALID_RUN_RESPONSE"]),
  ]) {
    routes[logs] = response;
    refused(await call("logs"), code);
    assert.deepEqual(calls.splice(0), [["GET", run, "error"], ["GET", logs, "error"]]);
  }
});

test("build evidence is bounded; missing evidence is never completed or timestamped locally", async (t) => {
  const routes = { [run]: failed, [logs]: { ...savedPartial, observed_at: null } };
  gateway(t, routes);
  const partial = success(await call("logs"));
  assert.equal(partial.complete, false);
  assert.equal(partial.observed_at, null);
  routes[logs] = { ...saved, lines: Array(50).fill("a".repeat(900)), count: 50 };
  const bounded = success(await call("logs"));
  assert.equal(bounded.complete, false);
  assert.equal(bounded.log_lines.length, 20);
  assert.ok(bounded.log_lines.every(line => line.length <= 512));
  routes[logs] = saved;
  assert.equal(success(await call("logs")).complete, true);
});

test("concurrent hosted calls and duplicate reads bind independently without caching", async (t) => {
  const owners = [];
  const calls = gateway(t, {
    [run]: ({ headers }) => {
      owners.push(headers.Authorization);
      return headers.Authorization === "Bearer owner-a" ? failed : error(404)();
    },
    [logs]: ({ headers }) => {
      owners.push(headers.Authorization);
      return { ...saved, lines: ["first", "failed: owner-a"] };
    },
  });
  const [first, foreign, repeat] = await Promise.all(["owner-a", "owner-b", "owner-a"].map(owner => call("logs", receipt, owner)));
  assert.deepEqual(success(first), success(repeat));
  assert.deepEqual(success(first).log_lines, ["first", "failed: [redacted]"]);
  refused(foreign, "RUN_NOT_FOUND");
  assert.deepEqual(owners.sort(), [...Array(4).fill("Bearer owner-a"), "Bearer owner-b"]);
  assert.equal(calls.length, 5);
  assert.equal(calls.filter(([, path]) => path === logs).length, 2);
});

test("status does not echo credential-shaped codes or the connected account's key", async (t) => {
  const routes = { [detail]: latest };
  gateway(t, routes);
  for (const code of ["ghp_0123456789abcdef", "test_credential"]) {
    routes[run] = { ...failed, outcome: { ...failed.outcome, code } };
    const result = await call("status", receipt, "test_credential");
    assert.ok(!JSON.stringify(result).includes(code));
    refused(result, "INVALID_RUN_RESPONSE");
  }
});

test("a rotating provider is resolved once for both reads and log redaction", async (t) => {
  const sent = [];
  gateway(t, {
    [run]: ({ headers }) => { sent.push(headers.Authorization); return failed; },
    [logs]: ({ headers }) => {
      sent.push(headers.Authorization);
      return { ...saved, lines: ["first", headers.Authorization.slice(7)] };
    },
  });
  let resolutions = 0;
  for (const toolset of ["local", "remote"]) {
    const data = success(await call("logs", receipt, undefined, {
      toolset, credentialProvider: async () => `rotating-${++resolutions}`,
    }));
    assert.deepEqual(data.log_lines, ["first", "[redacted]"]);
  }
  assert.equal(resolutions, 2);
  assert.deepEqual(sent, ["Bearer rotating-1", "Bearer rotating-1", "Bearer rotating-2", "Bearer rotating-2"]);
});

test("second GET denied with JSON null cannot become unverified success", async (t) => {
  gateway(t, { [run]: failed, [detail]: () => Response.json(null, { status: 401 }) });
  refused(await call("status"), "NOT_AUTHENTICATED");
});

test("client cancellation during the second GET is not unavailable detail", async (t) => {
  // The SDK drops cancelled responses. Observe the tool result at its call-context seam.
  const { runInCallContext } = await import("../dist/utils/public-api.js");
  const { readReceipt } = await import("../dist/utils/run-receipt.js");
  const controller = new AbortController();
  const calls = gateway(t, { [run]: failed, [detail]: () => { controller.abort(); return latest; } });
  const result = await runInCallContext({
    credentials: async () => "local-test", signal: controller.signal, transport: "stdio", clientInfo: () => undefined,
  }, () => readReceipt(receipt));
  assert.deepEqual(calls, [["GET", run, "error"], ["GET", detail, "error"]]);
  refused(result, "CALL_ENDED");
});

test("a conflicting build id must not disclose saved lines", async (t) => {
  gateway(t, { [run]: failed, [logs]: { ...saved, id: B, lines: ["first", "B_LOG"] } });
  const result = await call("logs");
  assert.doesNotMatch(JSON.stringify(result), /B_LOG/);
  refused(result, "INVALID_RUN_RESPONSE");
});

test("a lone key marker broken at any position hides the key", async (t) => {
  const body = "DUMMY_SENTINEL";
  const diagnostic = "compiler: missing module utils";
  const routes = { [run]: failed };
  gateway(t, routes);
  const shown = [];
  for (const type of ["", "RSA ", "OPENSSH "]) {
    for (const side of ["BEGIN", "END"]) {
      const marker = `-----${side} ${type}PRIVATE KEY-----`;
      for (let at = 1; at < marker.length; at++) {
        const parts = [marker.slice(0, at), marker.slice(at)];
        const lines = side === "BEGIN" ? [diagnostic, ...parts, body] : [body, ...parts, diagnostic];
        routes[logs] = { ...savedPartial, lines, count: lines.length };
        const { data } = (await call("logs", { ...receipt, limit: 20 })).structuredContent;
        if (data.log_lines.join().includes(body)) shown.push(parts);
        assert.ok(data.log_lines.includes(diagnostic));
      }
    }
  }
  assert.deepEqual(shown, []);
});

for (const toolset of ["local", "remote"]) {
  const options = { toolset, credentialProvider: async () => "local-test" };
  const fragmentBody = "DUMMY_SENTINEL";
  const diagnostic = "compiler: missing module utils";
  for (const [name, lines] of [
    ["split-open", ["-----BEGIN PRI", "VATE KEY-----", fragmentBody]],
    ["short-end", [fragmentBody, "-----END PRIVATE KEY--"]],
    ["split-end", [fragmentBody, "-----END PRI", "VATE KEY-----", diagnostic]],
    ["printable-SGR", [diagnostic, "-----BEGIN PRI[38:2::255:0:0mVATE[0m KEY-----", fragmentBody]],
    ["split-SGR-open", [diagnostic, "-----BEGIN PRI\x1b[38:2::25", "5:0:0mVATE KEY-----", fragmentBody]],
    ["split-SGR-end", [fragmentBody, "-----END PRI\x1b", "[38:5:196mVATE KEY-----", diagnostic]],
    ["split-printable-SGR", [fragmentBody, "-----END PRI[3", "1mVATE KEY-----", diagnostic]],
    ["split-pair", [diagnostic, "-----BEGIN RSA PRI", "VATE KEY--", fragmentBody, "-----END RSA PRI[31mVATE KEY--", diagnostic]],
  ]) {
    test(`${toolset}: ${name} fragment hides the marked body`, async (t) => {
      const calls = gateway(t, { [run]: failed, [logs]: { ...savedPartial, lines, count: lines.length } });
      for (const limit of [1, 20]) {
        const result = await call("logs", { ...receipt, limit }, undefined, options);
        for (const channel of [result.content[0].text, JSON.stringify(result.structuredContent)]) {
          assert.ok(!channel.includes(fragmentBody), "fragment exposed synthetic body");
        }
        const data = success(result);
        assert.equal(data.complete, false);
        assert.ok(data.log_lines.length <= limit);
        if (limit === 20) assert.deepEqual(data.log_lines.filter(line => line === diagnostic), lines.filter(line => line === diagnostic));
        assert.deepEqual(calls.splice(0), [["GET", run, "error"], ["GET", logs, "error"]]);
      }
    });
  }
  test(`${toolset}: ordinary build text remains intact`, async (t) => {
    const lines = ["-----BEGIN TEST-----", "array[31m: expected value", "-----END TEST-----", diagnostic];
    gateway(t, { [run]: failed, [logs]: { ...saved, lines, count: lines.length } });
    const data = success(await call("logs", receipt, undefined, options));
    assert.deepEqual(data.log_lines, lines);
    assert.equal(data.complete, true);
  });
  for (const marker of ["opening", "closing"]) {
    test(`${toolset}: colon SGR inside the ${marker}-only marker cannot expose the saved body`, async (t) => {
      const body = "SYNTHETIC_BODY_SENTINEL";
      const diagnostic = "src:12:8: compiler failed";
      const lines = marker === "opening"
        ? [diagnostic, "-----BEGIN PRI\x1b[38:2::255:0:0mVATE KEY-----", body]
        : [body, "-----END PRI\x1b[38:5:196mVATE KEY-----", diagnostic];
      const calls = gateway(t, { [run]: failed, [logs]: { ...savedPartial, lines, count: lines.length } });
      for (const limit of [marker === "opening" ? 1 : 3, 2]) {
        const result = await call("logs", { ...receipt, limit }, undefined, options);
        for (const channel of [result.content[0].text, JSON.stringify(result.structuredContent)]) {
          assert.ok(!channel.includes(body), "colored marker leaked synthetic body");
        }
        const data = success(result);
        assert.equal(data.complete, false);
        assert.ok(data.log_lines.length <= limit);
        if (limit > 1) assert.ok(data.log_lines.includes(diagnostic));
        assert.deepEqual(calls.splice(0), [["GET", run, "error"], ["GET", logs, "error"]]);
      }
    });
  }
  test(`${toolset}: redact multiline blocks before selecting the saved tail`, async (t) => {
    const routes = { [run]: failed };
    const calls = gateway(t, routes);
    const open = "-----BEGIN \x1b[31mPRIVATE\x1b[0m KEY-----";
    const close = "-----END PRIVATE KEY-----";
    const body = "SYNTHETIC_BODY_SENTINEL";
    const diagnostic = "\x1b[32mcompiler failed\x1b[0m";
    for (const [metadata, lines, limit] of [
      [saved, [open, body, close, diagnostic], 3],
      [savedPartial, [open, body], 1],
      [savedPartial, [body, close, diagnostic], 3],
      [saved, [open, ...Array(25).fill(body), close, diagnostic], 100],
    ]) {
      routes[logs] = { ...metadata, lines, count: lines.length };
      const result = await call("logs", { ...receipt, limit }, undefined, options);
      for (const channel of [result.content[0].text, JSON.stringify(result.structuredContent)]) {
        assert.ok(!channel.includes(body), "multiline body reached the client");
      }
      const data = success(result);
      assert.equal(data.complete, false);
      assert.ok(data.log_lines.length <= Math.min(limit, 20));
      if (lines.includes(diagnostic)) assert.equal(data.log_lines.at(-1), "compiler failed");
      assert.deepEqual(calls.splice(0), [["GET", run, "error"], ["GET", logs, "error"]]);
    }
  });

  test(`${toolset}: conflicting run aliases stop before any further read`, async (t) => {
    const routes = { [logs]: { ...saved, lines: ["compiler B"], count: 1 }, [detail]: latest };
    const calls = gateway(t, routes);
    for (const aliases of [{ runId: B }, { deploymentId: B }, { runId: A, deploymentId: B }]) {
      routes[run] = { ...failed, ...aliases };
      for (const tool of ["logs", "status"]) {
        const result = await call(tool, receipt, undefined, options);
        assert.deepEqual(calls.splice(0), [["GET", run, "error"]]);
        assert.doesNotMatch(JSON.stringify(result), /compiler B/);
        refused(result, "RUN_MISMATCH");
      }
    }
  });

  test(`${toolset}: a saved deploymentId must agree with the receipt`, async (t) => {
    const routes = { [run]: { ...failed, runId: A, deploymentId: D } };
    const calls = gateway(t, routes);
    for (const aliases of [{ deploymentId: B }, { ...receipt, id: D, deploymentId: B }]) {
      routes[logs] = { ...saved, ...aliases, lines: ["compiler B"], count: 1 };
      const result = await call("logs", receipt, undefined, options);
      assert.deepEqual(calls.splice(0), [["GET", run, "error"], ["GET", logs, "error"]]);
      assert.ok(!JSON.stringify(result).includes("compiler B"), "exposed another deployment's output");
      refused(result, "INVALID_RUN_RESPONSE");
    }
  });

  test(`${toolset}: contradictory saved completeness is not evidence`, async (t) => {
    const routes = { [run]: failed };
    const calls = gateway(t, routes);
    for (const metadata of [
      { warning_code: "logs_incomplete" }, { retryable: true }, { complete: undefined }, { complete: "true" },
      { complete: false }, { complete: false, warning_code: "logs_incomplete" },
      { complete: false, warning_code: "logs_incomplete", retryable: true },
      { complete: false, warning_code: "unknown", retryable: false },
    ]) {
      routes[logs] = { ...saved, ...metadata };
      const result = await call("logs", receipt, undefined, options);
      assert.deepEqual(calls.splice(0), [["GET", run, "error"], ["GET", logs, "error"]]);
      refused(result, "INVALID_RUN_RESPONSE");
    }
  });

  test(`${toolset}: contradictory saved build provenance never exposes another attempt`, async (t) => {
    const routes = { [run]: failed };
    const calls = gateway(t, routes);
    const read = () => call("logs", receipt, undefined, options);
    for (const provenance of [
      { attempt: "earlier", source_run_id: B }, { attempt: "earlier" }, { source_run_id: B },
      { sourceRunId: B }, { run_id: B }, { runId: B }, { run_id: A, runId: B }, { runId: A, run_id: B },
      { ...receipt, id: D, runId: A, source_run_id: B },
    ]) {
      routes[logs] = { ...saved, ...provenance, lines: ["compiler B"], count: 1, observed_at: null };
      const result = await read();
      assert.deepEqual(calls.splice(0), [["GET", run, "error"], ["GET", logs, "error"]]);
      assert.ok(!JSON.stringify(result).includes("compiler B"), "exposed another attempt's output");
      assert.ok(!JSON.stringify(result).includes(B));
      refused(result, "INVALID_RUN_RESPONSE");
    }
    routes[logs] = { ...savedPartial, ...receipt };
    const partial = success(await read());
    assert.equal(partial.complete, false);
    assert.equal(partial.log_lines[0], "first");
    assert.deepEqual(calls, [["GET", run, "error"], ["GET", logs, "error"]]);
  });
}
