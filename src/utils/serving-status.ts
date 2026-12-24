import { errorResponse } from "./responses.js";

export interface ServingStatus {
  state: "live" | "not_responding" | "unverified";
  checked_at: string | null;
  expires_at: string | null;
}

/** Re-evaluate after slow reads and probes. A lifecycle state never proves reachability. */
export function servingStatus(row: {
  status?: string;
  deleted_at?: string | null;
  serving_status?: unknown;
}): ServingStatus {
  const unknown: ServingStatus = { state: "unverified", checked_at: null, expires_at: null };
  if (row.deleted_at || row.status === "deleting" || row.status === "deleted") return unknown;
  const proof = row.serving_status as Partial<ServingStatus> | undefined;
  if (proof?.state !== "live" && proof?.state !== "not_responding") return unknown;
  const { state, checked_at, expires_at } = proof;
  const timestamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;
  if (typeof checked_at !== "string" || typeof expires_at !== "string" ||
      !timestamp.test(checked_at) || !timestamp.test(expires_at)) return unknown;
  const now = Date.now();
  return Date.parse(checked_at) <= now && now < Date.parse(expires_at)
    ? { state, checked_at, expires_at } : unknown;
}

export function servingLabel(proof: ServingStatus): string {
  if (proof.state === "unverified") return "Unverified";
  return `${proof.state === "live" ? "Live" : "Not responding"} (checked ${proof.checked_at})`;
}

export function ownVolumeRefusal() {
  return errorResponse(
    "OWN_VOLUME_UNSUPPORTED",
    "This app has its own volume. Varity cannot restart it, change its settings or replace it yet. Nothing was sent.",
    "Keep this app or deploy a separate app under another name. Deleting the original permanently deletes its data."
  );
}
