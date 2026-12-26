import { isDeepStrictEqual } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";

const realClock = { now: () => performance.now(), sleep: (ms, signal) => sleep(ms, undefined, { signal }) };
const uuid = value => typeof value === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(value);
const text = value => typeof value === "string" && value.trim() !== "" && value.trim() === value;
const amount = value => Number.isFinite(value) && value >= 0;
const noFailure = ({ outcome }) => outcome == null || outcome.classification === "succeeded";

function requireProof(condition) {
  if (!condition) throw new Error("Unproven");
}

// Each operation has its own abort signal. Race even adapters that ignore abort.
function budget(clock, duration) {
  const end = clock.now() + duration;
  return async (fn, limit = 30_000) => {
    const start = clock.now();
    const timeout = Math.floor(Math.min(limit, end - start));
    requireProof(timeout > 0);
    const controller = new AbortController();
    let timer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => { reject(new Error("Deadline")); controller.abort(); }, timeout);
    });
    try {
      const result = await Promise.race([fn(controller.signal, timeout), expired]);
      requireProof(clock.now() < start + timeout);
      return result;
    } finally {
      clearTimeout(timer);
    }
  };
}

function question({ data, message }, app, permission) {
  requireProof(data.confirmation_required === true && data.sent === false && data.app_name === app &&
    data.live === false && data.file_permission === permission && !message.includes("confirm_replace") &&
    Object.keys(data).every(key => ["confirmation_required", "sent", "app_name", "live", "file_permission", "price"].includes(key)));
  const p = data.price;
  requireProof(text(p.smallest_plan) && text(p.largest_plan) && amount(p.app_monthly_max_usd) &&
    amount(p.largest_plan_monthly_max_usd) && p.largest_plan_monthly_max_usd >= p.app_monthly_max_usd &&
    amount(p.static_site_monthly_usd) && Number.isSafeInteger(p.database_storage.gb) &&
    p.database_storage.gb > 0 && amount(p.database_storage.monthly_usd) && p.database_storage.monthly_usd > 0);
  return { permission, message, price: p };
}

function sourceCopy(view, bound, previous) {
  // Identity authorizes cleanup even for a failed run. It never proves success.
  const [row] = view.deployments, [repo] = view.repositories;
  requireProof(bound && view.deployments.length === 1 && view.repositories.length === 1 &&
    row.id === bound.id && row.app_name === bound.app_name && row.run_id === bound.run_id &&
    ["deploying", "live", "failed"].includes(row.status) && row.source.type === "repository" &&
    Number.isSafeInteger(repo.id) && repo.id > 0 && repo.created_by === "deploy_key" && repo.private === true &&
    text(repo.name) && /^[0-9a-f]{16}-/.test(repo.name) && repo.name.slice(17) === bound.app_name &&
    text(repo.full_name) && /^[\w-]+\/[^/]+$/.test(repo.full_name) && repo.full_name.endsWith(`/${repo.name}`) &&
    (!previous || (previous.id === repo.id && previous.full_name === repo.full_name)));
  // Create sends the bare URL; the gateway can serve its clone spelling.
  const bare = `https://github.com/${repo.full_name}`;
  requireProof(row.source.repository_url === bare || row.source.repository_url === `${bare}.git`);
  return { name: repo.name, id: repo.id, full_name: repo.full_name };
}

async function verifyRemoval({ bound, copy, data, status, inventory, probe, marker, pause }) {
  requireProof(data.deployment === bound.id && uuid(data.run_id) && data.run_id !== bound.run_id &&
    data.run_id !== bound.id && ["deleting", "deleted"].includes(data.public_status) &&
    data.deleted === (data.public_status === "deleted") && noFailure(data) &&
    data.source_copy === "deletion_queued" && data.found !== false);
  let absent = false;
  let deleted = data.deleted;
  for (;;) {
    const d = await status(data.run_id);
    requireProof(d.status === "deleted" || (!deleted && d.status === "deleting"));
    const view = await inventory();
    requireProof(view.deployments.length <= 1 && view.deployments.every(row =>
      row.id === bound.id && row.app_name === bound.app_name && row.run_id === data.run_id &&
      (row.status === "deleted" || (d.status === "deleting" && row.status === "deleting")) && noFailure(row)));
    deleted = d.status === "deleted" || view.deployments[0]?.status === "deleted";
    requireProof(view.repositories.length <= (absent ? 0 : 1) && view.repositories.every(repo =>
      repo.id === copy.id && repo.full_name === copy.full_name && repo.name === copy.name &&
      repo.private === true && repo.created_by === "deploy_key"));
    absent = !view.repositories.length;
    if (d.status === "deleted" && d.billing?.state === "stopped" && !d.url && absent) {
      requireProof(view.deployments.every(row => !("billing" in row) || row.billing?.state === "stopped"));
      const retired = await probe();
      if ([404, 410].includes(retired.status) && !retired.body.includes(marker)) return;
    }
    await pause();
  }
}

/**
 * Operator interface (no CLI, install, credentials, receipt or implicit authorization).
 * Supply a fresh connected SDK client without elicitation, expected {version,sha256}
 * from release custody, and folder {app,path,marker}: a unique isolated static
 * index.html containing just that fresh marker (at least 16 characters). Use
 * r1- plus 12–32 random lowercase letters/digits as app and absolute path basename.
 * Reserve two empty synthetic owners
 * exclusively through cleanup/recovery. Run serially. All adapters must honor signal.
 *
 * attest(client,folder,signal): independently verify launched bytes, identities and
 * immutable fixture; return {version,sha256,owner,other,synthetic,stdio,noDialog,isolated}.
 * inventory(signal): authenticated public reads, never cached or inferred from MCP;
 * {owner,exclusive,authoritative,fresh,complete,consistent,truncated,repositories,
 * deployments}. Flags cover both lists including replica agreement. Normalize durable
 * id, app_name, run_id, status and source from owner detail; preserve outcome
 * and billing when served. Include deleted rows
 * if returned. Reject unverified freshness, alias collisions and partial pages.
 * consent({permission,message,price},signal): explicit true for these exact terms.
 * probe(url,fetchOptions): independent GET -> {fresh,url,redirected,status,body};
 * attest freshness separately from HTTP success. crossCheck({name,id},signal):
 * authorized other-owner denial check -> {owner,name,id,reference,response},
 * each refusal {status,body} with full JSON, reference from a known forbidden control.
 * Keep identifiers privately in the operator session for recovery. On recoveryRequired
 * reconcile manually, including late effects; never rerun to guess what happened.
 */
export async function runJourney(options) {
  let stage = "preflight", failure, pending = false, bound, copy, conflict = false;
  let wait, inventory, tool, probe, status, pause;
  const { client, folder, expected, clock = realClock } = options ?? {};
  try {
    wait = budget(clock, 600_000);
    const { app, path, marker } = folder;
    requireProof(text(app) && /^r1-[a-z0-9]{12,32}$/.test(app) && text(path) &&
      path.startsWith("/") && !path.includes("\0") && !path.split("/").includes("..") &&
      path.endsWith(`/${app}`) && text(marker) && marker.length >= 16);
    requireProof(typeof clock.sleep === "function" && typeof client.callTool === "function" &&
      text(expected.version) && /^\d+\.\d+\.\d+$/.test(expected.version) &&
      text(expected.sha256) && /^[a-f0-9]{64}$/.test(expected.sha256) &&
      ["attest", "inventory", "consent", "probe", "crossCheck"].every(k => typeof options[k] === "function"));
    const evidence = await wait(signal => options.attest(client, { app, path, marker }, signal));
    const { owner, other } = evidence;
    const server = await wait(() => client.getServerVersion());
    requireProof(server.name === "varity" && server.version === expected.version &&
      evidence.version === expected.version && evidence.sha256 === expected.sha256 &&
      evidence.synthetic === true && evidence.stdio === true && evidence.isolated === true &&
      evidence.noDialog === true && text(owner) && text(other) && owner.toLowerCase() !== other.toLowerCase());

    const url = `https://varity.app/${app}/`;
    probe = async () => {
      const result = await wait(signal => options.probe(url, { method: "GET", redirect: "manual", cache: "no-store", signal }));
      requireProof(result.fresh === true && result.url === url && result.redirected === false && typeof result.body === "string");
      return result;
    };
    pause = async () => {
      const before = clock.now();
      await wait(signal => clock.sleep(5_000, signal));
      requireProof(clock.now() > before);
    };
    inventory = async () => {
      const view = await wait(signal => options.inventory(signal));
      requireProof(view.owner === owner && view.authoritative === true && view.fresh === true &&
        view.complete === true && view.exclusive === true && view.consistent === true && view.truncated === false &&
        Array.isArray(view.deployments) && Array.isArray(view.repositories));
      return view;
    };
    const empty = async () => {
      const view = await inventory();
      requireProof(!view.deployments.length && !view.repositories.length);
    };
    tool = async (name, args) => {
      // Allow the folder tool's own 230s hard deadline to expire first.
      const limit = name === "varity_deploy" ? 240_000 : 90_000;
      const result = await wait((signal, timeout) =>
        client.callTool({ name, arguments: args }, undefined, { signal, timeout }), limit);
      requireProof((result.isError === undefined || result.isError === false) && Array.isArray(result.content) &&
        result.content.length === 1 && result.content[0].type === "text" && typeof result.content[0].text === "string");
      const body = JSON.parse(result.content[0].text);
      requireProof(result.structuredContent === undefined || isDeepStrictEqual(result.structuredContent, body));
      requireProof(body.success === true && !("error" in body) && text(body.message) &&
        body.data && typeof body.data === "object" && !Array.isArray(body.data));
      return body;
    };
    status = async runId => {
      const { data } = await tool("varity_deploy_status", { deployment_id: bound.id });
      const d = data.deployment;
      if (d.id !== bound.id || d.appName !== app || d.name !== app || d.run_id !== runId) {
        conflict = true;
        throw new Error("Identity changed");
      }
      requireProof(!("outcome" in data) && !("build_error" in data) && d.status === d.run_status &&
        (d.outcome === null || d.outcome?.classification === "succeeded"));
      return d;
    };

    const deploy = args => {
      // Even a call expected to ask a question can commit or lose its reply.
      pending = true;
      return tool("varity_deploy", args);
    };
    const ask = async (args, permission, priorPrice) => {
      const request = question(await deploy(args), app, permission);
      try {
        if (priorPrice) requireProof(isDeepStrictEqual(priorPrice, request.price));
        requireProof(await wait(signal => options.consent(structuredClone(request), signal), 120_000) === true);
        return request.price;
      } finally {
        // Only a validated sent:false AND fresh absence clear this call.
        await empty();
        pending = false;
      }
    };

    await empty();
    const args = { app_name: app, path, source: "upload" };
    stage = "upload";
    const p = await ask(args, "confirm_upload");
    const agreed = { ...args, confirm: true, confirm_upload: true, agreed_monthly_max_usd: p.largest_plan_monthly_max_usd,
      agreed_smallest_plan_usd: p.app_monthly_max_usd, agreed_static_site_usd: p.static_site_monthly_usd };
    stage = "retention";
    await ask(agreed, "confirm_private_copy", p);
    stage = "create";
    const { data } = await deploy({ ...agreed, confirm_private_copy: true });
    requireProof(data.accepted === true && data.app_name === app && uuid(data.id) && uuid(data.run_id) &&
      data.id !== data.run_id && data.source === "varity_private_repository" &&
      !("update" in data) && !("confirmation_required" in data));
    bound = data;
    stage = "binding";
    const created = await inventory();
    copy = sourceCopy(created, bound);
    const [row] = created.deployments;
    requireProof(noFailure(row) && (row.status === "live" ||
      (row.status === "deploying" && data.public_status === "deploying")));
    requireProof(isDeepStrictEqual(p, data.price) && ["deploying", "live"].includes(data.public_status) &&
      noFailure(data) &&
      data.saved_files === 1 && data.left_out_count === 0 && isDeepStrictEqual(data.secret_files_not_saved, []));
    stage = "live";
    for (;;) {
      const d = await status(bound.run_id);
      if (d.status === "live") {
        requireProof(d.url === url && d.no_active_release !== true && d.outcome?.classification === "succeeded");
        break;
      }
      requireProof(row.status === "deploying" && d.status === "deploying");
      await pause();
    }
    stage = "marker";
    const live = await probe();
    requireProof(live.status === 200 && live.body === marker);
    stage = "isolation";
    const denial = await wait(signal => options.crossCheck({ name: copy.name, id: copy.id }, signal));
    requireProof(denial.owner === other && denial.name === copy.name && denial.id === copy.id &&
      denial.response.status === 403 && denial.response.body.code === "repo_authority_required" &&
      isDeepStrictEqual(denial.reference, denial.response));
  } catch {
    failure = stage;
  } finally {
    if (pending) {
      let deleteAttempted = false;
      try {
        wait = budget(clock, 240_000);
        const view = await inventory(); // even a lost create can leave an orphan
        requireProof(!conflict && bound && copy);
        sourceCopy(view, bound, copy);
        const [row] = view.deployments;
        if (row.status !== "live" || !noFailure(row)) failure ??= "live";
        deleteAttempted = true;
        const { data } = await tool("varity_delete_deployment", { deployment_id: bound.id });
        await verifyRemoval({ bound, copy, data, status, inventory, probe, marker: folder.marker, pause });
        pending = false;
      } catch {
        failure ??= "cleanup";
        if (deleteAttempted) await inventory().catch(() => {}); // observation only, never clear recovery
      }
    }
  }
  return { ok: !failure, recoveryRequired: pending, ...(failure && { stage: failure }) };
}
