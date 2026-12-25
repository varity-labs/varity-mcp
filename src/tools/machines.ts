import { randomUUID } from "node:crypto";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { askBeforePaying, ASKS_FIRST, confirmInput, noPrice } from "../utils/ask-user.js";
import { usdExact } from "../utils/money.js";
import { successResponse, errorResponse } from "../utils/responses.js";
import {
  createMachine,
  deleteMachine,
  listMachines,
  publicApiGet,
  publicApiRequest,
  VarityPublicApiError,
} from "../utils/public-api.js";
import { INFRASTRUCTURE } from "../utils/config.js";

/**
 * `varity_machines_list` / `varity_machines_create` / `varity_machines_delete`:
 * CPU and GPU virtual machines through the one public-API client (MC1). Thin wrapper:
 * the gateway (varity-gateway services/machine-public.ts) owns validation,
 * pricing and lifecycle; this module only sequences its public calls.
 *
 * - create = `POST /api/pricing/machine-quote` → the user's yes to that price
 *   → `POST /api/machines` with the returned `quote_token` and an
 *   `Idempotency-Key` (8–128 chars). The caller supplies their own SSH PUBLIC key: Varity never holds a private key, so a
 *   machine created without the caller's key is unreachable to them.
 * - delete = `DELETE /api/machines/:id`, then polls `GET /api/machines/:id`
 *   until `billing.state` is `stopped` (CANON §2d: an accepted DELETE is not a
 *   stopped bill), bounded by the delete operation's own
 *   `execution_deadline_at` from the 202 (no copied budget here). An unread
 *   billing state stays `null` (unobserved); an unread deadline means one read.
 *
 * `execution_class` is `cpu_virtual_machine` by default and `virtual_machine`
 * (GPU VM) when `gpu` is set. GPU containers and bare metal are not offered
 * (founder ruling 2026-10-27).
 */

const CPU_EXECUTION_CLASS = "cpu_virtual_machine";
const GPU_EXECUTION_CLASS = "virtual_machine";
const executionClass = (gpu?: boolean) => (gpu ? GPU_EXECUTION_CLASS : CPU_EXECUTION_CLASS);
const profileCatalogPath = (gpu?: boolean) =>
  `/api/deployment-profiles?workload=${gpu ? "gpu" : "cpu"}&execution_class=${executionClass(gpu)}`;
const PRIVATE_KEY_MARKER = /PRIVATE KEY|BEGIN OPENSSH|BEGIN RSA|BEGIN EC/i;
const DELETE_POLL_INTERVAL_MS = 10_000;
/** A list of every machine ever made outgrew what an assistant can read (VM-LIST: 306 machines, 615 KB). */
const MACHINES_LIST_DEFAULT = 20;
const MACHINES_LIST_MAX = 100;
// Keep normal records intact. Never cut an identifier or SSH command mid-string.
function boundedMachine(machine: Record<string, unknown>): Record<string, unknown> {
  const fits = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) <= 4096;
  if (fits(machine)) return machine;
  const lifecycle = machine.lifecycle as { operation?: unknown; status?: unknown } | undefined;
  const compact: Record<string, unknown> = { truncated: true };
  if (lifecycle?.operation === "delete_deployment") compact.lifecycle = { operation: lifecycle.operation };
  const billing = { state: billingStateOf(machine) };
  if (fits({ ...compact, billing })) compact.billing = billing;
  for (const key of ["machine_id", "name", "lifecycle", "access", "hardware", "billing"]) {
    if (key in machine && fits({ ...compact, [key]: machine[key] })) compact[key] = machine[key];
  }
  return compact;
}
const billingStateOf = (machine: Record<string, unknown>) =>
  (machine.billing as { state?: unknown } | null | undefined)?.state;
/**
 * With `include_stopped`, served order must not let a stopped machine use the
 * only slot a limit leaves: running and billing precede stopped. Stable within
 * each rank, so the served order still decides otherwise.
 */
const stoppedLast = (machine: Record<string, unknown>) => (billingStateOf(machine) === "stopped" ? 1 : 0);
/** One short line per machine: name, id, billing state and, when served, the SSH command (R2-1). */
function machineLine(machine: Record<string, unknown>): string {
  const access = machine.access as { host?: unknown; port?: unknown; username?: unknown } | null | undefined;
  const lifecycle = machine.lifecycle as { operation?: string; status?: string } | undefined;
  const deletion = lifecycle?.operation === "delete_deployment" ? lifecycle.status ?? "unverified" : null;
  const retiring = deletion !== null || billingStateOf(machine) === "stopped";
  const ssh =
    access && typeof access.host === "string" && typeof access.username === "string" && typeof access.port === "number"
      ? `, ssh ${access.username}@${access.host} -p ${access.port}`
      : "";
  const progress = deletion ? ", delete operation " + deletion : "";
  const accessText = retiring ? progress + ", access unverified" : ssh;
  return `${String(machine.name ?? "unnamed")} (${String(machine.machine_id ?? "unknown id")}): billing ${String(billingStateOf(machine) ?? "unobserved")}${accessText}`;
}

function apiError(err: unknown, fallbackCode: string, fallbackMessage: string) {
  if (err instanceof VarityPublicApiError) {
    return errorResponse(err.code, err.message, err.action ?? `Check ${INFRASTRUCTURE.DASHBOARD}.`);
  }
  return errorResponse(fallbackCode, fallbackMessage, "Retry the request.");
}

export interface MachineCreateInput {
  name: string;
  profile_id: string;
  os_image: string;
  ssh_public_key: string;
  additional_storage_gb?: number;
  idempotency_key?: string;
  gpu?: boolean;
  confirm?: boolean;
  agreed_hourly_usd?: number;
  agreed_hold_usd?: number;
}

interface MachineQuote {
  quote_token: string;
  hourly_usd?: number;
  authorization_usd?: number;
  additional_storage_gb?: number;
  valid_until?: string;
}

/**
 * The price and terms before a machine is created. Amounts are the quote's.
 * The terms are billing-meter's (prepaid-machine-holds.ts): the quote's
 * authorization is held at the create and is the minimum charge of a machine
 * that started; usage runs from the first SSH access to the delete; later hours
 * are held ahead, and a balance that cannot hold them closes the machine.
 */
function machineQuestion(input: MachineCreateInput, quote: MachineQuote, hourly: number, held: number): string {
  const hours = Math.round((held / hourly) * 10) / 10;
  const storage = quote.additional_storage_gb ? `, including ${quote.additional_storage_gb} GB of extra storage` : "";
  return (
    `Create the ${input.gpu ? "GPU" : "CPU"} virtual machine ${input.name}? It costs ${usdExact(hourly)}/hour (USD)${storage}. ` +
    `Varity holds ${usdExact(held)} from the account balance now. That is the minimum charge once the machine starts: ` +
    `it covers about the first ${hours} hour${hours === 1 ? "" : "s"} and is not returned if you delete the machine sooner. ` +
    "Billing starts when the machine is ready to log in to and runs until you delete it with varity_machines_delete. " +
    "A machine that is shut down or restarted still costs the same. " +
    "While it runs, Varity also holds the next hours from the balance; what was not used is released when billing next settles, usually within 30 minutes after the delete. " +
    "If the balance cannot cover the next hours, Varity deletes the machine. If the machine never starts, nothing is charged and the hold is released."
  );
}

/** The tool's consent step, with the key that makes one agreement one machine: null when the user agreed to this quote, else the response to return. */
async function agreeToQuote(server: McpServer, input: MachineCreateInput, quote: MachineQuote, key: { argument: "idempotency_key"; value: string; given: boolean }) {
  const { hourly_usd: hourly, authorization_usd: held } = quote;
  const storage = quote.additional_storage_gb;
  if (typeof hourly !== "number" || !Number.isFinite(hourly) || hourly <= 0 ||
      typeof held !== "number" || !Number.isFinite(held) || held <= 0 ||
      (storage !== undefined && (!Number.isSafeInteger(storage) || storage < 0))) {
    return noPrice("machine", "varity_machines_create");
  }
  return askBeforePaying(server, {
    tool: "varity_machines_create", question: machineQuestion(input, quote, hourly, held), yes: "Yes, create it and start billing",
    confirm: input.confirm,
    prices: [
      { amount: hourly, agreed: input.agreed_hourly_usd, argument: "agreed_hourly_usd" },
      { amount: held, agreed: input.agreed_hold_usd, argument: "agreed_hold_usd" },
    ],
    key, data: { name: input.name, quote: shownQuote(quote) },
  });
}

/** What a caller sees of a quote: never its token. */
const shownQuote = (quote: MachineQuote) => ({
  hourly_usd: quote.hourly_usd, authorization_usd: quote.authorization_usd, valid_until: quote.valid_until,
});

/** Quotes, then creates; `agree` runs between the two, and what it returns stops the create. */
export async function quoteAndCreateMachine(
  input: MachineCreateInput,
  agree: (quote: MachineQuote) => ReturnType<typeof agreeToQuote> = async () => null
) {
  const execution_class = executionClass(input.gpu);
  const storage =
    input.additional_storage_gb === undefined ? {} : { additional_storage_gb: input.additional_storage_gb };
  const quote = await publicApiRequest<MachineQuote>("POST", "/api/pricing/machine-quote", {
    body: { profile_id: input.profile_id, execution_class, os_image: input.os_image, ...storage },
  });
  const refusal = await agree(quote);
  if (refusal) return refusal;
  const accepted = await createMachine(
    {
      name: input.name,
      profile_id: input.profile_id,
      execution_class,
      os_image: input.os_image,
      ...storage,
      ssh_public_key: input.ssh_public_key,
      accelerator_quote_token: quote.quote_token,
    },
    input.idempotency_key
  );
  return successResponse(
    {
      ...accepted,
      quote: shownQuote(quote),
    },
    `Machine create accepted (id ${String(accepted.machine_id)})` +
      (typeof quote.hourly_usd === "number" ? ` at ${usdExact(quote.hourly_usd)}/hour (USD)` : "") +
      `. Only the holder of the private key for the ` +
      "supplied public key can log in. It bills hourly until deleted with varity_machines_delete."
  );
}

type Sleep = (ms: number) => Promise<void>;

/** The accepted operation's `execution_deadline_at` in ms, or null when unread. */
function operationDeadlineMs(operation: unknown): number | null {
  if (operation === null || typeof operation !== "object") return null;
  const raw = (operation as Record<string, unknown>).execution_deadline_at;
  const deadline = typeof raw === "string" ? Date.parse(raw) : NaN;
  return Number.isFinite(deadline) ? deadline : null;
}
const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function deleteAndConfirmMachine(
  machineId: string,
  idempotencyKey?: string,
  { intervalMs = DELETE_POLL_INTERVAL_MS, sleep = realSleep, now = Date.now } = {}
) {
  const accepted = await deleteMachine(machineId, idempotencyKey);
  const deadline = operationDeadlineMs(accepted.operation);
  let billingState: string | null = null;
  const operation = accepted.operation as { operation_id?: string; status?: string } | undefined;
  let progress = operation?.status ?? "accepted";
  for (;;) {
    billingState = null;
    try {
      const detail = await publicApiGet<{
        billing?: { state?: string } | null;
        lifecycle?: { operation?: string; operation_id?: string; status?: string };
      }>(
        `/api/machines/${encodeURIComponent(machineId)}`
      );
      billingState = detail.billing?.state ?? null;
      const current = detail.lifecycle;
      if (operation?.operation_id && operation.operation_id === current?.operation_id &&
          current.operation === "delete_deployment" && current.status &&
          progress !== "succeeded" && progress !== "failed") {
        progress = current.status;
      }
    } catch (err) {
      // 404 after delete: the record is gone, so billing stays unobserved.
      if (err instanceof VarityPublicApiError && err.status === 404) break;
    }
    if (billingState === "stopped" || deadline === null || now() >= deadline) break;
    await sleep(intervalMs);
  }
  const stopped = billingState === "stopped";
  return successResponse(
    { ...accepted, billing_state: billingState, billing_stopped: stopped, delete_status: progress, access_termination: "unverified" },
    stopped
      ? `Delete operation ${progress} for machine ${machineId}. Billing stopped, access unverified.`
      : `Delete operation ${progress} for machine ${machineId}, but billing stop is not confirmed ` +
          `(last billing state: ${billingState ?? "unobserved"}). Access unverified. Check ${INFRASTRUCTURE.DASHBOARD}.`
  );
}

export function registerMachinesTools(server: McpServer): void {
  server.registerTool(
    "varity_machines_list",
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      title: "List Machines",
      description:
        "List the developer's Varity CPU and GPU virtual machines with their state, SSH access and billing. " +
        "Set include_profiles to also get the machine profiles and OS images (profile_id, os_image) " +
        "that varity_machines_create accepts: CPU profiles by default, GPU VM profiles (with GPU model, " +
        "VRAM, hourly price and default_os_image) when gpu is true. " +
        "By default machines with stopped billing are hidden. Set include_stopped to list machines " +
        "whose billing has stopped too, at most limit of them. Records over 4 KiB are marked truncated; " +
        "profile catalogs over 64 KiB are omitted with profiles_truncated.",
      inputSchema: {
        include_profiles: z.boolean().optional().describe("Also return the machine profile catalog."),
        gpu: z.boolean().optional().describe("With include_profiles, return GPU VM profiles instead of CPU ones."),
        include_stopped: z.boolean().optional().describe("Also list machines whose billing has stopped (access unverified)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MACHINES_LIST_MAX)
          .optional()
          .describe(`Most machines to list (default ${MACHINES_LIST_DEFAULT}, up to ${MACHINES_LIST_MAX}).`),
      },
    },
    async ({ include_profiles, gpu, include_stopped, limit }) => {
      try {
        const machines = await listMachines();
        const profiles = include_profiles
          ? await publicApiGet<Record<string, unknown>>(profileCatalogPath(gpu))
          : undefined;
        const all = machines.machines;
        const wanted = (include_stopped ? all : all.filter((m) => billingStateOf(m) !== "stopped")).sort(
          (a, b) => stoppedLast(a) - stoppedLast(b)
        );
        const listed = wanted.slice(0, limit ?? MACHINES_LIST_DEFAULT).map(boundedMachine);
        const notListed = all.length - listed.length;
        const partial = machines.inventory_status === "partial" ? " Inventory partial; some machines could not be read." : "";
        const summary = include_stopped
          ? `${listed.length} of ${all.length} machine(s) listed.` +
            (notListed > 0 ? ` ${notListed} more are not listed; raise limit (up to ${MACHINES_LIST_MAX}) to see more.` : "")
          : `${listed.length} machine(s) listed.` +
            (wanted.length > listed.length ? ` ${wanted.length - listed.length} more are not listed; raise limit to see them.` : "") +
            (all.length > wanted.length ? ` ${all.length - wanted.length} more with billing stopped are not listed; set include_stopped to list them.` : "");
        const shared = {
          inventory_status: typeof machines.inventory_status === "string" ? machines.inventory_status.slice(0, 64) : undefined,
          dropped_count: typeof machines.dropped_count === "number" ? machines.dropped_count : undefined,
          total_count: all.length, not_listed_count: notListed,
          ...(profiles && Buffer.byteLength(JSON.stringify(profiles)) > 64 * 1024 ? { profiles_truncated: true } : profiles ? { profiles } : {}),
        };
        // F4: one short line per machine; only structured data carries records.
        return successResponse(
          { ...shared, machines: listed.map(machineLine) },
          summary + partial,
          { ...shared, machines: listed }
        );
      } catch (err) {
        return apiError(err, "MACHINES_LIST_FAILED", "Could not list machines.");
      }
    }
  );

  server.registerTool(
    "varity_machines_create",
    {
      title: "Create a Machine",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      description:
        "Create a Varity CPU or GPU virtual machine the developer can SSH into. Requires the developer's own SSH PUBLIC key " +
        "(e.g. the contents of ~/.ssh/id_ed25519.pub); never pass a private key. Get profile_id and os_image from " +
        "varity_machines_list with include_profiles (and gpu: true for a GPU VM, then pass gpu: true here too). " +
        `The machine bills hourly until varity_machines_delete, with a minimum charge at the start. ${ASKS_FIRST}`,
      inputSchema: {
        name: z.string().min(1).max(63).describe("Lowercase machine name, e.g. 'dev-box'."),
        profile_id: z.string().min(1).describe("Machine profile id (mp-...)."),
        os_image: z.string().min(1).describe("OS image id offered by that profile (os-...)."),
        ssh_public_key: z
          .string()
          .min(1)
          .refine((key) => !PRIVATE_KEY_MARKER.test(key), "This is a private key. Pass the PUBLIC key (.pub) only.")
          .describe("The developer's SSH public key, e.g. 'ssh-ed25519 AAAA... user@host'."),
        additional_storage_gb: z.number().int().min(0).optional().describe("Extra disk in GB (CPU machines only)."),
        gpu: z.boolean().optional().describe("Create a GPU virtual machine from a GPU VM profile."),
        confirm: confirmInput,
        agreed_hourly_usd: z
          .number()
          .positive()
          .optional()
          .describe("The hourly price in USD the user agreed to, copied from this tool's confirmation_required answer. confirm: true needs it, and it must be the exact price now: any other price is asked about again."),
        agreed_hold_usd: z
          .number()
          .positive()
          .optional()
          .describe("The amount held at the start in USD, which is the minimum charge, that the user agreed to, copied from the same answer. confirm: true needs it, and it must be the exact amount now."),
        idempotency_key: z
          .string()
          .regex(/^[A-Za-z0-9._:-]{8,128}$/)
          .optional()
          .describe("The key from this tool's confirmation_required answer. confirm: true needs it: one agreement creates one machine, and a repeat with the same key creates no second one."),
      },
    },
    async (input) => {
      if (input.gpu && input.additional_storage_gb !== undefined) {
        return errorResponse(
          "INVALID_INPUT",
          "additional_storage_gb is only available for CPU machines.",
          "Omit additional_storage_gb for a GPU machine; its profile already includes its disk."
        );
      }
      const key = input.idempotency_key ?? `mcp-machine-create:${randomUUID()}`;
      try {
        return await quoteAndCreateMachine({ ...input, idempotency_key: key }, (quote) => agreeToQuote(server, input, quote, { argument: "idempotency_key", value: key, given: input.idempotency_key !== undefined }));
      } catch (err) {
        // A repeat brings a new quote, so the platform sees the used key with another request.
        if (err instanceof VarityPublicApiError && err.code === "idempotency_conflict") {
          return errorResponse(
            "MACHINE_ALREADY_REQUESTED", "A machine was already requested with this idempotency_key, so no second one was created or charged.",
            "Look at it with varity_machines_list. For another machine, call varity_machines_create again without confirm and idempotency_key: the user is then asked again."
          );
        }
        return apiError(err, "MACHINE_CREATE_FAILED", "Could not create the machine.");
      }
    }
  );

  server.registerTool(
    "varity_machines_delete",
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      title: "Delete a Machine and Stop Its Billing",
      description:
        "Delete a Varity CPU or GPU virtual machine by id and wait (up to 10 minutes) until its billing reads stopped.",
      inputSchema: {
        machine_id: z.guid().describe("The machine id from varity_machines_list."),
        idempotency_key: z
          .string()
          .regex(/^[A-Za-z0-9._:-]{8,128}$/)
          .optional()
          .describe("Reuse the same key to retry a delete safely."),
      },
    },
    async ({ machine_id, idempotency_key }) => {
      try {
        return await deleteAndConfirmMachine(machine_id, idempotency_key);
      } catch (err) {
        return apiError(err, "MACHINE_DELETE_FAILED", `Could not delete machine ${machine_id}.`);
      }
    }
  );
}
