import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { successResponse, errorResponse } from "../utils/responses.js";
import { getDeployment, redeploy, VarityPublicApiError, type PublicDeployment } from "../utils/public-api.js";
import { lifecycleAcceptance } from "../utils/lifecycle-acceptance.js";
import { INFRASTRUCTURE } from "../utils/endpoints.js";
import { deploymentRef } from "../utils/deployment-ref.js";
import { agreedRestartInput, askBeforeChange } from "../utils/ask-user.js";
import { restartHold, restartPrice, restartStop } from "./deploy-price.js";

/** The app's own read, for the question and the hold text; a slow one must not keep the user waiting. */
const APP_READ_TIMEOUT_MS = 10_000;

/** `varity_redeploy` → `POST /api/deployments/:name/redeploy` through the one public-API client. */
export async function redeployAccepted(
  name: string,
  accepted: Awaited<ReturnType<typeof redeploy>>,
  billing?: Parameters<typeof restartHold>[0]
) {
  const acceptance = await lifecycleAcceptance(accepted);
  return successResponse(
    { name, action: "redeploy", ...acceptance },
    acceptance.run_id
      ? `Restart of the last release accepted for "${name}" on the same app URL (run ${acceptance.run_id}, status ${acceptance.public_status ?? "unobserved"}). Track its terminal outcome with varity_deploy_status. ${restartHold(billing)}`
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
        "and configuration. The app keeps the same deployment and URL. It does not pick up new commits: to ship new " +
        "code, push it and call varity_deploy again with the same app_name. An app with no successful release cannot " +
        "be restarted. Redeploy restarts dynamic and container apps only; for a static site, push the change and " +
        "call varity_deploy again with the same app_name. Configure secrets through an approved secret-safe interface. " +
        "To create a NEW deployment instead, use varity_deploy. " +
        "An app with an attached database stops for a short time while it restarts, and its data is kept; the user is asked first, also when the restart changes the app's price. " +
        "If the answer is confirmation_required, show the user that question and call again with confirm: true (and the agreed price, if that answer gives one) only if they agree. " +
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
      },
    },
    async ({ name, confirm, agreed_monthly_max_usd }) => {
      try {
        // Unread, the texts are the careful ones: no amount, and a possible stop.
        let app: PublicDeployment | null = null;
        let stop = restartStop(null);
        let price = restartPrice(null, undefined);
        try {
          app = await getDeployment(name, APP_READ_TIMEOUT_MS);
          stop = restartStop(app);
          price = restartPrice(app, agreed_monthly_max_usd);
        } catch (err) {
          // Nothing would restart: the request below is refused for the same reason, with the way on.
          if (err instanceof VarityPublicApiError && (err.status === 401 || err.status === 404)) stop = price.text = "";
        }
        const effects = [stop, price.text].filter(Boolean).join(" ");
        const declined = effects && await askBeforeChange(server, {
          question: `Restart ${name}? ${effects} ${restartHold(app?.billing)}`, prices: price.prices, yes: "Yes, restart the app",
          confirm, refusal: "NOT_CONFIRMED", data: { app_name: name },
        });
        if (declined) return declined;
        return await redeployAccepted(name, await redeploy(name), app?.billing);
      } catch (err) {
        if (err instanceof VarityPublicApiError && err.status === 404) {
          return errorResponse(
            "DEPLOYMENT_NOT_FOUND",
            `No deployment found with name "${name}".`,
            `Check the exact name with varity_deploy_status or at ${INFRASTRUCTURE.DASHBOARD}.`
          );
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
