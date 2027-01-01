import { isDeploymentId } from "./exact-deployment.js";
import { currentCredential, receiptGet, VarityPublicApiError, withLookupCredential, type PublicDeployment } from "./public-api.js";
import { stripAnsi } from "./ansi.js";
import { redactPublicText } from "./redact.js";
import { errorResponse, successResponse } from "./responses.js";
import { servingStatus } from "./serving-status.js";

type Receipt = { deployment_id: string; run_id: string };
type Selector = Partial<Receipt> & { deployment?: string; path?: string };
type Row = Record<string, unknown>;

const retry = "Retry with the same deployment_id and run_id.";
const invalid = () => errorResponse("INVALID_RUN_RESPONSE", "Varity could not verify this response.", retry);
const mismatch = () => errorResponse("RUN_MISMATCH", "This response does not match the receipt.", "Check both IDs on the original receipt.");
const signIn = () => errorResponse("NOT_AUTHENTICATED", "Sign-in required.", "Reconnect Varity and retry.");

// Only run and saved-build views: deployment detail has a separate registry id.
function aliasesAgree(row: Row, receipt: Receipt) {
  return ["run_id", "runId"].every(field => !(field in row) || row[field] === receipt.run_id) &&
    ["deployment_id", "deploymentId", "id"].every(field => !(field in row) || row[field] === receipt.deployment_id);
}

export function matchesReceipt(run: Row, receipt: Receipt) {
  return run?.run_id === receipt.run_id && run.deployment_id === receipt.deployment_id && aliasesAgree(run, receipt);
}

function failure(err: unknown, resource: "run" | "logs" = "run") {
  if (err instanceof VarityPublicApiError) {
    if (err.code === "CALL_ENDED") return errorResponse("CALL_ENDED", "The client ended the lookup.", retry);
    if (err.status === 401 || err.code === "NOT_AUTHENTICATED") return signIn();
    if (err.status === 403) return errorResponse("ACCESS_DENIED", "Access denied.", "Check the connected account.");
    if (resource === "logs" && err.status === 404 && err.code === "build_log_not_found") {
      return errorResponse("build_log_not_found", "This run has no saved build error.", "Read its status with the same receipt.");
    }
    if (err.status === 404) return errorResponse("RUN_NOT_FOUND", "Run not found.", "Check the receipt and connected account.");
    if (err.status === 429) return errorResponse("RATE_LIMITED", "Too many requests.", "Wait before retrying.");
    if (err.code === "INVALID_READ") return invalid();
  }
  return resource === "logs" ? errorResponse("LOGS_UNAVAILABLE", "Could not read the saved build error.", retry)
    : errorResponse("RUN_UNAVAILABLE", "Could not read the run.", retry);
}

/** Only public machine tokens, never event text, raw error detail, URLs or release identity. */
function projectAttempt(run: Row, key: string) {
  function token(value: unknown) {
    return typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value) &&
      redactPublicText(value, [key]) === value ? value : null;
  }
  const public_status = run.public_status;
  if (typeof public_status !== "string" || !["deploying", "live", "failed", "deleting", "deleted"].includes(public_status)) return null;
  const progress = run.progress as Row | undefined;
  const stage = token(progress?.stage) ?? token(run.stage);
  if (run.outcome == null) return { public_status, stage, outcome: null };
  const row = run.outcome as Row;
  const classification = token(row.classification);
  const code = token(row.code);
  if (!classification || !code) return null;
  return { public_status, stage, outcome: { classification, code, stage: token(row.stage) } };
}

async function status(receipt: Receipt, attempt: NonNullable<ReturnType<typeof projectAttempt>>) {
  let current = { run_id: null as string | null, serving_status: servingStatus({}) };
  try {
    const { deployment } = await receiptGet<{ deployment: PublicDeployment & { run_id?: unknown } }>("deployment", receipt.deployment_id);
    if (!isDeploymentId(deployment?.id) || (deployment.run_id !== null && !isDeploymentId(deployment.run_id))) return invalid();
    const durable = deployment.operation_deployment_id === undefined ? deployment.id : deployment.operation_deployment_id;
    if (durable !== receipt.deployment_id) return mismatch();
    current = { run_id: deployment.run_id, serving_status: servingStatus(deployment) };
  } catch (err) {
    // The verified attempt stands alone when deployment detail is unavailable.
    const unavailable = err instanceof VarityPublicApiError &&
      (err.status === 404 || err.status === 429 || (err.status ?? 0) >= 500 || (!err.status && err.code === "VARITY_API_UNREACHABLE"));
    if (!unavailable) return failure(err);
  }
  const data = { ...receipt, ...attempt, current };
  return successResponse(data, `Run status: ${attempt.public_status}. Current serving state: ${current.serving_status.state}.`, data);
}

// Gateway buildLogBody: even a partial saved error is final, never retryable.
function validCompleteness(log: Row) {
  if (log.complete === true) return !("warning_code" in log) && (!("retryable" in log) || log.retryable === false);
  return log.complete === false && log.warning_code === "logs_incomplete" && log.retryable === false;
}

// Captures can wrap a delimiter, clip its dashes or remove ESC but leave
// printable SGR parameters. Repair only markers, not the surrounding diagnostics.
const markerSgr = String.raw`(?:\x1b[\r\n]*)?\[[0-9;:\r\n]*m`;
const markerGap = String.raw`(?:[ \t\r\n]|${markerSgr})*`;
const markerWord = (word: string) => [...word].join(markerGap);
const keyMarker = new RegExp(
  `(?:-${markerGap}){2,5}(${markerWord("BEGIN")}|${markerWord("END")})` +
  String.raw`(?:[A-Z \t\r\n]|${markerSgr}){0,64}${markerWord("PRIVATEKEY")}(?:${markerSgr})*-*`, "g"
);

function normalizeKeyMarkers(text: string) {
  return text.replace(keyMarker, (_, direction: string) =>
    `-----${direction.startsWith("B") ? "BEGIN" : "END"} PRIVATE KEY-----`);
}

async function buildLog(receipt: Receipt, limit: number, key: string) {
  let log: Row;
  try {
    log = await receiptGet<Row>("build", receipt.run_id);
  } catch (err) {
    return failure(err, "logs");
  }
  if (log?.source !== "build" || !aliasesAgree(log, receipt) || !validCompleteness(log)) return invalid();
  if ("attempt" in log || "source_run_id" in log || "sourceRunId" in log) return invalid();
  if (!Array.isArray(log.lines) || !log.lines.length || log.count !== log.lines.length ||
      !log.lines.every(line => typeof line === "string" && line.length > 0)) return invalid();
  const observed = log.observed_at;
  if (observed != null && (typeof observed !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(observed)
      || !Number.isFinite(Date.parse(observed)))) return invalid();
  // Keep the opening marker in view even when only the last line was requested.
  const normalized = normalizeKeyMarkers(log.lines.map(stripAnsi).join("\n"));
  const redacted = redactPublicText(normalized, [key]);
  // A partial capture can start inside a block. Nothing before an unmatched end is safe.
  const safe = redacted.replace(/^[\s\S]*-----END [A-Z ]*PRIVATE KEY-----/, "[redacted-private-key]");
  const maximum = Math.min(20, limit);
  const output = safe.split("\n");
  const lines = output.slice(-maximum);
  const complete = log.complete === true && log.lines.length <= maximum && output.length <= maximum &&
    lines.every(line => line.length <= 512);
  const data = { ...receipt, source: "build", log_lines: lines.map(line => line.slice(-512)), complete, observed_at: observed ?? null };
  return successResponse(data, complete ? "Saved build error." : "Partial saved build error.", data);
}

/** Bind the run before reading anything else. Never resolve a name or follow the latest run. */
export async function readReceipt({ deployment_id, run_id, deployment, path }: Selector, logLimit?: number) {
  if (!isDeploymentId(deployment_id) || !isDeploymentId(run_id) || deployment !== undefined || path !== undefined) {
    return errorResponse("INVALID_RECEIPT", "An exact run needs both lowercase UUIDs.", "Pass only deployment_id and run_id from the receipt.");
  }
  if (logLimit !== undefined && (!Number.isSafeInteger(logLimit) || logLimit < 1)) return errorResponse("INVALID_LIMIT", "Use a positive integer limit.");
  try {
    const key = await currentCredential();
    if (!key) return signIn();
    return await withLookupCredential(key, async () => {
      const receipt = { deployment_id, run_id };
      const run = await receiptGet<Row>("run", run_id);
      if (!matchesReceipt(run, receipt)) return mismatch();
      const attempt = projectAttempt(run, key);
      if (!attempt) return invalid();
      return logLimit === undefined ? status(receipt, attempt) : buildLog(receipt, logLimit, key);
    });
  } catch (err) {
    return failure(err);
  }
}
