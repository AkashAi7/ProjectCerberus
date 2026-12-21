import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { hash } from "../core/crypto.js";
import { CerberusError } from "../core/errors.js";
import type { RunningServer } from "../http/common.js";
import { serve } from "../runtime/lifecycle.js";

export const dashboardPort = z.coerce
  .number()
  .int()
  .min(0)
  .max(65535)
  .parse(process.env.CERBERUS_DASHBOARD_PORT ?? "4173");

const instance = hash("local-runtime", [userInfo().username, process.cwd(), dashboardPort]);
export const controlPath =
  process.platform === "win32"
    ? `\\\\.\\pipe\\cerberus-${instance}`
    : join(tmpdir(), `cerberus-${instance}.sock`);

async function freePort() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  probe.close();
  if (!address || typeof address === "string") throw new Error("No loopback port available");
  return address.port;
}

export async function startOllama() {
  const host = `127.0.0.1:${await freePort()}`;
  const url = `http://${host}`;
  const model = process.env.CERBERUS_MODEL ?? "tinyllama:latest";
  const child = spawn("ollama", ["serve"], {
    env: { ...process.env, OLLAMA_HOST: host, OLLAMA_NO_CLOUD: "1", OLLAMA_KEEP_ALIVE: "0" },
    windowsHide: true,
    stdio: "ignore",
  });
  const stopped = new AbortController();
  child.once("error", () => stopped.abort());
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => {
      stopped.abort();
      resolve();
    }),
  );
  async function close() {
    if (!stopped.signal.aborted) child.kill();
    await closed;
  }
  try {
    const deadline = Date.now() + 30000;
    while (!stopped.signal.aborted && Date.now() < deadline) {
      let response: Response;
      try {
        response = await fetch(`${url}/api/tags`, {
          signal: AbortSignal.timeout(30000),
          redirect: "error",
        });
      } catch (error) {
        if (error instanceof Error && error.name === "TimeoutError") break;
        if (!(
          error instanceof TypeError &&
          error.cause instanceof Error &&
          "code" in error.cause &&
          error.cause.code === "ECONNREFUSED"
        ))
          throw error;
        await setTimeout(200);
        continue;
      }
      if (!response.ok) break;
      const { models } = z
        .object({
          models: z.array(
            z.object({ name: z.string(), digest: z.string(), remote_model: z.string().optional() }),
          ),
        })
        .parse(await response.json());
      const installed = models.find((entry) => entry.name === model && !entry.remote_model);
      if (!installed || /(?:[:-]cloud|@cloud)$/i.test(model)) {
        throw new CerberusError(
          "model_missing",
          "Install tinyllama:latest with ollama pull or set CERBERUS_MODEL to an installed local tag.",
        );
      }
      return { url, model, modelDigest: installed.digest, stopped: stopped.signal, close };
    }
    throw new CerberusError(
      "ollama_start_failed",
      "Cannot start local inference. Check that Ollama is installed and on PATH.",
    );
  } catch (error) {
    await close();
    throw error;
  }
}

export async function serveLocal(server: RunningServer, cleanup: () => Promise<void>) {
  let caller: Socket | undefined;
  const control = createServer();
  try {
    control.listen(controlPath);
    await once(control, "listening");
  } catch (error) {
    await server.close();
    throw error;
  }
  try {
    await serve(
      "dashboard",
      server,
      cleanup,
      (signal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
          control.on("connection", (socket) => {
            socket.on("error", () => socket.destroy());
            socket.setTimeout(3000, () => socket.destroy());
            socket.once("data", (data) => {
              if (caller || data.toString() !== "shutdown") return socket.destroy();
              socket.setTimeout(0);
              caller = socket;
              resolve();
            });
          });
        }),
    );
    caller?.end("stopped");
  } finally {
    control.close();
    if (caller && !caller.writableEnded) caller.destroy();
  }
}
