import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { successResponse, errorResponse } from "../utils/responses.js";
import {
  createDeployment,
  createUploadDeployment,
  createUploadSource,
  uploadSourceArchive,
  getDeployment,
  VarityPublicApiError,
  type PublicDeployment,
} from "../utils/public-api.js";
import { acceptanceSummary, checkStatusAction, lifecycleAcceptance, startUnconfirmed } from "../utils/lifecycle-acceptance.js";
import { agreedPlanInputs, askBeforePaying, confirmInput, noPrice } from "../utils/ask-user.js";
import { monthlyMaximum, usd } from "../utils/money.js";
import { INFRASTRUCTURE } from "../utils/endpoints.js";
import { withProgress } from "../utils/progress.js";
import type { CollectedFolder, PackedFolder } from "./pack.js";
import { acceptedPrice, newAppQuestion, nextMonthly, readDeployPrice, readLargestPlan, replaceStop, restartHold, servedMonthly, type DeployPrice } from "./deploy-price.js";
import { appLookupRefusal, deployPrivateCopy, type FolderDeploy, type ToolResult } from "./deploy-private-copy.js";
import {
  ARCHIVE_REFUSALS,
  deployDescription,
  NEEDS_PATH,
  NO_FOLDER_YET,
  NO_GITHUB_PATH,
  PATH_DESCRIPTION,
  repoUrlHint,
  sayExactly,
  SOURCE_DESCRIPTION,
  UPLOAD_UNAVAILABLE_ACTION,
} from "./deploy-copy.js";

/**
 * `varity_deploy` → `POST /api/deployments` through the one public-API client
 * (no CLI subprocess). The body is the same public create contract
 * the CLI sends (`app_name`, `repo_url` | `image`, `port`, `volume_*`); the
 * control plane owns framework detection, hosting, build and lifecycle. The
 * MCP only names the source: an explicit repo/image, else (stdio only) the
 * project's `origin` remote through the injected `LocalSource`. A folder with
 * no public GitHub repo (no `origin`, or one Varity cannot read) is collected
 * and uploaded through IF-UPLOAD (`POST /api/deployments/sources`, then a PUT
 * of the archive, then a create naming the sealed `source_id`); while that
 * route is unavailable it is saved as a private copy Varity keeps and
 * deployed from its commit (`deploy-private-copy.ts`). The remote toolset registers this
 * tool without a local source, so its schema has no `path` and this module
 * reads no file.
 */

/** A project folder, its `origin` remote, its walk and its packer; stdio only (`deploy-local-source.ts`). */
export interface LocalSource {
  resolve(
    path: string | undefined
  ): Promise<{ folder: string; repoUrl: string | null; explicit: boolean } | ReturnType<typeof errorResponse>>;
  /** Throws `PackRefused` with plain copy when the folder cannot be read or sent. */
  collect(folder: string): Promise<CollectedFolder>;
  /** The upload archive of a collected folder; throws `PackRefused` when it cannot be uploaded. */
  pack(collected: CollectedFolder): Promise<PackedFolder>;
}

/** A contract-valid app name (`^[a-z0-9-]{1,63}$`) from the repo or image name. */
export function defaultAppName(source: string): string {
  const last = source.split("@")[0]!.replace(/\/+$/, "").split("/").pop()!.split(":")[0]!.replace(/\.git$/, "");
  return (last.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "app").slice(0, 63);
}

export async function deployAccepted(accepted: Awaited<ReturnType<typeof createDeployment>>, price?: DeployPrice) {
  const acceptance = await lifecycleAcceptance(accepted);
  const agreed = acceptedPrice(price);
  return successResponse(
    {
      accepted: true,
      id: accepted.id ?? null,
      app_name: accepted.app_name ?? null,
      ...agreed.data,
      ...acceptance,
    },
    `Building now; usually live in under a minute. ${acceptanceSummary("Deploy", accepted.id, acceptance)}${agreed.text}`
  );
}

/**
 * What this server has seen the upload route answer (J-23/E3): "available"
 * once an archive upload succeeded, "unavailable" once the route answered off
 * (404/405/501/`uploads_unavailable`). There is no side-effect-free probe, so
 * until an upload works no copy promises one. One per registered tool.
 */
interface UploadState {
  upload: "unknown" | "available" | "unavailable";
}

/**
 * The gateway answers 422 `source_repository_unreadable` for a private or
 * missing repository. The local MCP sends no git credential, so its served
 * advice about "the supplied token" does not apply (E1 journey 1). With a
 * local folder the upload leads only once this process has seen it work (U-6);
 * otherwise the no-GitHub path leads, then templates and images.
 */
function unreadableRepository(canUpload: boolean, state: UploadState): [string, string] {
  const message = sayExactly(
    "Varity can't read this project's code on GitHub: it is private or does not exist. Nothing was deployed or charged."
  );
  const developerPaths =
    "For developers, a ready-made Varity template (varity_list_templates) or a prebuilt container image (image argument) also works. " +
    "If you choose to make the code public on GitHub, you can then deploy it from there; ask first.";
  const cases: Record<"available" | "unknown" | "unavailable" | "hosted", [string, string]> = {
    available: [
      message,
      "Offer this first, in plain words: \"I'll upload your project folder to Varity instead; nothing is published to GitHub.\" " +
        "Then call varity_deploy again with path set to the project folder and source \"upload\" (no repo_url). " +
        developerPaths,
    ],
    unknown: [
      message,
      "If the user wants their own folder online, you may try varity_deploy with path set to the project folder and source \"upload\", " +
        "but do not promise it works: if it answers UPLOAD_UNAVAILABLE, Varity can't take a folder from this computer yet. " +
        developerPaths,
    ],
    unavailable: [
      message,
      `Explain this plainly: ${NO_FOLDER_YET} ${NO_GITHUB_PATH} ${developerPaths}`,
    ],
    // The hosted surface has no local folder: its copy names only the paths it
    // can take (public repo, template, image), never a folder upload.
    hosted: [message, `Explain this plainly. ${NO_GITHUB_PATH} ${developerPaths}`],
  };
  return cases[canUpload ? state.upload : "hosted"];
}

/** The gateway route (U-5) or the deploy-api flag is off: nothing was uploaded. */
function uploadUnavailable(err: VarityPublicApiError): boolean {
  if (err.code === "source_not_found") return false;
  return err.status === 404 || err.status === 405 || err.status === 501 || err.code === "uploads_unavailable";
}

/** No route takes a folder from this computer: the no-GitHub copy (Chat and Build first). */
function folderUnavailable(step: "upload" | "deploy") {
  return errorResponse(
    "UPLOAD_UNAVAILABLE",
    sayExactly(`${NO_FOLDER_YET} ${step === "upload" ? "Nothing was uploaded, deployed or charged." : "Nothing was deployed or charged."}`),
    UPLOAD_UNAVAILABLE_ACTION
  );
}

function uploadError(err: unknown, step: "upload" | "deploy", state: UploadState, appName: string) {
  if (!(err instanceof VarityPublicApiError)) {
    return errorResponse("UPLOAD_FAILED", "The folder upload failed, so nothing was deployed or charged.", "Retry the deploy.");
  }
  if ((step === "upload" && uploadUnavailable(err)) || err.code === "uploads_unavailable") {
    state.upload = "unavailable";
    return folderUnavailable(step);
  }
  if (err.code === "source_too_large") {
    return errorResponse(
      err.code,
      "Varity refused the upload: the packed folder is over the upload size limit. Nothing was deployed or charged.",
      "Add large generated, media or data folders to .gitignore, then deploy again."
    );
  }
  if (err.code === "source_archive_refused") {
    const field = typeof err.served?.field === "string" ? err.served.field : "";
    const why = Object.hasOwn(ARCHIVE_REFUSALS, field) ? ARCHIVE_REFUSALS[field] : "it did not pass Varity's checks";
    return errorResponse(
      err.code,
      `Varity refused the upload because ${why}. Nothing was deployed or charged. ${err.message}`.trim(),
      field === "secret_path"
        ? "Move that file out of the project folder or add it to .gitignore (give the app its settings with varity_set_env), then deploy again."
        : "Fix the named file or add it to .gitignore, then deploy again."
    );
  }
  if (step === "deploy" && startUnconfirmed(err)) {
    return errorResponse(err.code, "The folder was uploaded; whether the deploy started is unconfirmed.", checkStatusAction(appName));
  }
  if (err.status === 408 || err.status === 429 || err.status === 503) {
    return errorResponse(err.code, `${err.message} Nothing was deployed or charged.`, "Wait a minute, then deploy again.");
  }
  return errorResponse(
    err.code,
    step === "deploy" ? `The folder was uploaded, but the deploy was not started: ${err.message}` : err.message,
    err.action ?? "Check the request and retry."
  );
}

function packRefusal(err: unknown, folder: string) {
  const refused = err as { code?: string; message?: string; action?: string };
  if (refused?.code && refused.action) return errorResponse(refused.code, refused.message ?? "", refused.action);
  return errorResponse("PACK_FAILED", `Could not read the project folder ${folder}, so nothing was uploaded.`, "Check the path and file permissions.");
}

/** The upload's answer: a final result, or the route answered off (its no-folder answer kept). */
type UploadOutcome =
  | { kind: "done"; result: ReturnType<typeof errorResponse> | ReturnType<typeof successResponse> }
  | { kind: "off"; answer: ReturnType<typeof errorResponse> };

/**
 * PLAN-R1 M3 order, three branches:
 * 1. this server has not seen the upload route off: pack and upload (U-6); a
 *    folder the upload cannot take gets the upload's own refusal; only a
 *    route that answers off moves on to the private copy;
 * 2. the upload route is off: save a private copy (its own caps);
 * 3. that route is off too: the upload's no-folder answer.
 */
async function deployFolder(local: LocalSource, folder: string, deploy: FolderDeploy, state: UploadState) {
  let collected: CollectedFolder;
  try {
    collected = await local.collect(folder);
  } catch (err) {
    return packRefusal(err, folder);
  }
  let offAnswer: ReturnType<typeof errorResponse> | undefined;
  let packed: PackedFolder | undefined;
  if (state.upload !== "unavailable") {
    try {
      packed = await local.pack(collected);
    } catch (err) {
      return packRefusal(err, folder);
    }
  }
  let consentChecked = false;
  if (packed) {
    // The folder is readable and packable: ask before the first upload request.
    // If the route is off, the private copy asks its own gate after its caps.
    const consent = deploy.consent ? await deploy.consent() : null;
    if (consent) return consent;
    consentChecked = Boolean(deploy.consent);
    const archive = packed;
    const upload = await withProgress("Uploading your folder and starting the deploy.", () => uploadFolder(archive, deploy, state));
    if (upload.kind === "done") return upload.result;
    offAnswer = upload.answer;
  }
  const privateDeploy = consentChecked ? { ...deploy, consent: undefined } : deploy;
  return (await deployPrivateCopy(collected, privateDeploy)) ?? offAnswer ?? folderUnavailable("upload");
}

async function uploadFolder(packed: PackedFolder, deploy: FolderDeploy, state: UploadState): Promise<UploadOutcome> {
  // `uploadError` marks the route off; that answer is the "off" outcome.
  const failed = (err: unknown, step: "upload" | "deploy"): UploadOutcome => {
    const answer = uploadError(err, step, state, deploy.appName);
    return state.upload === "unavailable" ? { kind: "off", answer } : { kind: "done", result: answer };
  };
  let sourceId: string;
  try {
    const slot = await createUploadSource();
    if (packed.archive.length > slot.max_bytes) {
      return {
        kind: "done",
        result: errorResponse(
          "source_too_large",
          `The packed folder is ${(packed.archive.length / 1024 / 1024).toFixed(1)} MB, over this account's ${Math.floor(slot.max_bytes / 1024 / 1024)} MB upload limit. Nothing was uploaded, deployed or charged.`,
          "Add large generated, media or data folders to .gitignore, then deploy again."
        ),
      };
    }
    await uploadSourceArchive(slot, packed.archive);
    state.upload = "available";
    sourceId = slot.source_id;
  } catch (err) {
    return failed(err, "upload");
  }
  let accepted: Awaited<ReturnType<typeof createUploadDeployment>>;
  try {
    accepted = await createUploadDeployment({ app_name: deploy.appName, ...deploy.volume }, sourceId);
  } catch (err) {
    return failed(err, "deploy");
  }
  const acceptance = await lifecycleAcceptance(accepted);
  const agreed = acceptedPrice(deploy.price?.());
  const secrets = packed.secretPaths;
  const notes = [
    `${deploy.why ? `${deploy.why} ` : ""}I uploaded this folder to Varity (${packed.fileCount} files); nothing was published to GitHub.`,
    packed.excludedCount > 0
      ? `Left out ${packed.excludedCount} ignored items (dependencies, build output and anything in .gitignore).`
      : "",
    secrets.length > 0
      ? `Kept these secret files on this computer and did not upload them: ${secrets.join(", ")}. Give the app its settings with varity_set_env.`
      : "",
  ].filter(Boolean);
  const result = successResponse(
    {
      accepted: true,
      id: accepted.id ?? null,
      app_name: accepted.app_name ?? null,
      source: "upload",
      uploaded_files: packed.fileCount,
      left_out_count: packed.excludedCount,
      secret_files_not_uploaded: secrets,
      ...agreed.data,
      ...acceptance,
    },
    `${notes.join(" ")} Building now; usually live in under a minute. ${acceptanceSummary("Deploy", accepted.id, acceptance)}${agreed.text}`
  );
  return { kind: "done", result };
}

/** The last segment of a local folder path, on any platform. */
function folderName(folder: string): string {
  return folder.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "app";
}

/**
 * The app this deploy would replace, null when there is none, or the refusal
 * of a read that proves neither. Only a served `deployment_not_found` proves
 * no app exists; every other read failure is an unread answer and sends nothing.
 * An app that never went live has nothing to replace and no price: a failed
 * one is deployed as a new app, one still in its first deploy is waited for.
 */
async function liveApp(appName: string, folder: boolean): Promise<{ app: PublicDeployment } | null | ToolResult> {
  try {
    const app = await getDeployment(appName);
    if (app.deleted_at || app.status === "deleting" || app.status === "deleted") return null;
    if (app.membership === "durable_only" && app.status === "failed") return null;
    if (app.membership === "durable_only" && app.status === "deploying") {
      return errorResponse(
        "DEPLOY_IN_PROGRESS",
        `The first deploy of ${appName} is still running, so nothing was sent, deployed or charged again.`,
        `Call varity_deploy_status with "${appName}" until it shows live or failed. Deploy again only to send newer code.`
      );
    }
    return { app };
  } catch (err) {
    if (err instanceof VarityPublicApiError && err.status === 404 && err.code === "deployment_not_found") return null;
    // A folder lookup shares the private-copy locator's R8 copy; repo/image keep the served refusal.
    if (folder) return appLookupRefusal(err, appName);
    if (err instanceof VarityPublicApiError) {
      // The lookup was itself refused (billing, auth, outage). Surface that
      // refusal unchanged and send nothing, rather than deploying blind or
      // hiding the reason behind a generic lookup error.
      return errorResponse(err.code, err.message, err.action ?? "Retry the deploy.");
    }
    return errorResponse(
      "DEPLOY_LOOKUP_FAILED",
      "Varity could not check whether an app with this name is already live, so nothing was deployed or charged.",
      "Retry the deploy. If it keeps failing, check varity_deploy_status or try again shortly."
    );
  }
}

/**
 * mcp#111: a deploy to an already-live app name replaces that app, so ask
 * before any create or upload. It states the app's price and the highest one it
 * can become; `confirm_replace: true` must carry the first where the client has
 * no dialog (0 for a free app). Without both prices nothing is asked or sent.
 */
async function replaceConsent(server: McpServer, appName: string, app: PublicDeployment, consent: Consent) {
  const addedGb = consent.volumeGb === undefined ? 0 : consent.volumeGb - (app.resource_profile?.persistent_storage_gb ?? 0);
  const [now, next] = [servedMonthly(app.billing), nextMonthly(app.billing, addedGb)];
  if (now === null || next === null) {
    return noPrice("app", "varity_deploy", ` If the price is still not there, update ${appName} in the Varity dashboard (${INFRASTRUCTURE.DASHBOARD}), or pass a different app_name to deploy a separate app.`);
  }
  let largest: Awaited<ReturnType<typeof readLargestPlan>>;
  try {
    largest = await readLargestPlan(app, addedGb);
  } catch (err) {
    return priceRefusal(err);
  }
  const price =
    `${now === 0 ? "It is free on this account now." : `It costs ${monthlyMaximum(now)} now.`}` +
    `${next === now ? "" : ` The new version costs up to ${usd(next)}/month on the same plan.`}` +
    `${largest.monthly_max_usd > next ? ` If the new code needs a larger plan, it costs up to ${usd(largest.monthly_max_usd)}/month at most (${largest.name}), and Varity holds that plan's price instead.` : ""}` +
    " If the new code uses a database that the app does not have yet, its storage is added to the price.";
  const refusal = await timed(consent, () => askBeforePaying(server, {
    tool: "varity_deploy", argument: "confirm_replace", confirm: consent.confirmReplace, yes: "Yes, replace the live app",
    question:
      `An app named ${appName} is already live at ${app.public_url ?? app.url ?? "its current address"}. ` +
      `Deploying replaces its current code and starts a new run. ${price} ` +
      `${[replaceStop(app), restartHold(app.billing, next)].filter(Boolean).join(" ")} Replace it?`,
    prices: [{ amount: next, agreed: consent.agreedLargestUsd, argument: "agreed_monthly_max_usd" }],
    nothing: "nothing was sent and the live app was not changed",
    otherwise: " Or pass a different app_name to deploy a separate app.",
    data: { app_name: appName, live: true, price: { monthly_max_usd: next, largest_plan_monthly_max_usd: largest.monthly_max_usd, largest_plan: largest.name } },
  }));
  if (!refusal) consent.replaceAgreed = true;
  return refusal;
}

/** The refusal of a price read: the gateway's own for a refused request, else that no price was served. */
function priceRefusal(err: unknown) {
  const refused = err instanceof VarityPublicApiError && err.status !== undefined && err.status < 500 ? err : null;
  if (!refused) return noPrice("deploy", "varity_deploy");
  return errorResponse(refused.code, `${refused.message} Nothing was deployed or charged.`, refused.action ?? "Check the request and retry.");
}

/** Runs a question and keeps how long the user took to answer it. */
async function timed<T>(consent: Consent, ask: () => Promise<T>): Promise<T> {
  const askedAt = Date.now();
  try {
    return await ask();
  } finally {
    consent.answerMs += Date.now() - askedAt;
  }
}

/** The user's answers a deploy call carries, and what its price depends on. */
interface Consent {
  confirm?: boolean;
  confirmReplace?: boolean;
  agreedLargestUsd?: number;
  agreedSmallestUsd?: number;
  image: boolean;
  volumeGb?: number;
  /** Set once the user agreed to this call's price: it is asked once per call. */
  price?: DeployPrice;
  /** Set once the user agreed to replace the live app: also asked once per call. */
  replaceAgreed?: boolean;
  /** How long the user took to answer. The deadlines of a folder deploy do not count it. */
  answerMs: number;
}

/**
 * Consent before anything is created or uploaded; null when the deploy may go
 * on. A live app asks to be replaced (`confirm_replace: true` agrees to nothing
 * else); any other name is a new app, which states its served price
 * (`confirm: true`). Both ask through `askBeforePaying`.
 */
async function deployConsent(server: McpServer, appName: string, consent: Consent, folder = false) {
  const live = await liveApp(appName, folder);
  if (live && "content" in live) return live;
  if (live) return consent.replaceAgreed ? null : replaceConsent(server, appName, live.app, consent);
  if (consent.price) return null;
  let price: DeployPrice;
  try {
    price = await readDeployPrice(consent.image, consent.volumeGb);
  } catch (err) {
    return priceRefusal(err);
  }
  const question = newAppQuestion(appName, price, consent.volumeGb);
  const refusal = await timed(consent, () => askBeforePaying(server, {
    tool: "varity_deploy", question, yes: "Yes, deploy it and start billing", confirm: consent.confirm,
    prices: [
      { amount: price.largest_plan_monthly_max_usd, agreed: consent.agreedLargestUsd, argument: "agreed_monthly_max_usd" },
      { amount: price.app_monthly_max_usd, agreed: consent.agreedSmallestUsd, argument: "agreed_smallest_plan_usd" },
    ],
    data: { app_name: appName, live: false, price },
  }));
  if (!refusal) consent.price = price;
  return refusal;
}

export function registerDeployTool(server: McpServer, localSource?: LocalSource): void {
  const uploadState: UploadState = { upload: "unknown" };
  const pathInput = {
    path: z.string().optional().describe(PATH_DESCRIPTION),
    source: z.enum(["upload"]).optional().describe(SOURCE_DESCRIPTION),
  };
  server.registerTool(
    "varity_deploy",
    {
      title: "Deploy to Production",
      description: deployDescription(Boolean(localSource)),
      inputSchema: {
        ...(localSource ? pathInput : {}),
        repo_url: z
          .string()
          .optional()
          .describe(
            "GitHub repository URL for the app (e.g. 'https://github.com/user/my-app'). " + repoUrlHint(Boolean(localSource))
          ),
        app_name: z
          .string()
          .optional()
          .describe(
            "Custom app name that controls the deployment URL. A static site is served at " +
            "https://varity.app/{app_name}/ and an app with a server at https://{app_name}.varity.app; " +
            "the platform picks which, so read the live URL from varity_deploy_status. " +
            "Must be URL-safe (lowercase letters, numbers, hyphens). " +
            "If omitted, the repository or image name is used. " +
            "Use a different app_name to create named environments (staging, canary, etc.)."
          ),
        image: z
          .string()
          .optional()
          .describe(
            "Deploy a prebuilt Docker/OCI image directly (e.g. 'ghcr.io/you/app:latest') instead of " +
            "building from source. Use when the developer has a container image rather than a repo/project. " +
            "Mutually exclusive with repo_url."
          ),
        port: z
          .number()
          .int()
          .optional()
          .describe("Container listen port for an image deploy (default 80)."),
        volume_size: z
          .number()
          .int()
          .optional()
          .describe(
            "Persistent volume size in GB for the app container (survives restart/redeploy). " +
            "Use for stateful apps (databases, n8n, Ghost, etc.). Requires volume_path."
          ),
        volume_path: z
          .string()
          .optional()
          .describe(
            "Absolute container path to mount the persistent volume (e.g. '/data', '/home/node/.n8n'). " +
            "Requires volume_size."
          ),
        confirm: confirmInput,
        ...agreedPlanInputs,
        confirm_replace: z
          .boolean()
          .optional()
          .describe(
            "Set to true only after the user agrees to replace the app that already uses this app_name: " +
            "deploying to a live app name starts a new run on it. It does not agree to the price of a new app. " +
            "It counts only in a client without its own dialog and only together with the agreed_monthly_max_usd " +
            "that the confirmation_required answer gives (0 for a free app); otherwise nothing is sent. A client that has a dialog still asks the user."
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ path, source, repo_url, app_name, image, port, volume_size, volume_path, confirm, agreed_monthly_max_usd, agreed_smallest_plan_usd, confirm_replace }: {
      path?: string; source?: "upload"; repo_url?: string; app_name?: string; image?: string; port?: number; volume_size?: number; volume_path?: string; confirm?: boolean; agreed_monthly_max_usd?: number; agreed_smallest_plan_usd?: number; confirm_replace?: boolean;
    }) => {
      const startedAt = Date.now();
      if ([repo_url, image, source].filter(Boolean).length > 1) {
        return errorResponse("INVALID_SOURCE", "Pass one of repo_url, image or source \"upload\", not several.", "Choose one deploy source.");
      }
      const volume: Record<string, unknown> = {};
      if (volume_size != null) volume.volume_size_gb = volume_size;
      if (volume_path) volume.volume_path = volume_path;
      const consent: Consent = {
        confirm, confirmReplace: confirm_replace, agreedLargestUsd: agreed_monthly_max_usd, agreedSmallestUsd: agreed_smallest_plan_usd,
        image: Boolean(image), volumeGb: volume_size, answerMs: 0,
      };
      let repoUrl = repo_url;
      let folder: { folder: string; explicit: boolean } | undefined;
      if (!repoUrl && !image) {
        if (!localSource) {
          return errorResponse(
            "NO_DEPLOY_SOURCE",
            "No deploy source: pass repo_url or image.",
            "Pass the app's public GitHub repo_url or a prebuilt image, or deploy a certified template with varity_deploy_template."
          );
        }
        const local = await localSource.resolve(path);
        if (!("folder" in local)) return local;
        folder = local;
        const upload = (why: string) => {
          if (!local.explicit) {
            return Promise.resolve(errorResponse("PROJECT_PATH_REQUIRED", `${why ? `${why} to upload it I need` : "Uploading needs"} the folder's exact location.`, NEEDS_PATH));
          }
          const appName = app_name || defaultAppName(folderName(local.folder));
          // mcp#111: a folder deploy can replace a live app too. The gate runs
          // inside deployFolder once the folder is read, before any request.
          return deployFolder(localSource, local.folder, {
            appName,
            volume,
            why,
            get startedAt() { return startedAt + consent.answerMs; },
            consent: () => deployConsent(server, appName, consent, true),
            price: () => consent.price,
          }, uploadState);
        };
        if (source === "upload") return upload("");
        if (!local.repoUrl) return upload("This project has no GitHub repository, so");
        repoUrl = local.repoUrl;
      }

      const named = (image ?? repoUrl)!;
      const request: Record<string, unknown> = { app_name: app_name || defaultAppName(named) };
      if (image) {
        request.image = image;
        request.hosting = "dynamic"; // a prebuilt container image is always a dynamic deploy
        if (port) request.port = port;
      } else {
        request.repo_url = repoUrl;
      }
      Object.assign(request, volume);

      // mcp#111: a live app name is replaced, not duplicated; a new app is paid.
      const appName = request.app_name as string;
      const gate = await deployConsent(server, appName, consent);
      if (gate) return gate;

      try {
        return await deployAccepted(await createDeployment(request), consent.price);
      } catch (err) {
        if (err instanceof VarityPublicApiError && err.code === "source_repository_unreadable") {
          // The repo came from this folder's origin: deploy the folder itself, privately.
          if (localSource && folder?.explicit) {
            const fallbackName = app_name || defaultAppName(repoUrl!);
            return deployFolder(
              localSource,
              folder.folder,
              {
                appName: fallbackName,
                volume,
                why: "Varity cannot read this project's GitHub repository (it is private), so",
                get startedAt() { return startedAt + consent.answerMs; },
                // The price was agreed to above; only the app's live state is read again.
                consent: () => deployConsent(server, fallbackName, consent, true),
                price: () => consent.price,
              },
              uploadState
            );
          }
          return errorResponse(err.code, ...unreadableRepository(Boolean(localSource), uploadState));
        }
        if (err instanceof VarityPublicApiError) {
          return errorResponse(err.code, err.message, err.action ?? "Check the request and retry.");
        }
        return errorResponse("DEPLOY_FAILED", "The deploy request failed.", "Retry the request.");
      }
    }
  );
}
