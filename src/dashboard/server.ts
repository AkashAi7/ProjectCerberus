import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { listen } from "../http/common.js";
import { startAuditChain, type AuditChain } from "../chain/audit.js";
import { fatal, serve } from "../runtime/lifecycle.js";
import { dashboardApp } from "./app.js";
import { dashboardPort, serveLocal, startOllama } from "./local-runtime.js";

async function main(): Promise<void> {
  const managed = process.argv.includes("--local");
  const dataRoot = managed
    ? join(process.env.LOCALAPPDATA ?? homedir(), "Cerberus", "runs")
    : resolve(".cerberus");
  await mkdir(dataRoot, { recursive: true, mode: 0o700 });
  const runtime = managed ? await startOllama() : undefined;
  let chain: AuditChain | undefined;
  try {
    chain = await startAuditChain();
    const references =
      process.env.CERBERUS_AUDIT_REFERENCES ??
      (managed ? resolve(dataRoot, "..", "audit-references") : undefined);
    const dashboard = dashboardApp(dataRoot, runtime, chain, references);
    const server = await listen(dashboard.app, dashboardPort);
    const cleanup = async () => {
      while (dashboard.isRunning()) await setTimeout(100);
      await runtime?.close();
    };
    if (runtime) await serveLocal(server, cleanup);
    else await serve("dashboard", server, cleanup);
  } finally {
    await chain?.close();
    await runtime?.close();
  }
}

void main().catch((error: unknown) => fatal("dashboard", error));
