/**
 * Regression test for AK-022: varity_deploy_logs must honestly carry the
 * public API's partial-completeness / freshness signal instead of silently
 * dropping it. The gateway sets `complete: false` (+ `warning_code`,
 * `observed_at`) when a returned log window may be missing recent lines.
 * getDeploymentLogs must pass those fields through unchanged.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

process.env["VARITY_DEPLOY_KEY"] = "test-key";

// Load the compiled module (built before running this test)
const { getDeploymentLogs } = await import("../dist/utils/public-api.js");

function mockFetch(payload) {
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => payload,
  });
  return () => { globalThis.fetch = original; };
}

test("partial window: complete/observed_at/warning_code pass through", async () => {
  const restore = mockFetch({
    lines: [{ message: "hello" }],
    count: 1,
    complete: false,
    observed_at: "2026-07-22T00:00:00Z",
    warning_code: "logs_incomplete",
  });
  try {
    const data = await getDeploymentLogs("deploy-1", 100);
    assert.equal(data.complete, false);
    assert.equal(data.observed_at, "2026-07-22T00:00:00Z");
    assert.equal(data.warning_code, "logs_incomplete");
  } finally {
    restore();
  }
});

test("complete window: complete true, no warning_code", async () => {
  const restore = mockFetch({
    lines: [{ message: "hello" }],
    count: 1,
    complete: true,
    observed_at: "2026-07-22T00:00:00Z",
  });
  try {
    const data = await getDeploymentLogs("deploy-1", 100);
    assert.equal(data.complete, true);
    assert.equal(data.warning_code, undefined);
  } finally {
    restore();
  }
});

test("older gateway omitting the fields yields undefined, not a throw", async () => {
  const restore = mockFetch({ lines: [], count: 0 });
  try {
    const data = await getDeploymentLogs("deploy-1", 100);
    assert.equal(data.complete, undefined);
    assert.equal(data.observed_at, undefined);
  } finally {
    restore();
  }
});

test("G3: a bare-string log line is emitted as the string, not double-JSON-quoted", async () => {
  // The failed-build path serves `lines` as bare strings, not {message} objects.
  // JSON.stringify("Error: …") would add a second pair of quotes around it.
  const { registerDeployLogsTool } = await import("../dist/tools/deploy-logs.js");
  let handler;
  registerDeployLogsTool({ registerTool: (_name, _config, fn) => { handler = fn; } });
  const restore = mockFetch({ lines: ["Error: cannot find module express"], count: 1, complete: true });
  try {
    const result = JSON.parse((await handler({ deployment: "my-app", limit: 10 })).content[0].text);
    assert.deepEqual(result.data.log_lines, ["Error: cannot find module express"]);
  } finally {
    restore();
  }
});

test("varity_deploy_logs never turns an unreported window into complete (D8)", async () => {
  const { registerDeployLogsTool } = await import("../dist/tools/deploy-logs.js");
  let handler;
  registerDeployLogsTool({ registerTool: (_name, _config, fn) => { handler = fn; } });
  for (const [served, expected] of [[undefined, false], [false, false], [true, true]]) {
    const restore = mockFetch({ lines: [{ message: "hello" }], count: 1, complete: served });
    try {
      const result = JSON.parse((await handler({ deployment: "my-app", limit: 10 })).content[0].text);
      assert.equal(result.data.complete, expected);
      assert.equal(result.data.deployment, "my-app");
    } finally {
      restore();
    }
  }
});

test("a failed app's saved output is reported as final, never as a window to retry", async () => {
  const { registerDeployLogsTool } = await import("../dist/tools/deploy-logs.js");
  let handler;
  registerDeployLogsTool({ registerTool: (_name, _config, fn) => { handler = fn; } });
  const restore = mockFetch({
    lines: [{ message: "Error: DATABASE_URL is not set" }], count: 1, complete: false,
    source: "runtime_snapshot", log_scope: "latest_restart", warning_code: "logs_incomplete", retryable: false,
  });
  try {
    const result = JSON.parse((await handler({ deployment: "my-app", limit: 10 })).content[0].text);
    assert.deepEqual(result.data.log_lines, ["Error: DATABASE_URL is not set"]);
    assert.equal(result.data.saved_output, true);
    assert.match(result.message, /saved when the app stopped.*latest restart.*do not retry/);
    assert.doesNotMatch(result.message, /retry shortly/);
  } finally {
    restore();
  }
});

test("a failed build's saved error is reported as final, even when partial", async () => {
  const { registerDeployLogsTool } = await import("../dist/tools/deploy-logs.js");
  let handler;
  registerDeployLogsTool({ registerTool: (_name, _config, fn) => { handler = fn; } });
  // The gateway sends no `retryable` on a build error (public-api.ts buildLogBody).
  const restore = mockFetch({
    lines: ["error TS2304: Cannot find name 'foo'"], count: 1, complete: false,
    source: "build", stage: "build", warning_code: "logs_incomplete",
  });
  try {
    const result = JSON.parse((await handler({ deployment: "my-app", limit: 10 })).content[0].text);
    assert.equal(result.data.saved_output, true);
    assert.match(result.message, /the saved build error.*do not retry/);
    assert.doesNotMatch(result.message, /retry shortly/);
  } finally {
    restore();
  }
});
