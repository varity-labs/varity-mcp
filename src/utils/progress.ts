import { callProgress, callSignal } from "./public-api.js";

/** How often a waiting call reports: well inside the 60 s after which many clients give up on a silent call. */
export const PROGRESS_EVERY_MS = 10_000;

/**
 * Runs `work` and meanwhile sends MCP progress, so a client that extends its
 * time limit on progress keeps the call. Nothing is sent when the client gave
 * no progress token, or once it has ended the call.
 */
export async function withProgress<T>(message: string, work: () => Promise<T>): Promise<T> {
  const report = callProgress();
  if (!report) return work();
  const ticker = setInterval(() => {
    if (!callSignal()?.aborted) void report(message).catch(() => undefined);
  }, PROGRESS_EVERY_MS);
  try {
    return await work();
  } finally {
    clearInterval(ticker);
  }
}
