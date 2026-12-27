import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { successResponse, errorResponse } from "../utils/responses.js";
import { redeploy, VarityPublicApiError } from "../utils/public-api.js";
import { lifecycleAcceptance } from "../utils/lifecycle-acceptance.js";
import { INFRASTRUCTURE } from "../utils/endpoints.js";
import { deploymentRef } from "../utils/deployment-ref.js";
import { agreedRestartInput, askBeforePaying, changeQuestion, type Asked } from "../utils/ask-user.js";
import { bindRestart, restartReader, restartHold, restartTargetInput, volumeRestartRefused, type RestartTerms } from "./deploy-price.js";

/** `varity_redeploy` → `POST /api/deployments/:id/redeploy` through the one public-API client. */
export async function redeployAccepted(
  name: string,
  accepted: Awaited<ReturnType<typeof redeploy>>,
  hold = restartHold(null)
) {
  const acceptance = await lifecycleAcceptance(accepted);
  return successResponse(
    { name, action: "redeploy", ...acceptance },
    acceptance.run_id
      ? `Restart of the last release accepted for "${name}" on the same app URL (run ${acceptance.run_id}, status ${acceptance.public_status === "live" ? "deployed" : acceptance.public_status ?? "unobserved"}). Track its terminal outcome with varity_deploy_status. ${hold}`
      : `The restart request for "${name}" returned no run. The terminal outcome is not proven; inspect varity_deploy_status before retrying.`
  );
}

export function registerRedeployTool(server: McpServer): void {
  server.registerTool(
    "varity_redeploy",
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      title: "Restart an App's Last Release",
      description:
        "Restart an app that is ALREADY deployed from its last successful release, at that release's saved commit " +
        "and configuration. The app keeps the same deployment and URL. It does not pick up new commits. " +
        "An app with its own volume stops briefly and restarts in place, keeping its volume data. Ask first. " +
        "A new version needs a separate app name in that case. For other apps, push new code and call " +
        "varity_deploy again with the same app_name. An app with no successful release cannot " +
        "be restarted. Redeploy restarts dynamic and container apps only; for a static site, push the change and " +
        "call varity_deploy again with the same app_name. Configure secrets through an approved secret-safe interface. " +
        "To create a NEW deployment instead, use varity_deploy. " +
        "An app with an attached database stops for a short time while it restarts, and its data is kept; the user is asked first, also when the restart changes the app's price or starts its billing again. When the app or its price cannot be read, nothing is restarted. " +
        "If the answer is confirmation_required, show the user that question and call again with confirm: true, agreed_restart and any stated price only if they agree. " +
        restartHold(null),
      inputSchema: {
        name: deploymentRef()
          .describe(
            "The subdomain / app name of the existing deployment to redeploy, the slug in https://varity.app/<name>/. Example: 'my-api'."
          ),
        confirm: z
          .boolean()
          .optional()
          .describe("Set to true only after the user agreed to the question this tool returned (needed when this editor cannot ask the user itself)."),
        agreed_monthly_max_usd: agreedRestartInput,
        agreed_restart: restartTargetInput,
      },
    },
    async ({ name, confirm, agreed_monthly_max_usd, agreed_restart }) => {
      let approved: RestartTerms | undefined;
      try {
        const readTerms = restartReader(name, agreed_monthly_max_usd);
        const read = async (): Promise<Asked> => {
          const terms = await readTerms();
          if ("content" in terms) return terms;
          approved = terms;
          // A confirming call must not fall through if the new app needs no question.
          if (!terms.asks && !confirm && agreed_restart === undefined && agreed_monthly_max_usd === undefined) return null;
          return bindRestart(changeQuestion({
            question: `Restart ${name}? ${terms.text}`, prices: terms.prices, yes: "Yes, restart the app", confirm, data: { app_name: name },
          }), terms.target, agreed_restart);
        };
        const declined = await askBeforePaying(server, await read(), read);
        if (declined) return declined;
        if (!approved) return errorResponse("APP_NOT_READ", "No deployment was identified. Nothing was sent.", "Check varity_deploy_status.");
        return await redeployAccepted(name, await redeploy(approved.deploymentId), approved.hold);
      } catch (err) {
        if (err instanceof VarityPublicApiError && err.status === 404) {
          return errorResponse(
            "DEPLOYMENT_NOT_FOUND",
            `The deployment identified for "${name}" was not found.`,
            `Check the deployment with varity_deploy_status or at ${INFRASTRUCTURE.DASHBOARD}.`
          );
        }
        if (approved?.volume && err instanceof VarityPublicApiError) {
          if (err.status === 409) return volumeRestartRefused(err);
          if (!err.status || err.status === 408 || err.status >= 500) {
            return errorResponse(err.code, "The restart is unconfirmed.", "Do not repeat the request. Check varity_deploy_status first.");
          }
        }
        if (err instanceof VarityPublicApiError && (err.status === 409 || err.status === 501)) {
          // A static site's release cannot be restarted: 409/501, retryable:false (E1 journey 3). A 409 can
          // also mean another operation on the app is still running, so both remedies are named.
          return errorResponse(
            err.code,
            `Redeploy of "${name}" was refused: ${err.message} Redeploy restarts dynamic and container apps only.`,
            "For a static site, push the change and call varity_deploy again with the same app_name; it ships the new " +
              "code at the same URL. If another operation on this app is still running, wait until varity_deploy_status shows it finished."
          );
        }
        if (err instanceof VarityPublicApiError) {
          return errorResponse(err.code, err.message, err.action ?? "Retry the redeploy request later.");
        }
        return errorResponse("REDEPLOY_FAILED", `Could not redeploy "${name}".`, "Retry the redeploy request later.");
      }
    }
  );
}
