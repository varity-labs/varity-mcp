import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { errorResponse, successResponse } from "../utils/responses.js";
import { getDeployment, updateDeploymentEnv, VarityPublicApiError, type PublicDeployment } from "../utils/public-api.js";
import { INFRASTRUCTURE } from "../utils/endpoints.js";
import { withoutValues } from "../utils/redact.js";
import { confirmSend, ENV_KEY, projectEnvReader } from "./env-file.js";
import { deploymentRef } from "../utils/deployment-ref.js";
import { restartHold, restartPrice, restartStop } from "./deploy-price.js";
import { agreedRestartInput } from "../utils/ask-user.js";

/** Said before and after every env change: it restarts the app (V9-1/V9-3), what visitors notice, a new price, and what it holds from the balance. */
export function restartNote(app: PublicDeployment | null): string {
  return ["Your app restarts to use the new settings.", restartStop(app, true), restartPrice(app, undefined).text, restartHold(app?.billing)].filter(Boolean).join(" ");
}

/**
 * `varity_set_env` (stdio only): reads the named settings from the project's
 * own `.env` file on the user's machine and sends them in ONE
 * `PATCH /api/deployments/:id/env` (merge, never `replace`). The change
 * restarts the app. No value ever appears in a tool argument, response,
 * error, log or telemetry; only names and counts do. A request that may or
 * may not have arrived (timeout) is never resent: the tool reads the
 * deployment's status instead, because a resend is a second restart.
 */
export async function setEnv(
  server: McpServer, deployment: string, projectPath: string, envFile: string, keys: string[], confirm: boolean | undefined, agreedUsd?: number
) {
  // Read the app first (J-19): a static site has no settings, so nothing is asked or sent.
  let note = restartNote(null);
  let prices = restartPrice(null, agreedUsd).prices;
  try {
    const app = await getDeployment(deployment);
    note = restartNote(app);
    prices = restartPrice(app, agreedUsd).prices;
    if (app.runtime === "static") {
      return errorResponse(
        "STATIC_SITE_HAS_NO_SETTINGS",
        `${deployment} is a static site: it is served as files, so it has no settings to change. Settings work on apps that run a server. Nothing was changed.`,
        "Tell the user plainly. If the site needs a secret at build time, it cannot hold one safely as a static site; it would need to run as an app with a server."
      );
    }
  } catch (err) {
    if (err instanceof VarityPublicApiError && err.status === 404) {
      return errorResponse(
        "DEPLOYMENT_NOT_FOUND",
        `No deployment found with name "${deployment}". Nothing was changed.`,
        `Check the exact name with varity_deploy_status or at ${INFRASTRUCTURE.DASHBOARD}.`
      );
    }
    // Any other read failure: the send path below still refuses safely.
  }
  const read = await projectEnvReader(server)(projectPath, envFile, keys, () => confirmSend(server, keys, deployment, confirm, note, prices));
  if (!read.ok) return read.response;
  return withoutValues(await sendEnv(deployment, read.env, keys, note), Object.values(read.env));
}

async function sendEnv(deployment: string, env: Record<string, string>, keys: string[], note: string) {
  try {
    const accepted = await updateDeploymentEnv(deployment, env);
    const count = keys.length;
    return successResponse(
      {
        deployment,
        keys_set: [...keys].sort(),
        count,
        status: accepted.status ?? null,
        run_id: accepted.run_id ?? null,
        total_keys: accepted.env?.count ?? null,
      },
      `Saved ${count} setting${count === 1 ? "" : "s"} (${[...keys].sort().join(", ")}) on ${deployment}. ${note} ` +
        "Check progress with varity_deploy_status."
    );
  } catch (err) {
    // No answer, or a server-side failure (the gateway's 5xx env_update_failed
    // includes a timed-out hand-off that may already be running): the change
    // may have arrived, so read the status and never resend.
    if (err instanceof VarityPublicApiError && (err.code === "VARITY_API_UNREACHABLE" || (err.status ?? 0) >= 500)) {
      let state = "unknown";
      try {
        state = (await getDeployment(deployment)).status ?? "unknown";
      } catch {
        // The status read is best effort; the message below still says not to resend.
      }
      return errorResponse(
        "ENV_UPDATE_UNCONFIRMED",
        `Varity could not confirm the change, so it is not known whether the settings arrived. The app's status is now: ${state}.`,
        "Do not send the settings again yet: call varity_deploy_status first. If the app is restarting, they arrived; only resend if it shows no restart."
      );
    }
    if (err instanceof VarityPublicApiError && err.code === "approval_required") {
      return errorResponse(
        err.code,
        "Varity needs the account owner's approval before it changes an app's settings, so nothing was changed.",
        `Set these values from the app's page in the Varity dashboard at ${INFRASTRUCTURE.DASHBOARD}.`
      );
    }
    if (err instanceof VarityPublicApiError) {
      // Never pass the gateway's 4xx wording through (J-19): a plain cause and a next step that can succeed.
      const retryable = err.served?.retryable === true;
      const cause = err.status === 409
        ? `Varity did not change the settings on ${deployment}: another change to this app is still running, or this app does not take settings.`
        : `Varity did not accept the settings change for ${deployment}.`;
      return errorResponse(
        err.code,
        `${cause} Nothing was changed.`,
        retryable
          ? "Wait a minute, then try once more."
          : "Check the app with varity_deploy_status. If a change is still running, wait until it finishes before trying again; otherwise tell the user the settings could not be changed."
      );
    }
    return errorResponse("ENV_UPDATE_FAILED", "The settings could not be saved.", "Check the deployment with varity_deploy_status, then retry.");
  }
}

export function registerSetEnvTool(server: McpServer): void {
  server.registerTool(
    "varity_set_env",
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      title: "Set App Settings From .env",
      description:
        "Set environment variables (settings such as API keys) on a deployed app from the project's own .env file. " +
        "Pass the app, the project folder and the setting NAMES; the values are read from the file on this computer and " +
        "never go through chat. Never ask the user to type a value into chat: ask them to put it in .env. " +
        "After the change the app restarts and may be unreachable for a short time; an app with an attached database always stops for a short time, and its data is kept. " +
        "Before anything is sent, the user is asked to confirm the setting names, the restart and the balance hold: the question states the amount Varity holds for the app and when it is released, and a new price when the restart changes it. " +
        "If the answer is confirmation_required, show the user that question about the names, the restart and the hold, and call again with confirm: true (and the agreed price, if that answer gives one) only if they agree. " +
        "Call it once; do not repeat it on a timeout (check varity_deploy_status instead).",
      inputSchema: {
        deployment: deploymentRef()
          .describe("The deployment id or app name to change."),
        path: z
          .string()
          .describe("Absolute path to the app's project folder (the folder that holds its .env file)."),
        keys: z
          .array(z.string().regex(ENV_KEY, "Setting names are UPPER_SNAKE_CASE, e.g. OPENAI_API_KEY"))
          .min(1)
          .max(100)
          .describe("Names of the settings to send, e.g. [\"OPENAI_API_KEY\"]. Names only, never values."),
        env_file: z
          .string()
          .optional()
          .default(".env")
          .describe("The settings file's name in the project folder (default .env; e.g. .env.production). A name, not a path. Example files such as .env.example hold names only and are refused as a value source."),
        confirm: z
          .boolean()
          .optional()
          .describe("Set to true only after the user agreed to the setting names, the restart and the balance hold (needed when this editor cannot ask the user itself)."),
        agreed_monthly_max_usd: agreedRestartInput,
      },
    },
    async ({ deployment, path, keys, env_file, confirm, agreed_monthly_max_usd }) =>
      setEnv(server, deployment, path, env_file ?? ".env", [...new Set(keys)], confirm, agreed_monthly_max_usd)
  );
}
