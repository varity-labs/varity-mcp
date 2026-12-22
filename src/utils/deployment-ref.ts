import { z } from "zod";
import { errorResponse } from "./responses.js";

/** A deployment id or app name (the slug in https://varity.app/<name>/), as every deployment tool accepts it. */
export function deploymentRef() {
  return z.string().regex(/^[a-zA-Z0-9_-]+$/, "Invalid deployment id or app name");
}

/**
 * The one deployment a call names. `varity_deploy_status` and
 * `varity_delete_deployment` both take `deployment` and `deployment_id`, so an
 * agent that learned the name from one can use it in the other. Two different
 * values are refused: a delete must never guess.
 */
export function namedDeployment(deployment?: string, deploymentId?: string) {
  if (deployment && deploymentId && deployment !== deploymentId) {
    return errorResponse("INVALID_INPUT", "deployment and deployment_id name two different deployments, so nothing was done.", "Pass only one of them.");
  }
  return deployment ?? deploymentId;
}
