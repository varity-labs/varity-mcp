import { randomUUID } from "node:crypto";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { successResponse, errorResponse } from "../utils/responses.js";
import {
  deployTemplate as postTemplateDeploy,
  getTemplate,
  listTemplates as getTemplates,
  VarityPublicApiError,
  type PublicRunAcceptance,
} from "../utils/public-api.js";
import { acceptanceSummary, lifecycleAcceptance } from "../utils/lifecycle-acceptance.js";
import { agreedMonthlyInput, askBeforePaying, ASKS_FIRST, confirmInput, confirmReplaceInput, noPrice, type Asked } from "../utils/ask-user.js";
import { monthlyMaximum } from "../utils/money.js";
import { liveApp } from "./deploy.js";
import { replaceQuestion, templateTerms } from "./deploy-price.js";
import { locatorName } from "./deploy-private-copy.js";
import { withoutValues } from "../utils/redact.js";
import type { ProjectEnvReader } from "./env-file.js";

/** Where a template's required settings come from: the project's `.env` (stdio only). */
export interface TemplateEnvSource {
  read: ProjectEnvReader;
  path?: string;
  envFile?: string;
}

/**
 * Template tools are a thin projection of the gateway-owned catalog through
 * the one public-API client: `GET /api/templates`, `GET /api/templates/:id`
 * and `POST /api/templates/:id/deploy` (no CLI subprocess).
 */

function catalogError(error: unknown, id?: string) {
  if (id !== undefined && error instanceof VarityPublicApiError && error.code === "template_not_found") {
    return templateNotFound(id);
  }
  if (error instanceof VarityPublicApiError) {
    return errorResponse(error.code, `Could not load Varity templates: ${error.message}`, error.action ?? "Run varity_doctor, then retry.");
  }
  return errorResponse(
    "TEMPLATE_CATALOG_UNAVAILABLE",
    "Could not load Varity templates.",
    "Run varity_doctor, then retry."
  );
}

function templateNotFound(id: string) {
  return errorResponse(
    "TEMPLATE_NOT_FOUND",
    `Unknown or uncertified template "${id}".`,
    `Run varity_list_templates to see certified template IDs.`
  );
}

export interface TemplateMeta {
  id: string;
  name?: string;
  description?: string;
  category?: string;
  framework?: string;
  language?: string;
  tags?: string[];
  requiredEnv?: string[];
  required_env?: string[];
  private?: boolean;
  pricing?: { monthlyUsd?: number | null };
  hardware?: { cpu?: number; memory_gb?: number; ephemeral_gb?: number };
  /** The template's persistent volume, billed with it. */
  volume?: { sizeGb?: number; path?: string } | null;
  resources?: Array<{ kind?: string; engine?: string; label?: string }>;
  certification?: { state?: string; reason?: string };
}

/** The served catalog carries both `requiredEnv` and `required_env`. */
function requiredEnvOf(template: TemplateMeta): string[] {
  return template.requiredEnv ?? template.required_env ?? [];
}

export async function templateDeployAccepted(template: TemplateMeta, name: string | undefined, accepted: PublicRunAcceptance) {
  const acceptance = await lifecycleAcceptance(accepted);
  return successResponse(
    {
      template: template.id,
      name: name || null,
      accepted: true,
      id: accepted.id ?? null,
      app_name: accepted.app_name ?? null,
      ...acceptance,
    },
    `${acceptanceSummary(`Template deploy of ${template.name ?? template.id}`, accepted.id, acceptance)} Price: ${monthlyLabel(template)}.`
  );
}

function monthlyLabel(template: TemplateMeta): string {
  const monthly = template.pricing?.monthlyUsd;
  if (typeof monthly !== "number" || !Number.isFinite(monthly) || monthly < 0) return "price unavailable";
  return monthlyMaximum(monthly);
}

function hardwareLabel(template: TemplateMeta): string {
  const hardware = template.hardware;
  if (!hardware) return "hardware profile unavailable";
  const parts = [
    typeof hardware.cpu === "number" ? `${hardware.cpu} CPU` : null,
    typeof hardware.memory_gb === "number" ? `${hardware.memory_gb} GiB RAM` : null,
    typeof hardware.ephemeral_gb === "number" ? `${hardware.ephemeral_gb} GiB ephemeral storage` : null,
    typeof template.volume?.sizeGb === "number" ? `${template.volume.sizeGb} GiB persistent volume` : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : "hardware profile unavailable";
}

function summarizeTemplate(template: TemplateMeta): string {
  const requiredEnv = requiredEnvOf(template);
  const required = requiredEnv.length ? requiredEnv.join(", ") : "none";
  const access = template.private ? "private" : "public";
  return `${template.id} (${template.name ?? template.id}), ${access}, ${hardwareLabel(template)}, ${monthlyLabel(template)}. ${template.description ?? ""} Required env: ${required}.`;
}

async function listTemplates() {
  try {
    const templates = await getTemplates<TemplateMeta>();
    const summary = templates.map(summarizeTemplate).join("\n");
    return successResponse(
      { templates, count: templates.length },
      `${templates.length} certified Varity templates available:\n\n${summary}\n\nDeploy with varity_deploy_template or varity_deploy_agent.`
    );
  } catch (error) {
    return catalogError(error);
  }
}

async function templateInfo(id: string) {
  let template: TemplateMeta;
  try {
    template = await getTemplate<TemplateMeta>(id.trim());
  } catch (error) {
    return catalogError(error, id);
  }
  const requiredEnv = requiredEnvOf(template);
  return successResponse(
    { template },
    `${template.name ?? template.id}\n\n${template.description ?? ""}\n\n` +
      `Category: ${template.category ?? "unknown"}\n` +
      `Framework: ${template.framework ?? "unknown"}\n` +
      `Access: ${template.private ? "private" : "public"}\n` +
      `Hardware: ${hardwareLabel(template)}\n` +
      `Pricing: ${monthlyLabel(template)}\n` +
      `Required env vars: ${requiredEnv.length ? requiredEnv.join(", ") : "(none)"}\n` +
      `Certification: ${template.certification?.state ?? "unknown"}`
  );
}

interface TemplateInput {
  name?: string; confirm?: boolean; confirm_replace?: boolean; agreed_monthly_max_usd?: number;
  path?: string; env_file?: string; agreed_env_keys?: string[];
}

async function deployTemplate(server: McpServer, tool: string, templateId: string, input: TemplateInput, readEnv?: ProjectEnvReader) {
  const { name: given, confirm, confirm_replace: confirmReplace, agreed_monthly_max_usd: agreed, agreed_env_keys: agreedKeys } = input;
  const envSource: TemplateEnvSource | undefined = readEnv ? { read: readEnv, path: input.path, envFile: input.env_file } : undefined;
  // Without a name the platform makes one up for each create, so a repeated call would make a second app.
  const name = given || `${locatorName(templateId).slice(0, 54)}-${randomUUID().slice(0, 8)}`;
  let template!: TemplateMeta;
  let needed: string[] | undefined;
  const read = async (): Promise<Asked> => {
    try {
      template = await getTemplate<TemplateMeta>(templateId.trim());
    } catch (error) {
      return catalogError(error, templateId);
    }
    const requiredEnv = requiredEnvOf(template);
    if (needed && (needed.length !== requiredEnv.length || needed.some((key, i) => key !== requiredEnv[i]))) {
      return errorResponse("TEMPLATE_SETTINGS_CHANGED", "The template's required settings changed. Nothing was sent.",
        "Review the template's current settings and start a new deployment request.");
    }
    needed = [...requiredEnv];
    // Required settings come only from the project's .env on this computer (stdio, P9-ENV).
    const envFromFile = requiredEnv.length > 0 && envSource?.path !== undefined;
    if (template.private || (requiredEnv.length > 0 && !envFromFile)) return secureEnvRequired(template, requiredEnv, Boolean(envSource));
    const monthlyUsd = template.pricing?.monthlyUsd;
    if (typeof monthlyUsd !== "number" || !Number.isFinite(monthlyUsd) || monthlyUsd < 0) return noPrice("template", tool);
    // One question covers the price and, for a template that needs them, the setting names.
    const names = `${requiredEnv.join(", ")} from your ${envSource?.envFile ?? ".env"} file`;
    const label = template.name ?? template.id;
    const settings = envFromFile || agreedKeys !== undefined ? { names: requiredEnv, agreed: agreedKeys } : undefined;
    // A create with the name of a live app replaces that app (mcp#111): the same question as varity_deploy.
    const live = given ? await liveApp(name) : null;
    if (live) {
      if ("content" in live) return live;
      const replacement = await replaceQuestion(
        name, live.app, { confirmReplace, agreedMonthlyUsd: agreed, image: true }, { tool, label: envFromFile ? `${label} and ${names}` : label, monthlyUsd }
      );
      return replacement && "question" in replacement ? { ...replacement, settings } : replacement;
    }
    return {
      tool, confirm, yes: "Yes, deploy it and start billing",
      prices: [{ amount: monthlyUsd, agreed, argument: "agreed_monthly_max_usd" }],
      ...(given ? {} : { key: { argument: "name", value: name, given: false } }),
      question: `Deploy ${label} as ${name}${envFromFile ? ` with ${names}` : ""}? ${templateTerms(monthlyUsd)}`,
      settings, data: { template: template.id, name, price: { monthly_max_usd: monthlyUsd } },
    };
  };
  const first = await read();
  if (first && "content" in first) return first;
  const ask = () => askBeforePaying(server, first, read);
  let env: Record<string, string> | undefined;
  if (needed?.length) {
    const file = await envSource!.read(envSource!.path!, envSource!.envFile ?? ".env", needed, ask);
    if (!file.ok) return file.response;
    env = file.env;
  } else {
    const refusal = await ask();
    if (refusal) return refusal;
  }

  return withoutValues(await sendTemplateDeploy(template, name, env), Object.values(env ?? {}));
}

/** The refusal of a template that is private or needs settings this call has no file for. */
function secureEnvRequired(template: TemplateMeta, requiredEnv: string[], fromFile: boolean) {
  const restriction = [
    template.private ? "private access" : null,
    requiredEnv.length > 0 ? `required environment variables (${requiredEnv.join(", ")})` : null,
  ].filter(Boolean).join(" and ");
  const action = !template.private && fromFile
    ? `Ask the user to put ${requiredEnv.join(", ")} in a .env file in their project folder, then call this again with path set to that folder. Never put the values in chat.`
    : "Configure and deploy private or secret-bearing templates through the Developer Portal or another approved secret-safe interface. Never place secret values in chat or MCP arguments.";
  return errorResponse(
    "SECURE_ENV_CONFIGURATION_REQUIRED",
    `Template ${template.id} uses ${restriction}, which this MCP deployment tool does not configure${!template.private && fromFile ? " without a .env file" : ""}.`,
    action
  );
}

async function sendTemplateDeploy(template: TemplateMeta, name: string | undefined, env: Record<string, string> | undefined) {
  try {
    return await templateDeployAccepted(template, name, await postTemplateDeploy(template.id, name, env));
  } catch (error) {
    if (error instanceof VarityPublicApiError) {
      return errorResponse(error.code, error.message, error.action ?? "Check the request with varity_template_info and retry.");
    }
    return errorResponse("DEPLOY_FAILED", `Template deploy failed for ${template.id}.`, "Retry the request.");
  }
}

/** `path` / `env_file` inputs, registered only when a local env reader is injected (stdio). */
const envInputs = {
  agreed_env_keys: z.array(z.string()).optional().describe(
    "Only after the user agrees to send these settings. Copy the exact keys list from confirmation_required, in order. Names only, never values."
  ),
  path: z
    .string()
    .optional()
    .describe("Absolute path to the project folder whose .env file holds the template's required settings (only for templates that need them)."),
  env_file: z
    .string()
    .optional()
    .describe("The settings file's name in that folder (default .env). Values are read on this computer and never go through chat."),
};

/** The certified template tools (both toolsets); `readEnv` (stdio only) lets a template take its required settings from .env. */
export function registerTemplateTools(server: McpServer, readEnv?: ProjectEnvReader): void {
  server.registerTool(
    "varity_list_templates",
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      title: "List Certified Varity Templates",
      description:
        "List the certified Varity deploy templates from the gateway-owned catalog. Use this before deploying a template.",
      inputSchema: {},
    },
    async () => listTemplates()
  );

  server.registerTool(
    "varity_template_info",
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      title: "Show Varity Template Details",
      description:
        "Show full details for a certified Varity template: required env, resources, access mode, hardware profile, and certification state.",
      inputSchema: {
        template: z.string().describe("Template ID from varity_list_templates."),
      },
    },
    async ({ template }) => templateInfo(template)
  );

  server.registerTool(
    "varity_deploy_template",
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      title: "Deploy a Varity Template",
      description: (readEnv
        ? "Deploy a public certified Varity template. Call varity_template_info first: if it lists required env vars, ask the user to put them in a .env file in their project folder and pass that folder as path (values never go through chat). Private templates are refused."
        : "Deploy a public certified Varity template that declares no required environment variables. Private or secret-bearing templates are refused; call varity_template_info first.") + ` ${ASKS_FIRST}`,
      inputSchema: {
        template: z.string().describe("Template ID from varity_list_templates."),
        name: z
          .string()
          .optional()
          .describe("Memorable deployment name. If omitted, this tool makes one up, and the confirmation_required answer gives it: confirm: true needs it, so that a repeated call creates no second app. The name of a live app replaces that app, after the user agreed."),
        ...(readEnv ? envInputs : {}),
        confirm: confirmInput,
        agreed_monthly_max_usd: agreedMonthlyInput,
        confirm_replace: confirmReplaceInput,
      },
    },
    async ({ template, ...input }) => deployTemplate(server, "varity_deploy_template", template, input, readEnv)
  );
}

/** The template tools plus their backward-compatible agent aliases (stdio toolset). */
export function registerAgentTools(server: McpServer, readEnv?: ProjectEnvReader): void {
  registerTemplateTools(server, readEnv);

  server.registerTool(
    "varity_list_agents",
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      title: "List Available AI Agent Templates",
      description:
        "Backward-compatible alias for varity_list_templates. Returns the gateway-owned certified template catalog, not a hardcoded MCP list.",
      inputSchema: {},
    },
    async () => listTemplates()
  );

  server.registerTool(
    "varity_agent_info",
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      title: "Show AI Agent Template Details",
      description:
        "Backward-compatible alias for varity_template_info. Pass a certified template ID from varity_list_templates.",
      inputSchema: {
        name: z.string().describe("Template ID from varity_list_templates."),
      },
    },
    async ({ name }) => templateInfo(name)
  );

  server.registerTool(
    "varity_deploy_agent",
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      title: "Deploy an AI Agent Template",
      description:
        "Backward-compatible alias for varity_deploy_template. Deploys public certified templates. For required settings, pass the project folder as path; never put values in chat. " + ASKS_FIRST,
      inputSchema: {
        agent: z.string().describe("Template ID from varity_list_templates."),
        ...(readEnv ? envInputs : {}),
        name: z
          .string()
          .optional()
          .describe("Memorable deployment name. If omitted, this tool makes one up, and the confirmation_required answer gives it: confirm: true needs it, so that a repeated call creates no second app. The name of a live app replaces that app, after the user agreed."),
        confirm: confirmInput,
        agreed_monthly_max_usd: agreedMonthlyInput,
        confirm_replace: confirmReplaceInput,
      },
    },
    async ({ agent, ...input }) => deployTemplate(server, "varity_deploy_agent", agent, input, readEnv)
  );
}
