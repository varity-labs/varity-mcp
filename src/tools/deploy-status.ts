import { servingLabel, servingStatus, type ServingStatus } from "../utils/serving-status.js";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { successResponse, errorResponse } from "../utils/responses.js";
import {
  billingDeclineCopy, currentCredential, getDeployment, getRun, getRunBuildLog,
  listDeployments, VarityPublicApiError, type PublicDeployment,
} from "../utils/public-api.js";
import { redactPublicText } from "../utils/redact.js";
import { usd } from "../utils/money.js";
import { deploymentRef, namedDeployment } from "../utils/deployment-ref.js";
import { readReceipt } from "../utils/run-receipt.js";

interface DeploymentRecord {
  /** The canonical id: the durable operation id `varity_deploy` returned, stable for the whole life. */
  id: string;
  /** Absent until the owner assigns one; never a placeholder string. */
  url?: string;
  status: string;
  serving_status: ServingStatus;
  own_volume?: boolean | null;
  timestamp: string;
  name: string;
  appName: string;
  runtime?: string;
  billing?: Record<string, unknown> | null;
  /** The latest durable run and its sealed outcome, as served (D9). */
  run_id: string | null;
  outcome: unknown;
  /** That run's `public_status`; single-deployment reads only, `null` = unobserved. */
  no_active_release?: boolean;
  run_status?: string | null;
  http_probe?: HttpProbe;
}

export interface HttpProbe {
  outcome: "reachable" | "http_error" | "network_error" | "not_applicable";
  http_status?: number;
  latency_ms?: number;
}

export async function checkLiveness(
  url: string | undefined
): Promise<HttpProbe> {
  if (!url || !url.startsWith("http")) {
    return { outcome: "not_applicable" };
  }
  try {
    const start = Date.now();
    const res = await fetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(8000),
      redirect: "follow",
    });
    return {
      outcome: res.ok ? "reachable" : "http_error",
      http_status: res.status,
      latency_ms: Date.now() - start,
    };
  } catch {
    return { outcome: "network_error" };
  }
}

export async function applyLiveness(deployments: DeploymentRecord[]): Promise<void> {
  const results = await Promise.all(deployments.map((d) => checkLiveness(d.url)));
  for (let i = 0; i < deployments.length; i++) {
    deployments[i]!.http_probe = results[i]!;
  }
}

/** Served row fields `PublicDeployment` does not type (gateway `PUBLIC_DEPLOYMENT_KEYS`). */
type ServedDeployment = PublicDeployment & { run_id?: string | null; outcome?: unknown };

/** Said wherever a URL would be, while the owner has not assigned one. */
export const URL_PENDING = "URL not assigned yet";

/**
 * A deployment being or already deleted, or whose deploy failed, gets no URL
 * from this attempt: "URL not assigned yet" would promise one (J-11, J-13, J-20).
 */
function urlRetired(deployment: DeploymentRecord): boolean {
  return deployment.status === "deleted" || deployment.status === "deleting" || deployment.status === "failed";
}

/** The status and where it serves. */
export function servingState(deployment: DeploymentRecord): string {
  if (deployment.status === "deleted") return "Delete operation succeeded. Access unverified";
  if (urlRetired(deployment)) return deployment.status;
  const stage = ["live", "running", "active", "deployed"].includes(deployment.status) ? "" : deployment.status + ". Serving: ";
  return `${stage}${servingLabel(deployment.serving_status)}${deployment.url ? ` at ${deployment.url}` : ` (${deployment.no_active_release ? "No active release" : URL_PENDING})`}`;
}

/** "22 seconds", "3 minutes 5 seconds": elapsed time in plain words. */
export function plainDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  if (total < 60) return unit(total, "second");
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return seconds ? `${unit(minutes, "minute")} ${unit(seconds, "second")}` : unit(minutes, "minute");
}

/**
 * The run's `progress.stage` (`provider_attempt` while a start is being
 * retried, otherwise the lifecycle stage: accepted, admission, build,
 * allocation, health, access, route, cleanup, terminal) in plain words, with
 * what comes next. An unknown stage gets no words (never guessed).
 */
const STAGE_WORDS: Readonly<Record<string, { now: string; next: string }>> = {
  provider_attempt: { now: "starting your app on a server", next: "Varity checks that it responds and gives it its web address" },
  accepted: { now: "waiting to start", next: "the build starts" },
  admission: { now: "checking the request", next: "the build starts" },
  build: { now: "building your app", next: "Varity finds a server for it and starts it" },
  allocation: { now: "finding a server for your app", next: "Varity starts it and checks that it responds" },
  health: { now: "starting your app on a server and checking that it responds", next: "it gets its web address" },
  access: { now: "setting up access", next: "it gets its web address" },
  route: { now: "giving your app its web address", next: "deployment completes" },
};

function timeOf(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * While a run is deploying: its stage, elapsed time and what happens next
 * (J-18) from the run's `progress` block (`stage`, `attempt`). Before any attempt `progress` is absent, and only the
 * elapsed time is said. Absent fields are simply not mentioned.
 */
export function deployingProgress(run: RunView, now: number = Date.now()): string | null {
  const words = run.stage ? STAGE_WORDS[run.stage] : undefined;
  const started = timeOf(run.accepted_at);
  const elapsed = started !== null ? `${plainDuration(now - started)} so far` : null;
  const attempt = typeof run.attempt === "number" && run.attempt >= 1 ? `attempt ${run.attempt}` : null;
  let text = "";
  if (words && attempt) text += `Now ${words.now} (${[attempt, elapsed].filter(Boolean).join(", ")}).`;
  else if (words) text += `Now ${words.now}${elapsed ? `, ${elapsed}` : ""}.`;
  else if (elapsed || attempt) text += `${[elapsed, attempt].filter(Boolean).join(", ")}.`;
  if (!text) return null;
  if (words) text += ` Next, ${words.next}.`;
  const deadline = timeOf(run.execution_deadline_at);
  if (deadline !== null && deadline > now) {
    text += ` If it is not live by ${new Date(deadline).toISOString().slice(11, 16)} UTC, Varity stops trying and reports why.`;
  }
  return text;
}

/** How long a successful run took from acceptance to its sealed end (J-17). */
export function timeToLive(run: RunView): string | null {
  const started = timeOf(run.accepted_at);
  const outcome = (run.outcome && typeof run.outcome === "object" ? run.outcome : {}) as Record<string, unknown>;
  const ended = timeOf(outcome.terminal_at);
  if (started === null || ended === null || ended < started) return null;
  return `It took ${plainDuration(ended - started)} to deploy.`;
}

/** Build error lines the MCP passes on: the last few, redacted again locally. */
export const BUILD_ERROR_LINES = 20;

export interface BuildError {
  stage: string | null;
  lines: string[];
  complete: boolean;
}

/**
 * A failed run's sealed build error from `GET /api/deployments/runs/:id/logs`,
 * last `BUILD_ERROR_LINES` lines, each passed through `redactPublicText` with
 * the configured deploy key as a known secret. `null` when the run recorded
 * none (404) or the read failed: no lines are invented.
 */
export async function readBuildError(runId: string | null): Promise<BuildError | null> {
  if (!runId) return null;
  try {
    const log = await getRunBuildLog(runId);
    const lines = Array.isArray(log.lines) ? log.lines.filter((l): l is string => typeof l === "string") : [];
    if (lines.length === 0) return null;
    const key = await currentCredential();
    const known = key ? [key] : [];
    return {
      stage: typeof log.stage === "string" && log.stage ? log.stage : null,
      lines: lines.slice(-BUILD_ERROR_LINES).map((line) => redactPublicText(line, known)),
      complete: log.complete === true && lines.length <= BUILD_ERROR_LINES,
    };
  } catch {
    return null;
  }
}

/**
 * The served `billing` block with no false zero: `accrued_this_month_usd` is
 * trusted only while `billing.state` is observed. With `state: null` the owner
 * has not measured the interval (an hourly machine, a fresh or legacy row) and
 * serves a placeholder 0, so the MCP says `"unavailable"` instead
 * (journey D F1: a CPU VM read $0 while the portal showed $0.52).
 */
export function truthfulBilling(billing: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!billing) return null;
  if (billing.state != null || !("accrued_this_month_usd" in billing)) return billing;
  return { ...billing, accrued_this_month_usd: "unavailable" };
}

export function normalizeDeployment(item: ServedDeployment): DeploymentRecord {
  const name = item.subdomain ?? item.app_name ?? item.appName ?? item.id;
  const retired = item.deleted_at || item.status === "deleted" || item.status === "deleting";
  const url = retired ? undefined : item.url ?? item.public_url;
  return {
    // `varity_deploy` returns the operation id; the row id switches from it to
    // a registry id at go-live (journey D F6). Both resolve as input.
    id: item.operation_deployment_id ?? item.id ?? name,
    name,
    appName: item.appName ?? item.app_name ?? name,
    ...(item.runtime ? { runtime: item.runtime } : {}),
    ...(url ? { url } : {}),
    status: item.deleted_at ? "deleted" : item.status ?? "unknown",
    serving_status: servingStatus(item),
    own_volume: item.own_volume,
    timestamp: item.createdAt ?? item.created_at ?? "unknown",
    billing: truthfulBilling(item.billing),
    run_id: item.run_id ?? null,
    outcome: item.outcome ?? null,
  };
}

/** The run fields the status summary reads; `null` = unobserved. */
export interface RunView {
  active_release_id?: string | null;
  url?: string | null;
  serving_status?: ServingStatus;
  status: string | null;
  outcome: unknown;
  stage?: string | null;
  accepted_at?: string | null;
  execution_deadline_at?: string | null;
  /** From `progress`: which try this run is on. */
  attempt?: number | null;
}

/**
 * Read the latest run's `public_status`, sealed `outcome`, `stage` and times
 * so a failed run shows why and a running one shows where it is.
 * Unreadable is `null` (unobserved).
 */
export async function readRun(runId: string | null): Promise<RunView> {
  if (!runId) return { status: null, outcome: null };
  try {
    const run = await getRun(runId);
    const text = (value: unknown) => (typeof value === "string" && value ? value : null);
    const record = (value: unknown) => (value && typeof value === "object" ? value as Record<string, unknown> : {});
    const count = (value: unknown) => (Number.isInteger(value) && (value as number) >= 0 ? value as number : null);
    const progress = record(run.progress);
    return {
      status: text(run.public_status),
      active_release_id: run.active_release_id === null ? null : text(run.active_release_id) ?? undefined,
      url: text(run.url) ?? text(run.public_url),
      ...(run.serving_status !== undefined ? { serving_status: servingStatus(run) } : {}),
      outcome: run.outcome ?? null,
      // `progress` (absent before any attempt) is the user-facing progress
      // block; the run's top-level `stage` has a different meaning and is not read.
      stage: text(progress.stage),
      accepted_at: text(run.accepted_at),
      execution_deadline_at: text(run.execution_deadline_at),
      attempt: count(progress.attempt),
    };
  } catch {
    return { status: null, outcome: null };
  }
}

// Keep recovery evidence private to this read, even when the run replaces the public outcome.
const replacedOutcomes = new WeakMap<DeploymentRecord, unknown>();
function observedOutcomes(deployment: DeploymentRecord, run: unknown): Record<string, unknown>[] {
  const row = replacedOutcomes.has(deployment) ? replacedOutcomes.get(deployment) : deployment.outcome;
  return [row, run].filter(value => value != null) as Record<string, unknown>[];
}

/** A later run read can retire a previously observed release. */
export function applyRun(deployment: DeploymentRecord, run: RunView): void {
  deployment.run_status = run.status;
  if (deployment.status !== "deleted" && (run.status === "deleting" || run.status === "deleted")) {
    deployment.status = run.status;
    delete deployment.url;
  } else if (deployment.status === "deploying" && (run.status === "live" || run.status === "failed")) {
    // The operation may finish between reads. A failed replacement retains the older release.
    const retained = run.status === "failed" && run.active_release_id;
    deployment.status = retained ? "live" : run.status;
    // A new release cannot inherit the prior release's serving check.
    if (!retained && !run.serving_status) deployment.serving_status = servingStatus({});
    if (deployment.status === "failed") delete deployment.url;
    else if (run.url) deployment.url = run.url;
    replacedOutcomes.set(deployment, deployment.outcome);
    deployment.outcome = run.outcome;
  }
  if (run.serving_status) deployment.serving_status = run.serving_status;
  // A retired create still reports success. Missing legacy fields prove nothing.
  if (run.active_release_id === null && !run.url) {
    deployment.no_active_release = true;
    delete deployment.url;
    deployment.serving_status = servingStatus({});
  }
  deployment.serving_status = servingStatus(deployment);
}

async function readDeployments(): Promise<DeploymentRecord[]> {
  const deployments = (await listDeployments()).map(normalizeDeployment);
  return deployments.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
}

function allowsMachineRetry(outcome: Record<string, unknown>): boolean {
  return outcome.classification === "infrastructure_failure" && outcome.stage === "allocation" &&
    outcome.code === "provider_unreachable" && outcome.diagnostic_code === "machine_access_authoritatively_absent" &&
    outcome.action_code === "retry" && outcome.retryable !== false;
}

/** Explain the failed run even when the previous release is live (J-20). */
export function latestRunFailure(deployment: DeploymentRecord, runOutcome: unknown = null): string | null {
  const served = deployment.outcome ?? runOutcome;
  const outcome = (served && typeof served === "object" ? served : {}) as Record<string, unknown>;
  const classification = typeof outcome.classification === "string" ? outcome.classification : null;
  if (deployment.run_status !== "failed" && (classification === null || classification === "succeeded")) return null;
  const billing = outcome.code === "billing_declined" ? billingDeclineCopy(outcome.diagnostic_code) : null;
  const why = billing ? billing.why :
    classification === "cancelled" ? "The latest deploy was cancelled"
      : classification === "infrastructure_failure" ? "Varity had a problem starting this app"
        : outcome.stage === "build" ? "The build failed"
          : classification === "user_workload_failure" ? "The app started but did not respond"
            : classification === "expected_rejection" ? "Varity could not accept this deploy as it is set up"
              : "The latest deploy failed";
  const result = deployment.status === "failed"
    ? "so the app is not online."
    : deployment.status === "live" ? "so the app retains its previous release." : "so this run did not deploy.";
  const summary = `${why}, ${result}`;
  if (billing) return `${summary} ${billing.action}`;
  const observed = observedOutcomes(deployment, runOutcome);
  if (observed.some(o => o.action_code === "contact_support")) {
    if (classification === "platform_failure" && outcome.stage === "allocation" &&
        outcome.code === "platform_error" && outcome.diagnostic_code === "size_unavailable") {
      return `${summary} Another attempt with the same size will not help. Contact Varity support, or you can choose a larger size.`;
    }
    return `${summary} Contact Varity support.`;
  }
  if (deployment.status === "failed" && observed.length && observed.every(allowsMachineRetry)) {
    return `${summary} If you still want this machine, you can try again.`;
  }
  return summary;
}

function apiFailure(err: unknown, action: string) {
  if (err instanceof VarityPublicApiError) {
    return errorResponse(err.code, err.message, err.action ?? action);
  }
  return errorResponse("VARITY_API_ERROR", "Varity API request failed.", action);
}

/**
 * `probe` (stdio only) adds a client-side HTTP reachability probe of each
 * deployment URL. The remote toolset registers without it: on the hosted
 * server that fetch would run from Varity's infrastructure against any URL a
 * deployment row names, so remotely the served status is the only liveness.
 */
export function registerDeployStatusTool(server: McpServer, options: { probe: boolean } = { probe: true }): void {
  const probe = options.probe ? applyLiveness : async () => {};
  server.registerTool(
    "varity_deploy_status",
    {
      title: "Deployment Status",
      description:
        "List deployments or get status of a specific deployment. " +
        "Shows the owner-scoped fields returned by the Varity public interface, including URL, status, runtime when available, and creation time. " +
        "Use serving_status for availability. A live lifecycle status only records deployment success. " +
        (options.probe
          ? "A separate HTTP probe records reachability without overwriting the owner's lifecycle status; authenticated, POST-only, or transiently unavailable apps may return a non-2xx probe. "
          : "") +
        "Pass deployment_id and run_id alone for one exact attempt, separate from current serving status, without a probe. " +
        "For a deployment without run_id it also says the current stage and time " +
        "so far while deploying, how long it took to deploy, and, when a build failed, the last lines of the build error " +
        "(build_error.lines) so the cause can be fixed in the code.",
      inputSchema: {
        deployment_id: deploymentRef()
          .optional()
          .describe(
            "The deployment id or app name to check (optional, omit to list recent)"
          ),
        deployment: deploymentRef().optional().describe("Same as deployment_id; pass one of them."),
        path: z
          .string()
          .optional()
          .describe(
            "Compatibility hint from older clients. Deployment state is now account-scoped through the Varity public API."
          ),
        limit: z
          .coerce.number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .default(10)
          .describe(
            "Maximum number of deployments to return (default: 10, max: 50)"
          ),
        run_id: z.string().optional().describe("Exact run UUID. Requires the receipt's durable deployment_id UUID."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ deployment_id: byId, deployment: byName, path, limit, run_id }) => {
      if (run_id !== undefined) return readReceipt({ deployment_id: byId, run_id, deployment: byName, path });
      const deployment_id = namedDeployment(byName, byId);
      if (typeof deployment_id === "object") return deployment_id;
      try {
        if (deployment_id) {
          const deployment = normalizeDeployment(await getDeployment(deployment_id));
          const run = await readRun(deployment.run_id);
          applyRun(deployment, run);
          await probe([deployment]);

          const failure = latestRunFailure(deployment, run.outcome);
          const buildError = failure && run.status === "failed" ? await readBuildError(deployment.run_id) : null;
          deployment.serving_status = servingStatus(deployment);
          const state = servingState(deployment);
          let message = failure
            ? `Deployment ${deployment.id}: ${failure}${urlRetired(deployment) ? "" : ` Serving: ${state}.`}`
            : `Deployment ${deployment.id}: ${state}`;
          // Failed status alone proves neither serving history nor settlement.
          if (failure && deployment.status === "failed") {
            message += " If an attempt never served the app, Varity automatically releases eligible temporary holds. Previously served usage can still be charged.";
          }
          if (buildError) {
            message += ` The error is shown below (the last ${buildError.lines.length} line(s) are in build_error.lines).`;
            const observed = observedOutcomes(deployment, run.outcome);
            if (observed.length && observed.every(o => o.classification === "user_workload_failure" && o.stage === "build" &&
                o.code === "build_failed" && o.retryable !== false && (o.action_code == null || o.action_code === "check_logs"))) {
              message += " Fix that in the app's code, then deploy again with varity_deploy.";
            }
          } else if (!failure && (run.status === "deploying" || deployment.status === "deploying")) {
            const progress = deployingProgress(run);
            if (progress) message += `. ${progress}`;
          } else if (!failure && run.status === "live" && deployment.status === "live") {
            const took = timeToLive(run);
            if (took) message += `. ${took}`;
          }
          const billing = deployment.billing ?? null;
          const monthly = billing?.fixed_monthly_cost_usd;
          if (!failure && deployment.status === "live" && (typeof monthly === "number" || (typeof monthly === "string" && monthly.trim() !== "")) && Number.isFinite(Number(monthly))) {
            message += `${message.endsWith(".") ? "" : "."} It costs ${usd(Number(monthly))}/month.`;
          }
          if (deployment.status === "deleted" && billing?.state === "stopped") {
            message += `${message.endsWith(".") ? "" : "."} Billing has stopped.`;
          }
          return successResponse(
            {
              deployment,
              ...(failure && (deployment.outcome ?? run.outcome) ? { outcome: deployment.outcome ?? run.outcome } : {}),
              ...(buildError ? { build_error: buildError } : {}),
              ...(run.stage ? { run_stage: run.stage } : {}),
              source: "varity_public_api:/api/deployments",
            },
            message
          );
        }

        const deployments = await readDeployments();

        if (deployments.length === 0) {
          return successResponse(
            { deployments: [], total: 0, source: "varity_public_api:/api/deployments" },
            "No deployments found. Deploy your first app with the varity_deploy tool."
          );
        }

        const maxResults = limit ?? 10;
        const limited = deployments.slice(0, maxResults);
        const hasMore = deployments.length > maxResults;

        await probe(limited);
        for (const deployment of limited) deployment.serving_status = servingStatus(deployment);
        const recentFailure = latestRunFailure(limited[0]!);

        return successResponse(
          {
            deployments: limited,
            total: deployments.length,
            showing: limited.length,
            source: "varity_public_api:/api/deployments",
            scope: "account-wide",
            ...(path ? { compatibility_note: "The path filter is ignored because the public API is owner-scoped, not machine-local." } : {}),
            ...(hasMore
              ? { pagination_note: `Showing ${limited.length} of ${deployments.length}. Increase "limit" to see more.` }
              : {}),
          },
          `Found ${deployments.length} deployment(s). Most recent: ${limited[0]!.name} (${servingState(limited[0]!)})` +
            (recentFailure ? `. ${recentFailure}` : "")
        );
      } catch (err) {
        return apiFailure(err, "Check the deployment id and account, then retry varity_deploy_status.");
      }
    }
  );
}
