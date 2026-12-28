import { servingStatus, servingLabel, type ServingStatus } from "./serving-status.js";
import { isDeploymentId } from "./exact-deployment.js";
import { getRun, receiptGet, type PublicRunAcceptance, type VarityPublicApiError } from "./public-api.js";
import { matchesReceipt } from "./run-receipt.js";

/**
 * The owner's view of one accepted lifecycle operation (deploy, redeploy,
 * delete, template deploy).
 *
 * `public_status` is the gateway's own run vocabulary
 * (`deploying | live | failed | deleting | deleted`) read from
 * `GET /api/deployments/runs/:id`; the MCP invents no status words.
 * WHY: the MCP used to project CLI stdout onto its own strings
 * ("deploying", "outcome_unconfirmed"), a fourth status vocabulary
 * (evidence p2-cli-mcp §5.5). `null` means unobserved — no run was returned,
 * or its view could not be read — never success.
 */
export interface LifecycleAcceptance {
  deployment_id?: string;
  run_id: string | null;
  public_status: string | null;
  outcome: unknown;
  serving_status?: ServingStatus;
}

/**
 * `timeoutMs` cuts the run read to a caller's deadline; at or below 0 the run
 * is not read (status unobserved), so the caller's own bound holds.
 */
export async function lifecycleAcceptance(
  accepted: PublicRunAcceptance,
  timeoutMs?: number
): Promise<LifecycleAcceptance> {
  const runId = typeof accepted.run_id === "string" && accepted.run_id ? accepted.run_id : null;
  if (!runId) return { run_id: null, public_status: null, outcome: null };
  // Source revisions return a registry id as well. Only deployment_id names the durable target.
  const receipt = isDeploymentId(accepted.deployment_id) && isDeploymentId(runId)
    ? { deployment_id: accepted.deployment_id, run_id: runId } : null;
  const unobserved = { run_id: runId, ...receipt, public_status: null, outcome: null };
  if (timeoutMs !== undefined && timeoutMs <= 0) return unobserved;
  try {
    const run = receipt ? await receiptGet<Record<string, unknown>>("run", runId, timeoutMs) : await getRun(runId, timeoutMs);
    if (receipt && !matchesReceipt(run, receipt)) return unobserved;
    return {
      ...unobserved,
      public_status: typeof run.public_status === "string" ? run.public_status : null,
      outcome: run.outcome ?? null,
      serving_status: servingStatus({ status: String(run.public_status), serving_status: run.serving_status }),
    };
  } catch {
    return unobserved;
  }
}

/**
 * The one summary of an accepted create (deploy and template deploy): the
 * deployment id the agent tracks, the run and its observed status. Without a
 * run nothing is proven.
 */
export function acceptanceSummary(subject: string, id: unknown, acceptance: LifecycleAcceptance): string {
  if (!acceptance.run_id) {
    return `${subject} returned no run. A live deployment is not yet proven; inspect varity_deploy_status before reporting completion.`;
  }
  const state = acceptance.public_status === "live" ? "deployed, serving: " + servingLabel(servingStatus(acceptance)) : acceptance.public_status;
  return `${subject} accepted (id ${id ?? "unassigned"}, run ${acceptance.run_id}, status ${state ?? "unobserved"}). ` +
    (acceptance.deployment_id
      ? "Track this attempt with varity_deploy_status using deployment_id and run_id. Use the same pair for varity_deploy_logs."
      : "Check the latest state with varity_deploy_status. No exact receipt is available.");
}

/**
 * The create's start cannot be confirmed: the request never got an answer (a
 * client-side abort at the deadline reads as unreachable), or the gateway's
 * own 504 `deploy_acceptance_unconfirmed` outlived the confirming resend.
 */
export function startUnconfirmed(err: VarityPublicApiError): boolean {
  return err.code === "VARITY_API_UNREACHABLE" || (err.status === 504 && err.code === "deploy_acceptance_unconfirmed");
}

/** What to do when the start is unconfirmed: read the status before a second deploy. */
export function checkStatusAction(appName: string): string {
  return `Check varity_deploy_status with "${appName}" before deploying again.`;
}
