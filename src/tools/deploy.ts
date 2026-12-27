import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { successResponse, errorResponse } from "../utils/responses.js";
import {
  createDeployment,
  createUploadDeployment,
  createUploadSource,
  uploadSourceArchive,
  getDeployment,
  withRequestDeadline,
  VarityPublicApiError,
  type PublicDeployment,
} from "../utils/public-api.js";
import { acceptanceSummary, checkStatusAction, lifecycleAcceptance, startUnconfirmed } from "../utils/lifecycle-acceptance.js";
import { agreedPlanInputs, askBeforePaying, confirmInput, confirmReplaceInput, folderQuestion, type Asked } from "../utils/ask-user.js";
import { withProgress } from "../utils/progress.js";
import type { CollectedFolder, PackedFolder } from "./pack.js";
import { acceptedPrice, newAppQuestion, nextMonthly, priceRefusal, readDeployPrice, replaceQuestion, type Consent, type DeployPrice } from "./deploy-price.js";
import { appLookupRefusal, deployPrivateCopy, locatorName, PRIVATE_COPY_LIMITS, timeoutBefore, type FolderDeploy, type ToolResult } from "./deploy-private-copy.js";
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
 * `varity_deploy` → `POST /api/deployments` through the public API (no CLI).
 * MCP only names the source: an explicit repo/image, else (stdio only) the
 * project's `origin` remote through the injected `LocalSource`. A folder with
 * no public GitHub repo (no `origin`, or one Varity cannot read) is collected
 * and uploaded through IF-UPLOAD (slot, archive, sealed source_id) or saved
 * as a private copy and deployed from its commit. Remote has no local source.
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
      "Ask first, then try varity_deploy with path set to the project folder (no repo_url). Varity may save a private copy. " +
        developerPaths,
    ],
    unknown: [
      message,
      "With permission to send the code and save a private copy, you may try varity_deploy with path set to the project folder (no repo_url), " +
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
  if (packed) {
    // The folder is readable and packable: ask before the first upload request.
    // If the route is off, the private copy asks its own gate after its caps.
    const consent = await deploy.consent("upload");
    if ("content" in consent) return consent;
    if (consent.privateOnly) return (await deployPrivateCopy(collected, deploy)) ?? folderUnavailable("upload");
    const archive = packed;
    const upload = await withProgress("Uploading your folder and starting the deploy.", () => uploadFolder(archive, deploy, state));
    if (upload.kind === "done") return upload.result;
    offAnswer = upload.answer;
  }
  return (await deployPrivateCopy(collected, deploy)) ?? offAnswer ?? folderUnavailable("upload");
}

async function uploadFolder(packed: PackedFolder, deploy: FolderDeploy, state: UploadState): Promise<UploadOutcome> {
  const hardAt = deploy.startedAt + PRIVATE_COPY_LIMITS.hardDeadlineMs;
  const deployBy = deploy.startedAt + PRIVATE_COPY_LIMITS.deployDeadlineMs;
  const expired = (): UploadOutcome => ({
    kind: "done",
    result: errorResponse("FOLDER_SAVE_INCOMPLETE", "Time ran out before deployment started.", "Retry with the same folder and app name."),
  });
  // `uploadError` marks the route off; that answer is the "off" outcome.
  const failed = (err: unknown, step: "upload" | "deploy"): UploadOutcome => {
    const answer = uploadError(err, step, state, deploy.appName);
    return state.upload === "unavailable" ? { kind: "off", answer } : { kind: "done", result: answer };
  };
  let sourceId: string;
  try {
    if (Date.now() > deployBy) return expired();
    const slot = await createUploadSource(timeoutBefore(hardAt));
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
    if (Date.now() > deployBy) return expired();
    await uploadSourceArchive(slot, packed.archive, hardAt - Date.now());
    state.upload = "available";
    sourceId = slot.source_id;
  } catch (err) {
    return failed(err, "upload");
  }
  let accepted: Awaited<ReturnType<typeof createUploadDeployment>>;
  try {
    if (Date.now() > deployBy) return expired();
    accepted = await createUploadDeployment({ app_name: deploy.appName, ...deploy.volume }, sourceId, timeoutBefore(hardAt));
  } catch (err) {
    return failed(err, "deploy");
  }
  const acceptance = await lifecycleAcceptance(accepted, timeoutBefore(hardAt));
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
 * The app is read under the name the gateway gives it, where the create lands.
 */
export async function liveApp(appName: string, folderTimeout?: number): Promise<{ app: PublicDeployment } | null | ToolResult> {
  const name = locatorName(appName);
  try {
    // A name that is too short for Varity is read as given; its create is refused (400).
    const app = await getDeployment(name.length < 3 ? appName : name, folderTimeout);
    if (app.deleted_at || app.status === "deleting" || app.status === "deleted") return folderTimeout === undefined ? null : { app };
    if (app.membership === "durable_only" && app.status === "failed" && !app.own_volume && !(app.resource_profile?.persistent_storage_gb ?? 0)) return null;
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
    if (folderTimeout !== undefined) return appLookupRefusal(err, appName);
    if (err instanceof VarityPublicApiError) {
      // The lookup was itself refused (billing, auth, outage). Surface that
      // refusal unchanged and send nothing, rather than deploying blind or
      // hiding the reason behind a generic lookup error.
      return errorResponse(err.code, err.message, err.action ?? "Retry the deploy.");
    }
    return errorResponse(
      "DEPLOY_LOOKUP_FAILED",
      "Varity could not check whether an app with this name already exists, so nothing was deployed or charged.",
      "Retry the deploy. If it keeps failing, check varity_deploy_status or try again shortly."
    );
  }
}

/**
 * What must be agreed to before this deploy sends anything, read now. A live
 * app asks to be replaced (`confirm_replace: true` agrees to nothing else); any
 * other name is a new app, which states its served price (`confirm: true`).
 */
async function deployQuestion(appName: string, consent: Consent, app: PublicDeployment | null): Promise<Asked> {
  if (app) return replaceQuestion(appName, app, consent);
  try {
    consent.price = await readDeployPrice(consent.image, consent.volumeGb);
  } catch (err) {
    return priceRefusal(err);
  }
  const { largest_plan_monthly_max_usd: largest, app_monthly_max_usd: smallest, static_site_monthly_usd: site } = consent.price;
  return {
    tool: "varity_deploy", question: newAppQuestion(appName, consent.price, consent.volumeGb), yes: "Yes, deploy it and start billing", confirm: consent.confirm,
    prices: [
      { amount: largest, agreed: consent.agreedMonthlyUsd, argument: "agreed_monthly_max_usd" },
      { amount: smallest, agreed: consent.agreedSmallestUsd, argument: "agreed_smallest_plan_usd" },
      ...(site === undefined ? [] : [{ amount: site, agreed: consent.agreedStaticSiteUsd, argument: "agreed_static_site_usd" as const }]),
    ],
    data: { app_name: appName, live: false, price: consent.price },
  };
}

type DeployConsent = Consent & { startedAt: number; confirm_upload?: boolean; confirm_private_copy?: boolean };

/** Recheck the target and price for each distinct way of sending files. */
async function deployConsent(server: McpServer, appName: string, consent: DeployConsent, scope?: "upload" | "private_copy" | "origin") {
  let app: PublicDeployment | null = null;
  let privateOnly = false;
  const read = async (): Promise<Asked> => {
    const start = consent.startedAt + consent.answerMs;
    const expired = () => scope === "private_copy" ? Date.now() >= start + PRIVATE_COPY_LIMITS.commitDeadlineMs
      : scope && Date.now() > start + PRIVATE_COPY_LIMITS.deployDeadlineMs;
    const late = () => errorResponse("FOLDER_SAVE_INCOMPLETE", "Time ran out before deployment started.", "Retry with the same folder.");
    if (expired()) return late();
    const live = await liveApp(appName, scope ? timeoutBefore(start + PRIVATE_COPY_LIMITS.hardDeadlineMs) : undefined);
    if (expired()) return late();
    if (live && "content" in live) return live;
    app = live?.app ?? null;
    // A revision keeps storage. If we cannot price an upload adding a volume, only a revision is safe.
    const revision = (scope === "upload" || scope === "private_copy") && consent.volumeGb && app?.runtime === "dynamic" &&
      app.source?.type === "repository" && app.membership !== "durable_only" && app.membership !== "registry_legacy";
    privateOnly = Boolean(revision && (scope === "private_copy" || nextMonthly(app?.billing, consent.volumeGb) === null));
    if (privateOnly && scope === "upload") return null;
    consent.price = undefined;
    const asked = await deployQuestion(appName, privateOnly ? { ...consent, volumeGb: undefined } : consent, app);
    if (expired()) return late();
    if (privateOnly && asked && "question" in asked) asked.question += " This update keeps the existing storage settings.";
    return scope && scope !== "origin" ? folderQuestion(asked, scope, consent) : asked;
  };
  const refusal = await askBeforePaying(server, await read(), read, consent);
  return refusal ?? { app, privateOnly };
}

export function registerDeployTool(server: McpServer, localSource?: LocalSource): void {
  const uploadState: UploadState = { upload: "unknown" };
  const pathInput = {
    path: z.string().optional().describe(PATH_DESCRIPTION),
    source: z.enum(["upload"]).optional().describe(SOURCE_DESCRIPTION),
    confirm_upload: z.boolean().optional().describe("Only after the user agrees to send local files for this upload. Does not authorize a retained private copy."),
    confirm_private_copy: z.boolean().optional().describe("Only after separate permission to send local files and keep a private copy until deployment deletion."),
  };
  server.registerTool(
    "varity_deploy",
    {
      title: "Deploy to Production",
      description: deployDescription(Boolean(localSource)) + " Exception: apps with their own volume can restart in place with varity_redeploy, but new versions need a separate app name.",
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
            "Persistent volume size in GB for the app container. Restarts and permitted settings changes interrupt service but keep volume data. A new version needs a separate app name. " +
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
        confirm_replace: confirmReplaceInput,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ path, source, repo_url, app_name, image, port, volume_size, volume_path, confirm, agreed_monthly_max_usd, agreed_smallest_plan_usd, agreed_largest_plan_usd, agreed_static_site_usd, confirm_replace, confirm_upload, confirm_private_copy }: {
      confirm_upload?: boolean; confirm_private_copy?: boolean;
      path?: string; source?: "upload"; repo_url?: string; app_name?: string; image?: string; port?: number; volume_size?: number; volume_path?: string; confirm?: boolean; agreed_monthly_max_usd?: number; agreed_smallest_plan_usd?: number; agreed_largest_plan_usd?: number; agreed_static_site_usd?: number; confirm_replace?: boolean;
    }) => {
      const startedAt = Date.now();
      if ([repo_url, image, source].filter(Boolean).length > 1) {
        return errorResponse("INVALID_SOURCE", localSource ? "Pass only one of repo_url, image or source." : "Pass repo_url or image, not both.", "Choose one deploy source.");
      }
      const volume: Record<string, unknown> = {};
      if (volume_size != null) volume.volume_size_gb = volume_size;
      if (volume_path) volume.volume_path = volume_path;
      const consent: DeployConsent = {
        startedAt, confirm_upload, confirm_private_copy,
        confirm, confirmReplace: confirm_replace, agreedMonthlyUsd: agreed_monthly_max_usd, agreedSmallestUsd: agreed_smallest_plan_usd, agreedLargestPlanUsd: agreed_largest_plan_usd,
        agreedStaticSiteUsd: agreed_static_site_usd,
        image: Boolean(image), volumeGb: volume_size, answerMs: 0,
      };
      const hardAt = () => startedAt + consent.answerMs + PRIVATE_COPY_LIMITS.hardDeadlineMs;
      const fromFolder = (local: LocalSource, path: string, appName: string, why: string) => withRequestDeadline(hardAt, () => deployFolder(local, path, {
        appName, volume, why,
        get startedAt() { return startedAt + consent.answerMs; },
        consent: scope => deployConsent(server, appName, consent, scope),
        price: () => consent.price,
      }, uploadState));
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
          return fromFolder(localSource, local.folder, appName, why);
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

      const appName = request.app_name as string;
      // An inferred origin and its local fallback share the same clock.
      const check = () => deployConsent(server, appName, consent, folder ? "origin" : undefined);
      const gate = await (folder ? withRequestDeadline(hardAt, check) : check());
      if ("content" in gate) return gate;

      try {
        const send = async () => deployAccepted(await createDeployment(request), consent.price);
        return await (folder ? withRequestDeadline(hardAt, send) : send());
      } catch (err) {
        if (err instanceof VarityPublicApiError && err.code === "source_repository_unreadable") {
          // The repo came from this folder's origin: deploy the folder itself, privately.
          if (localSource && folder?.explicit) {
            const fallbackName = app_name || defaultAppName(repoUrl!);
            return fromFolder(localSource, folder.folder, fallbackName, "Varity cannot read this project's GitHub repository (it is private), so");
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
