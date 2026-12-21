import { setTimeout } from "node:timers/promises";
import type { RunningServer } from "../http/common.js";
import { logError } from "../core/errors.js";

export async function pause(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await setTimeout(ms, undefined, { signal });
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "AbortError" || !signal.aborted) throw error;
  }
}

export async function serve(
  service: string,
  server: RunningServer,
  cleanup: () => Promise<void>,
  worker?: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  console.log(JSON.stringify({ service, ready: true, listening: server.url }));
  try {
    if (worker) await worker(abort.signal);
    else
      await new Promise<void>((resolve) =>
        abort.signal.addEventListener("abort", () => resolve(), { once: true }),
      );
  } finally {
    abort.abort();
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    await server.close();
    await cleanup();
  }
}

export function fatal(service: string, error: unknown): void {
  logError(service, error);
  process.exitCode = 1;
}
