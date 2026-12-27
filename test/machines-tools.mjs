/**
 * `varity_machines_*` are a thin sequence over the gateway machine contract
 * (varity-gateway services/machine-public.ts): create quotes first and sends
 * the quote token with an Idempotency-Key; delete reports billing stopped
 * only when the machine read says so, and an unread state stays unobserved.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

process.env["VARITY_GATEWAY_URL"] = "https://gw.test";
process.env["VARITY_DEPLOY_KEY"] = "api-key";

const { quoteAndCreateMachine, deleteAndConfirmMachine, registerMachinesTools } = await import(
  "../dist/tools/machines.js"
);

const MACHINE_ID = "0b0c7a8e-4d4f-4b6a-9e53-3f1a2b3c4d5e";
const PROFILE = "mp-0123456789abcdef01234567";
const OS_IMAGE = "os-ubuntu-24-04-0123456789ab";

function stubSequence(responses) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const [status, payload] = responses[Math.min(calls.length - 1, responses.length - 1)];
    return { ok: status >= 200 && status < 300, status, json: async () => payload };
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const payload = (response) => JSON.parse(response.content[0].text);
const noSleep = async () => {};
/** The GPU catalog as the gateway serves it; a profile without limits sells no additional storage. */
const gpuCatalog = (limits) => [200, {
  execution_class: "virtual_machine",
  profiles: [{ profile_id: PROFILE, ...(limits === undefined ? {} : { additional_storage_limits: limits }) }],
}];
const LIMITS = { min_gb: 20, max_gb: 2000, step_gb: 20 };

test("create quotes, then posts the quote token with an idempotency key", async () => {
  const stub = stubSequence([
    [200, { quote_token: "aq1.token-abcdefgh", hourly_usd: 0.05, authorization_usd: 5, valid_until: "2026-09-25T20:00:00Z" }],
    [202, { replayed: false, machine_id: MACHINE_ID, operation: { status: "accepted" } }],
  ]);
  try {
    const out = payload(await quoteAndCreateMachine({
      name: "dev-box", profile_id: PROFILE, os_image: OS_IMAGE,
      ssh_public_key: "ssh-ed25519 AAAA user@host", idempotency_key: "retry-key-1",
    }));
    assert.equal(stub.calls[0].url, "https://gw.test/api/pricing/machine-quote");
    assert.deepEqual(stub.calls[0].body, { profile_id: PROFILE, execution_class: "cpu_virtual_machine", os_image: OS_IMAGE });
    assert.equal(stub.calls[1].url, "https://gw.test/api/machines");
    assert.equal(stub.calls[1].init.method, "POST");
    assert.equal(stub.calls[1].init.headers["Idempotency-Key"], "retry-key-1");
    assert.deepEqual(stub.calls[1].body, {
      name: "dev-box", profile_id: PROFILE, execution_class: "cpu_virtual_machine", os_image: OS_IMAGE,
      ssh_public_key: "ssh-ed25519 AAAA user@host", accelerator_quote_token: "aq1.token-abcdefgh",
    });
    assert.equal(out.success, true);
    assert.equal(out.data.machine_id, MACHINE_ID);
    assert.equal(out.data.quote.hourly_usd, 0.05);
  } finally {
    stub.restore();
  }
});

test("create without a caller key still sends a contract-valid Idempotency-Key", async () => {
  const stub = stubSequence([
    [200, { quote_token: "aq1.token-abcdefgh" }],
    [202, { replayed: false, machine_id: MACHINE_ID, operation: {} }],
  ]);
  try {
    await quoteAndCreateMachine({ name: "vm", profile_id: PROFILE, os_image: OS_IMAGE, ssh_public_key: "ssh-ed25519 AAAA" });
    assert.match(stub.calls[1].init.headers["Idempotency-Key"], /^[A-Za-z0-9._:-]{8,128}$/);
  } finally {
    stub.restore();
  }
});

test("create input schema refuses a private key before any request", () => {
  const configs = {};
  registerMachinesTools({ registerTool: (name, config) => { configs[name] = config; } });
  assert.deepEqual(Object.keys(configs).sort(), ["varity_machines_create", "varity_machines_delete", "varity_machines_list"]);
  const key = configs.varity_machines_create.inputSchema.ssh_public_key;
  assert.equal(key.safeParse("-----BEGIN OPENSSH PRIVATE KEY-----\nabc").success, false); // pragma: allowlist secret (header-only fixture, no key body)
  assert.equal(key.safeParse("ssh-ed25519 AAAA user@host").success, true);
});

test("delete polls the machine read until billing.state is stopped, within the operation deadline", async () => {
  const stub = stubSequence([
    [202, { replayed: false, machine_id: MACHINE_ID, operation: { execution_deadline_at: "2999-01-01T00:00:00Z" } }],
    [200, { machine_id: MACHINE_ID, billing: { state: "active" } }],
    [200, { machine_id: MACHINE_ID, billing: { state: "stopped" } }],
  ]);
  try {
    const out = payload(await deleteAndConfirmMachine(MACHINE_ID, "del-key-1", { sleep: noSleep }));
    assert.equal(stub.calls[0].init.method, "DELETE");
    assert.equal(stub.calls[0].url, `https://gw.test/api/machines/${MACHINE_ID}`);
    assert.equal(stub.calls[0].init.headers["Idempotency-Key"], "del-key-1");
    assert.equal(stub.calls.length, 3);
    assert.equal(out.data.billing_state, "stopped");
    assert.equal(out.data.billing_stopped, true);
  } finally {
    stub.restore();
  }
});

test("delete never claims billing stopped when the read is unavailable", async () => {
  const stub = stubSequence([
    [202, { replayed: false, machine_id: MACHINE_ID, operation: {} }],
    [503, { code: "machine_read_unavailable" }],
  ]);
  try {
    const out = payload(await deleteAndConfirmMachine(MACHINE_ID, undefined, { sleep: noSleep }));
    assert.equal(out.data.billing_state, null);
    assert.equal(out.data.billing_stopped, false);
    assert.match(out.message, /not confirmed.*unobserved/);
  } finally {
    stub.restore();
  }
});

test("delete stops polling at the operation's execution_deadline_at and reports unconfirmed", async () => {
  const stub = stubSequence([
    [202, { replayed: false, machine_id: MACHINE_ID, operation: { execution_deadline_at: "2026-09-25T15:10:00Z" } }],
    [200, { machine_id: MACHINE_ID, billing: { state: "active" } }],
  ]);
  let clock = Date.parse("2026-09-25T15:09:50Z");
  const sleep = async (ms) => { clock += ms; };
  try {
    const out = payload(await deleteAndConfirmMachine(MACHINE_ID, undefined, { sleep, now: () => clock }));
    assert.equal(stub.calls.length, 3); // DELETE, read at 15:09:50, read at 15:10:00 (deadline)
    assert.equal(out.data.billing_state, "active");
    assert.equal(out.data.billing_stopped, false);
    assert.match(out.message, /not confirmed/);
  } finally {
    stub.restore();
  }
});

test("include_stopped with a limit keeps a running machine ahead of a stopped one served before it", async () => {
  const handlers = {};
  registerMachinesTools({ registerTool: (name, _config, handler) => { handlers[name] = handler; } });
  const stopped = `${MACHINE_ID.slice(0, -1)}1`;
  const running = `${MACHINE_ID.slice(0, -1)}2`;
  const stub = stubSequence([[
    200,
    {
      machines: [
        { machine_id: stopped, name: "old-box", billing: { state: "stopped" } },
        { machine_id: running, name: "live-box", billing: { state: "active" } },
      ],
      inventory_status: "complete",
    },
  ]]);
  try {
    const out = payload(await handlers.varity_machines_list({ include_stopped: true, limit: 1 }));
    assert.equal(out.success, true);
    assert.equal(out.data.machines.length, 1);
    assert.match(out.data.machines[0], new RegExp(`live-box \\(${running}\\): billing active`));
    assert.match(out.message, /1 of 2 machine\(s\) listed\./);
  } finally {
    stub.restore();
  }
});

test("gpu: true lists GPU VM profiles and creates a GPU virtual machine (never containers or bare metal)", async () => {
  const handlers = {};
  registerMachinesTools({ registerTool: (name, _config, handler) => { handlers[name] = handler; } });
  const list = stubSequence([
    [200, { machines: [], inventory_status: "complete" }],
    [200, { execution_class: "virtual_machine", profiles: [] }],
  ]);
  try {
    const out = payload(await handlers.varity_machines_list({ include_profiles: true, gpu: true }));
    assert.equal(out.success, true);
    assert.equal(list.calls[1].url, "https://gw.test/api/deployment-profiles?workload=gpu&execution_class=virtual_machine");
  } finally {
    list.restore();
  }
  const cpu = stubSequence([
    [200, { machines: [], inventory_status: "complete" }],
    [200, { execution_class: "cpu_virtual_machine", profiles: [] }],
  ]);
  try {
    await handlers.varity_machines_list({ include_profiles: true });
    assert.equal(cpu.calls[1].url, "https://gw.test/api/deployment-profiles?workload=cpu&execution_class=cpu_virtual_machine");
  } finally {
    cpu.restore();
  }
  const create = stubSequence([
    [200, { quote_token: "aq1.token-abcdefgh", hourly_usd: 0.25 }],
    [202, { replayed: false, machine_id: MACHINE_ID, operation: { status: "accepted" } }],
  ]);
  try {
    await quoteAndCreateMachine({ name: "gpu-box", profile_id: PROFILE, os_image: OS_IMAGE, ssh_public_key: "ssh-ed25519 AAAA", gpu: true });
    assert.deepEqual(create.calls[0].body, { profile_id: PROFILE, execution_class: "virtual_machine", os_image: OS_IMAGE });
    assert.equal(create.calls[1].body.execution_class, "virtual_machine");
  } finally {
    create.restore();
  }
});

test("gpu: true with additional_storage_gb quotes and creates a GPU VM volume, echoing the rounded size and note", async () => {
  const stub = stubSequence([
    gpuCatalog(LIMITS),
    [200, {
      quote_token: "aq1.token-abcdefgh", hourly_usd: 1.25, authorization_usd: 5,
      additional_storage_gb: 60, additional_storage_note: "Rounded up to 60 GB, the offer's volume step.",
    }],
    [202, { replayed: false, machine_id: MACHINE_ID, additional_storage_gb: 60, operation: { status: "accepted" } }],
  ]);
  try {
    const out = payload(await quoteAndCreateMachine({
      name: "gpu-box", profile_id: PROFILE, os_image: OS_IMAGE, ssh_public_key: "ssh-ed25519 AAAA", gpu: true, additional_storage_gb: 50,
    }));
    assert.equal(out.success, true);
    assert.equal(stub.calls[0].url, "https://gw.test/api/deployment-profiles?workload=gpu&execution_class=virtual_machine");
    assert.deepEqual(stub.calls[1].body, {
      profile_id: PROFILE, execution_class: "virtual_machine", os_image: OS_IMAGE, additional_storage_gb: 50,
    });
    assert.equal(stub.calls[2].body.additional_storage_gb, 50);
    assert.equal(stub.calls[2].body.execution_class, "virtual_machine");
    assert.equal(out.data.quote.additional_storage_gb, 60);
    assert.equal(out.data.quote.additional_storage_note, "Rounded up to 60 GB, the offer's volume step.");
    assert.match(out.message, /60 GB of additional storage/);
    assert.match(out.message, /Rounded up to 60 GB, the offer's volume step\./);
  } finally {
    stub.restore();
  }
});

test("a GPU VM volume the quote does not round carries the size and no note", async () => {
  const stub = stubSequence([
    gpuCatalog(LIMITS),
    [200, { quote_token: "aq1.token-abcdefgh", hourly_usd: 1.25, additional_storage_gb: 100 }],
    [202, { replayed: false, machine_id: MACHINE_ID, operation: {} }],
  ]);
  try {
    const out = payload(await quoteAndCreateMachine({
      name: "gpu-box", profile_id: PROFILE, os_image: OS_IMAGE, ssh_public_key: "ssh-ed25519 AAAA", gpu: true, additional_storage_gb: 100,
    }));
    assert.equal(out.data.quote.additional_storage_gb, 100);
    assert.equal(out.data.quote.additional_storage_note, undefined);
    assert.match(out.message, /100 GB of additional storage/);
    assert.doesNotMatch(out.message, /Rounded up/);
  } finally {
    stub.restore();
  }
});

test("a GPU VM volume is refused before any quote when the profile publishes no limits or the size is outside them", async () => {
  const cases = [
    [undefined, 50, /does not offer additional storage/],
    [{ min_gb: "20", max_gb: 2000, step_gb: 20 }, 50, /does not offer additional storage/],
    [LIMITS, 10, /from 20 to 2000 GB/],
    [LIMITS, 2001, /from 20 to 2000 GB/],
  ];
  for (const [limits, size, message] of cases) {
    const stub = stubSequence([gpuCatalog(limits), [500, {}]]);
    try {
      const out = payload(await quoteAndCreateMachine({
        name: "gpu-box", profile_id: PROFILE, os_image: OS_IMAGE, ssh_public_key: "ssh-ed25519 AAAA", gpu: true, additional_storage_gb: size,
      }));
      assert.equal(out.success, false);
      assert.equal(out.error.code, "INVALID_INPUT");
      assert.match(out.error.message, message);
      assert.equal(stub.calls.length, 1);
    } finally {
      stub.restore();
    }
  }
});

test("before the yes, a GPU VM volume states its size, its rounding and that it is deleted with the machine", async () => {
  const handlers = {};
  const configs = {};
  const asked = [];
  registerMachinesTools({
    registerTool: (name, config, handler) => { configs[name] = config; handlers[name] = handler; },
    server: {
      getClientCapabilities: () => ({ elicitation: { form: {} } }),
      elicitInput: async (request) => { asked.push(request.message); return { action: "decline" }; },
    },
  });
  const stub = stubSequence([
    gpuCatalog(LIMITS),
    [200, {
      quote_token: "aq1.token-abcdefgh", hourly_usd: 1.25, authorization_usd: 2.5,
      additional_storage_gb: 60, additional_storage_note: "Rounded up to 60 GB, the offer's volume step.",
    }],
  ]);
  try {
    await handlers.varity_machines_create({
      name: "gpu-box", profile_id: PROFILE, os_image: OS_IMAGE, ssh_public_key: "ssh-ed25519 AAAA", gpu: true, additional_storage_gb: 50,
    });
    assert.equal(stub.calls.length, 2, "nothing is created without a yes");
    assert.equal(asked.length, 1);
    assert.match(asked[0], /including 60 GB of extra storage/);
    assert.match(asked[0], /Rounded up to 60 GB/);
    assert.match(asked[0], /storage is deleted with the machine, also when the supplier ends the machine/);
    const input = configs.varity_machines_create.inputSchema.additional_storage_gb.description;
    assert.match(input, /only where the profile lists additional_storage_limits/);
    assert.match(input, /deleted with the machine/);
  } finally {
    stub.restore();
  }
});

test("gpu: true with additional_storage_gb 0 is refused before any request (a GPU VM volume is at least 1 GB)", async () => {
  const handlers = {};
  registerMachinesTools({ registerTool: (name, _config, handler) => { handlers[name] = handler; } });
  const stub = stubSequence([[500, {}]]);
  try {
    const out = payload(await handlers.varity_machines_create({
      name: "gpu-box", profile_id: PROFILE, os_image: OS_IMAGE, ssh_public_key: "ssh-ed25519 AAAA", gpu: true, additional_storage_gb: 0,
    }));
    assert.equal(out.success, false);
    assert.equal(out.error.code, "INVALID_INPUT");
    assert.equal(stub.calls.length, 0);
  } finally {
    stub.restore();
  }
});

test("the create tool never offers GPU containers or bare metal: no execution_class input, only cpu_virtual_machine or virtual_machine", async () => {
  const configs = {};
  registerMachinesTools({ registerTool: (name, config) => { configs[name] = config; } });
  assert.equal(configs.varity_machines_create.inputSchema.execution_class, undefined);
  const stub = stubSequence([
    [200, { quote_token: "aq1.token-abcdefgh", additional_storage_gb: 20 }],
    [202, { replayed: false, machine_id: MACHINE_ID, operation: {} }],
  ]);
  try {
    await quoteAndCreateMachine({ name: "vm", profile_id: PROFILE, os_image: OS_IMAGE, ssh_public_key: "ssh-ed25519 AAAA", additional_storage_gb: 20 });
    assert.equal(stub.calls[0].body.execution_class, "cpu_virtual_machine");
  } finally {
    stub.restore();
  }
});
