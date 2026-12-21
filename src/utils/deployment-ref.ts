import { z } from "zod";

/** A deployment id or app name (the slug in https://varity.app/<name>/), as every deployment tool accepts it. */
export function deploymentRef() {
  return z.string().regex(/^[a-zA-Z0-9_-]+$/, "Invalid deployment id or app name");
}
