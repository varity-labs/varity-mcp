/**
 * varity_deployment_metrics hands on the numbers and reasons of
 * GET /api/deployments/{id}/metrics unchanged: null stays null, with its reason.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

process.env.VARITY_GATEWAY_URL = "https://gw.test";
process.env.VARITY_DEPLOY_KEY = "test-key";

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createVarityServer } = await import("../dist/server.js");

const BODY = {
  deployment_id: "0b6f3c8e-1d2a-4c55-9f0e-5a7d2b1c9e40",
  category: "dynamic",
  window: { from: "2026-12-24T02:00:00Z", to: "2026-12-25T02:00:00Z", step_seconds: 400 },
  signals: {
    cpu: { status: "not_measured", reason: "a_reason_from_next_year", allocated_cores: 0.5 },
    memory: { status: "partial", reason: "some_samples_missing", limit_bytes: 1073741824 },
    network: { status: "measured", reason: null },
    storage: { status: "measured", reason: null, used_bytes: 0 },
  },
  totals: { cpu_core_seconds: null, mem_peak_bytes: 73400320, requests: 0 },
  runs: [{ run_id: "r1", cpu_core_seconds: null, status: "not_measured", reason: "a_reason_from_next_year" }],
  series: [
    { t: "2026-12-25T01:46:40Z", cpu_cores: 0.125, status: "measured" },
    { t: "2026-12-25T01:53:20Z", cpu_cores: null, status: "partial" },
  ],
  services: [
    { service: "postgres", cpu: { status: "measured", reason: null, cores_used: 0.2 } },
    {
      service: "redis", observed_at: null,
      cpu: { status: "not_measured", reason: "usage_read_failed", cores_used: null, allocated_cores: 0.25 },
      storage: { status: "not_measured", reason: "storage_timeout", used_bytes: null },
    },
  ],
};

/** One tool call against a stubbed API; returns the parsed result and the URLs asked for. */
async function call(args, body = BODY, status = 200, options = undefined) {
  const urls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return { ok: status < 400, status, json: async () => structuredClone(body) };
  };
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "metrics-test", version: "1" });
  try {
    await createVarityServer(options).connect(serverSide);
    await client.connect(clientSide);
    const result = await client.callTool({ name: "varity_deployment_metrics", arguments: args });
    let out = null;
    try { out = JSON.parse(result.content[0].text); } catch { /* an input the schema refused */ }
    return { isError: result.isError === true, out, urls };
  } finally {
    await client.close();
    globalThis.fetch = original;
  }
}

test("every number and reason is the served one, and null stays null", async () => {
  const { out, urls } = await call({ deployment: "my-app", include_series: true });
  assert.deepEqual(urls, ["https://gw.test/api/deployments/my-app/metrics"]);
  assert.deepEqual(out.data, BODY);
});

test("the message names what was not measured with the served reason, and gives no number for it", async () => {
  const { out } = await call({ deployment: "my-app" });
  for (const part of [
    "cpu: not measured (a_reason_from_next_year)", "memory: partial (some_samples_missing)",
    "redis cpu: not measured (usage_read_failed)", "redis storage: not measured (storage_timeout)",
  ]) assert.ok(out.message.includes(part), `${part} in: ${out.message}`);
  assert.doesNotMatch(out.message, /network|postgres/);
  assert.doesNotMatch(out.message, /\b0\b/);
});

test("without include_series only the newest point is returned, and the answer says so", async () => {
  const { out } = await call({ deployment: "my-app" });
  const { series, ...rest } = BODY;
  assert.deepEqual(out.data, { ...rest, newest_point: series[1] });
  assert.match(out.message, /include_series/);
});

test("the API's windows are offered and sent; another one is refused before any request", async () => {
  for (const window of ["1h", "24h", "48h", "7d", "30d"]) {
    const { urls } = await call({ deployment: "my-app", window });
    assert.deepEqual(urls, [`https://gw.test/api/deployments/my-app/metrics?window=${window}`]);
  }
  const { isError, urls } = await call({ deployment: "my-app", window: "2h" });
  assert.equal(isError, true);
  assert.deepEqual(urls, []);
});

test("an older, empty or newer body is handed on and does not break the tool", async () => {
  const { services: _absent, ...older } = BODY;
  const newer = {
    ...BODY, future: { a: null }, services: [null, "text", { service: "mysql", swap: { status: "unavailable", reason: null } }],
    signals: { ...BODY.signals, disk_speed: { status: "not_measured", reason: "new" }, odd: null },
  };
  for (const body of [older, { ...BODY, services: [] }, newer, { signals: {}, services: null, series: null }]) {
    const { isError, out } = await call({ deployment: "my-app", include_series: true }, body);
    assert.equal(isError, false);
    assert.deepEqual(out.data, body);
  }
  const { out } = await call({ deployment: "my-app" }, newer);
  assert.match(out.message, /disk_speed: not measured \(new\)/);
  assert.match(out.message, /mysql swap: unavailable/);
});

test("an answer without signals is a failed read, not a deployment without numbers", async () => {
  const unreadable = [{}, { ...BODY, signals: null }, { ...BODY, signals: [] }];
  for (const options of [undefined, { toolset: "remote", credentialProvider: async () => "k" }]) {
    for (const body of unreadable) {
      const { isError, out } = await call({ deployment: "my-app" }, body, 200, options);
      assert.equal(isError, true);
      assert.equal(out.error.code, "METRICS_UNAVAILABLE");
      assert.match(out.error.suggestion, /retry/i);
    }
  }
});

test("with no points at all, the message does not promise one", async () => {
  const { out } = await call({ deployment: "my-app" }, { ...BODY, series: [] });
  assert.equal(out.data.newest_point, null);
  assert.match(out.message, /There are no points over time/);
  assert.doesNotMatch(out.message, /include_series/);
});

test("a refusal carries the served code and words, also when this route nests them", async () => {
  const nested = { error: { code: "metrics_unavailable", message: "Usage metrics are temporarily unavailable.", retryable: true } };
  const down = await call({ deployment: "my-app" }, nested, 503);
  assert.equal(down.isError, true);
  assert.equal(down.out.error.code, "metrics_unavailable");
  assert.equal(down.out.error.message, "Usage metrics are temporarily unavailable.");
  assert.match(down.out.error.suggestion, /retry/i);

  const missing = await call({ deployment: "nope" }, { code: "deployment_not_found", message: "Deployment not found." }, 404);
  assert.equal(missing.out.error.code, "deployment_not_found");
  assert.match(missing.out.error.suggestion, /varity_deploy_status/);
});

test("the hosted toolset serves the same answer", async () => {
  const { out } = await call({ deployment: "my-app", include_series: true }, BODY, 200, { toolset: "remote", credentialProvider: async () => "k" });
  assert.deepEqual(out.data, BODY);
});

test("the tool says which numbers the window limits, and that totals and databases are not among them", async () => {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "metrics-test", version: "1" });
  await createVarityServer().connect(serverSide);
  await client.connect(clientSide);
  const tool = (await client.listTools()).tools.find(({ name }) => name === "varity_deployment_metrics");
  await client.close();
  assert.match(tool.description, /GPU/);
  assert.match(tool.description, /bytes, seconds, ms, cores, percent/);
  assert.match(tool.description, /totals add up all measured runs of the app, not only the window; a run that was not measured adds nothing, and databases are left out/);
  assert.match(tool.description, /null means there is no value, never zero/);
  assert.match(tool.description, /runs holds the newest 100, each over its whole life/);
  assert.match(tool.description, /mem_peak_bytes in totals is the highest of any measured run, not a sum/);
  assert.match(tool.description, /database's network counts since that database last started/);
  assert.match(tool.inputSchema.properties.window.description, /limits only the points over time/);
});
