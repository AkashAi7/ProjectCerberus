import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { EnvelopeSchema } from "../core/crypto.js";
import { invariant } from "../core/errors.js";
import { WitnessedCheckpointSchema } from "../core/schemas.js";
import {
  demoRequest,
  developmentEnvironment,
  mcpJson,
  startDevelopmentServers,
} from "../development/environment.js";
import { SubmissionSchema, TimelineSchema } from "../recorder/recorder.js";
import { fatal } from "../runtime/lifecycle.js";

async function main(): Promise<void> {
  const directory = resolve(".cerberus", `demo-${randomUUID()}`);
  const environment = await developmentEnvironment({ directory });
  const servers = await startDevelopmentServers(environment);
  let client: Client | undefined;
  try {
    for (const server of [servers.gateway, servers.recorderServer, servers.executorServer]) {
      invariant(
        (await fetch(`${server.url}/healthz`)).ok,
        "Development service failed its readiness check",
      );
    }
    client = await servers.client(await servers.token());
    const submitted = SubmissionSchema.parse(await mcpJson(client, "deploy_staging", demoRequest));
    const replayed = SubmissionSchema.parse(await mcpJson(client, "deploy_staging", demoRequest));
    invariant(
      submitted.state === "authorized" &&
        replayed.replayed &&
        submitted.actionId === replayed.actionId,
      "Idempotent protected authorization failed",
    );
    const agentDirectory = join(directory, "agent-host");
    await mkdir(agentDirectory, { recursive: true });
    const historyPath = join(agentDirectory, "history.json");
    await writeFile(
      historyPath,
      JSON.stringify({ request: demoRequest, untrustedToolResponse: submitted }),
      { flag: "wx" },
    );
    let timeline = TimelineSchema.parse(
      await mcpJson(client, "get_deployment", { actionId: submitted.actionId }),
    );
    for (let attempt = 0; attempt < 20 && timeline.workflowPending; attempt++) {
      await servers.worker.runOnce();
      timeline = TimelineSchema.parse(
        await mcpJson(client, "get_deployment", { actionId: submitted.actionId }),
      );
    }
    invariant(
      timeline.state === "rollout_succeeded" && !timeline.workflowPending,
      "Simulated rollout did not complete truthfully",
    );
    invariant(
      (await environment.provider.deploymentCount()) === 1,
      "Duplicate request caused duplicate deployment",
    );
    await environment.flushEvidence();
    const encrypted = EnvelopeSchema.parse(
      await mcpJson(client, "export_evidence", { actionId: submitted.actionId }),
    );
    const checkpoint = WitnessedCheckpointSchema.parse(
      await mcpJson(client, "ledger_checkpoint", {}),
    );
    const bundlePath = join(directory, "auditor", "evidence.enc.json");
    const trustPath = join(directory, "auditor", "trust.json");
    const checkpointPath = join(directory, "auditor", "checkpoint.json");
    await writeFile(bundlePath, JSON.stringify(encrypted, null, 2), { flag: "wx", mode: 0o600 });
    await writeFile(trustPath, JSON.stringify(environment.trust, null, 2), { flag: "wx" });
    await writeFile(checkpointPath, JSON.stringify(checkpoint, null, 2), { flag: "wx" });
    await unlink(historyPath);
    await client.close();
    client = undefined;
    await servers.close();
    await environment.close();
    const output = await new Promise<string>((resolveOutput, reject) => {
      const process = spawn(
        globalThis.process.execPath,
        [
          "--import",
          "tsx",
          resolve("src", "cli", "verify.ts"),
          "--bundle",
          bundlePath,
          "--trust",
          trustPath,
          "--checkpoint",
          checkpointPath,
          "--require-countersignature",
        ],
        {
          env: {
            ...globalThis.process.env,
            CERBERUS_EXPORT_KEY: environment.exportKey.toString("hex"),
          },
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 30000,
        },
      );
      let stdout = "";
      let stderr = "";
      process.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      process.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      process.on("error", reject);
      process.on("close", (code) =>
        code === 0
          ? resolveOutput(stdout)
          : reject(new Error(`Standalone verifier failed: ${stderr}`)),
      );
    });
    console.log(
      JSON.stringify(
        {
          demonstration:
            "LOCAL SIMULATION ONLY: no real staging deployment or public-chain transaction",
          deletedAgentHistory: true,
          deploymentCount: 1,
          applicationServicesStoppedBeforeVerification: true,
          verification: JSON.parse(output),
          encryptedExport: bundlePath,
          trustedPublicKeys: trustPath,
          witnessedLedgerCheckpoint: checkpointPath,
          auditorKeyFile: join(directory, "auditor", "export-key.txt"),
          timeline: timeline.events.map((event) => event.type),
        },
        null,
        2,
      ),
    );
    invariant((await readFile(bundlePath, "utf8")).length > 0, "Retained evidence disappeared");
  } finally {
    await client?.close();
    await servers.close();
    await environment.close();
  }
}

void main().catch((error: unknown) => fatal("demo", error));
