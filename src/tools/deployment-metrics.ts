import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { deploymentRef } from "../utils/deployment-ref.js";
import { publicApiGet, VarityPublicApiError } from "../utils/public-api.js";
import { errorResponse, successResponse } from "../utils/responses.js";

/** The windows the API accepts (gateway `METRICS_WINDOWS`); it applies its own default (24h) when none is sent. */
const WINDOWS = ["1h", "24h", "48h", "7d", "30d"] as const;

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);

/** Each signal that is not fully measured, with the served status and reason. Unknown signals and reasons included. */
function gaps(signals: unknown, owner = ""): string[] {
  if (!isFields(signals)) return [];
  return Object.entries(signals).flatMap(([name, signal]) =>
    isFields(signal) && typeof signal.status === "string" && signal.status !== "measured"
      ? [`${owner}${name}: ${signal.status.replaceAll("_", " ")}${signal.reason ? ` (${signal.reason})` : ""}`]
      : []
  );
}

/** This route nests its own refusals, `{error: {code, message}}`; the client reads only flat ones. */
function refusal(error: VarityPublicApiError): { code: string; message: string } {
  const nested = error.served?.error;
  return isFields(nested) && typeof nested.code === "string" && typeof nested.message === "string"
    ? { code: nested.code, message: nested.message }
    : { code: error.code, message: error.message };
}

const unavailable = () => errorResponse("METRICS_UNAVAILABLE", "Could not load deployment metrics.", "Retry in a moment.");

export function registerDeploymentMetricsTool(server: McpServer): void {
  server.registerTool(
    "varity_deployment_metrics",
    {
      title: "Deployment Metrics",
      description:
        "Read the measured CPU, memory, GPU, network, storage, request and latency numbers of a deployment, " +
        "with each attached database on its own under services. " +
        "Use this when a developer asks how much an app uses, how busy it is, or whether it is near its limits. " +
        "Values are the API's own; names carry the unit (bytes, seconds, ms, cores, percent). " +
        "totals add up all measured runs of the app, not only the window; a run that was not measured adds nothing, and databases are left out. " +
        "mem_peak_bytes in totals is the highest of any measured run, not a sum. runs holds the newest 100, each over its whole life, " +
        "and a database's network counts since that database last started. " +
        "null means there is no value, never zero: say so and give the signal's reason when it has one.",
      inputSchema: {
        deployment: deploymentRef().describe("The deployment id or app name to read metrics for."),
        window: z.enum(WINDOWS).optional().describe("How far back the points over time go (default: 24h). It limits only the points over time, not totals, runs or services."),
        include_series: z
          .boolean()
          .optional()
          .describe("Return every point over time, up to several hundred. By default only the newest point is returned."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ deployment, window, include_series }) => {
      try {
        const body = await publicApiGet<Fields>(
          `/api/deployments/${encodeURIComponent(deployment)}/metrics${window ? `?window=${window}` : ""}`
        );
        // Every readable answer has signals; the client hands an unreadable 200 over as {}.
        if (!isFields(body.signals)) return unavailable();
        const { series, ...rest } = body;
        const newestOnly = !include_series && Array.isArray(series);
        const databases = Array.isArray(body.services) ? body.services.filter(isFields) : [];
        const missing = [
          ...gaps(body.signals),
          ...databases.flatMap((database) => gaps(database, `${database.service ?? "database"} `)),
        ];
        return successResponse(
          newestOnly ? { ...rest, newest_point: series.at(-1) ?? null } : body,
          `Metrics of ${deployment}. ` +
            (missing.length > 0 ? `Not fully measured, which is not zero: ${missing.join("; ")}. ` : "") +
            (!newestOnly
              ? ""
              : series.length > 0
                ? "Only the newest point is included; pass include_series: true for all of them."
                : "There are no points over time.")
        );
      } catch (error) {
        if (error instanceof VarityPublicApiError) {
          const { code, message } = refusal(error);
          return errorResponse(code, message, error.action ?? (error.status === 404
            ? "Use varity_deploy_status to confirm the deployment id or app name."
            : "Retry in a moment."));
        }
        return unavailable();
      }
    }
  );
}
