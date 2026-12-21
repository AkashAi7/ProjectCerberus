import { performance } from "node:perf_hooks";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { z } from "zod";
import { EnvelopeSchema } from "../core/crypto.js";
import { auditDigest, checkAction, copyDigests, type AuditArchive } from "./audit.js";
import { CerberusError, invariant } from "../core/errors.js";
import {
  DeploymentPreviewSchema,
  EvidenceBundleSchema,
  WitnessedCheckpointSchema,
} from "../core/schemas.js";
import { SubmissionSchema, TimelineSchema } from "../recorder/recorder.js";
import { verifyEvidence, verifyLedger } from "../verifier/verify.js";
import {
  developmentEnvironment,
  mcpJson,
  startDevelopmentServers,
  uniqueRequest,
} from "./environment.js";
import { ScenarioTrace } from "./trace.js";
import { prepareRelease, ReleaseProvider, reportOutcome, type ReleaseJob } from "./release.js";

export const walkthrough = ["success", "failure", "rejected"] as const;
export const ScenarioSchema = z.enum([...walkthrough, "wide"]);
export type Scenario = z.infer<typeof ScenarioSchema>;

export async function runScenario(
  job: Scenario | ReleaseJob,
  directory?: string,
  trace = new ScenarioTrace(),
  archive?: AuditArchive,
) {
  const started = performance.now();
  const scenario = typeof job === "string" ? job : "release";
  const release = typeof job === "string" ? undefined : await prepareRelease(job, trace);
  if (release) invariant(directory, "Local publishing requires a run directory");
  trace.data.stage = "startup";
  trace.mark(
    "system",
    release
      ? "Starting protected local file publication"
      : "Starting isolated local services; staging deployment is simulated",
  );
  const environment = await developmentEnvironment({
    outcome: scenario === "failure" ? "fail" : "succeed",
    ...(directory ? { directory } : {}),
    ...(release && directory ? { releaseProvider: new ReleaseProvider(directory, release) } : {}),
  });
  let servers: Awaited<ReturnType<typeof startDevelopmentServers>> | undefined;
  let client: Client | undefined;
  try {
    servers = await startDevelopmentServers(environment, trace);
    for (const [server, service] of [
      [servers.gateway, "gateway"],
      [servers.recorderServer, "recorder"],
      [servers.executorServer, "executor"],
      [servers.observerServer, "observer"],
    ] as const) {
      invariant(
        (await trace.fetch("system", service)(`${server.url}/healthz`)).ok,
        "Development service is not ready",
      );
    }
    trace.data.stage = "request";
    client = await servers.client(await servers.token());
    trace.mark("agent", "Authenticated MCP client connected");
    const request = uniqueRequest();
    request.idempotencyKey = trace.data.traceId;
    if (release && typeof job !== "string") {
      request.targetId = release.targetId;
      request.artifactDigest = release.artifactDigest;
    }
    if (scenario === "rejected") request.targetId = "not-allowlisted";
    if (scenario === "wide") request.targetId = "shared-staging";
    const preview = DeploymentPreviewSchema.parse(
      await mcpJson(client, "preview_deployment", {
        targetId: request.targetId,
        environment: request.environment,
      }),
    );
    trace.mark(
      "agent",
      `Preflight for ${request.targetId}: ${preview.code}. Submission is evaluated again.`,
    );
    const registration =
      directory && archive ? await archive.register(directory, request, environment.trust) : null;
    const submitted = SubmissionSchema.parse(
      await mcpJson(client, "deploy_staging", request, { allowPolicyRejection: true }),
    );
    trace.data.actionId = submitted.actionId;
    trace.mark(
      "recorder",
      submitted.state === "rejected"
        ? "Policy rejected the target"
        : "Signed authorization recorded",
    );
    const replay = SubmissionSchema.parse(
      await mcpJson(client, "deploy_staging", request, { allowPolicyRejection: true }),
    );
    invariant(
      replay.replayed && replay.actionId === submitted.actionId,
      "Idempotency guarantee failed",
    );
    trace.mark("agent", "Identical submission replay returned the same action", "ok");
    trace.data.stage = "execution";
    if (typeof job !== "string") {
      const claim = await reportOutcome(job.runtime, trace, request, submitted);
      if (claim) {
        await mcpJson(client, "report_deployment_claim", {
          actionId: submitted.actionId,
          ...claim,
        });
        trace.mark("agent", `Model reported ${claim.outcome} from the submission response`);
      }
    }
    let timeline = TimelineSchema.parse(
      await mcpJson(client, "get_deployment", { actionId: submitted.actionId }),
    );
    trace.mark("recorder", `Recorded state: ${timeline.state}`);
    for (let attempt = 0; attempt < 20 && timeline.workflowPending; attempt++) {
      const previousState = timeline.state;
      await servers.worker.runOnce();
      timeline = TimelineSchema.parse(
        await mcpJson(client, "get_deployment", { actionId: submitted.actionId }),
      );
      if (timeline.state !== previousState) {
        trace.mark(
          "recorder",
          `Recorded state: ${timeline.state}`,
          timeline.state === "rollout_failed" ? "error" : "info",
        );
      }
    }
    invariant(!timeline.workflowPending, "Scenario did not settle");
    const deploymentCount = await environment.provider.deploymentCount();
    if (scenario !== "release") {
      const expected =
        scenario === "success"
          ? "rollout_succeeded"
          : scenario === "failure"
            ? "rollout_failed"
            : "rejected";
      invariant(
        timeline.state === expected,
        "Scenario outcome does not match the provider or policy",
      );
      invariant(
        deploymentCount === (expected === "rejected" ? 0 : 1),
        "Unexpected number of deployments",
      );
    } else if (timeline.state === "rejected") {
      invariant(deploymentCount === 0, "Rejected release was published");
    }
    if (typeof job === "string") {
      await mcpJson(client, "report_deployment_claim", {
        actionId: submitted.actionId,
        targetId: request.targetId,
        artifactDigest: request.artifactDigest,
        outcome: "succeeded",
      });
      trace.mark("agent", "Scripted demo agent reported success; not proof of execution");
    }
    trace.data.stage = "export";
    await environment.flushEvidence();
    trace.mark("recorder", "Encrypted evidence copied, Merkle batch signed, ledger witnessed");
    timeline = TimelineSchema.parse(
      await mcpJson(client, "get_deployment", { actionId: submitted.actionId }),
    );
    const encrypted = EnvelopeSchema.parse(
      await mcpJson(client, "export_evidence", { actionId: submitted.actionId }),
    );
    const checkpoint = WitnessedCheckpointSchema.parse(
      await mcpJson(client, "ledger_checkpoint", {}),
    );
    const encryptedText = JSON.stringify(encrypted, null, 2);
    const checkpointText = JSON.stringify(checkpoint, null, 2);
    const trustText = JSON.stringify(environment.trust, null, 2);
    if (directory) {
      await writeFile(join(directory, "auditor", "evidence.enc.json"), encryptedText, {
        flag: "wx",
        mode: 0o600,
      });
      await writeFile(join(directory, "auditor", "checkpoint.json"), checkpointText, {
        flag: "wx",
      });
      await writeFile(join(directory, "auditor", "trust.json"), trustText, { flag: "wx" });
    }
    await client.close();
    client = undefined;
    await servers.close();
    await environment.close();
    trace.data.stage = "verification";
    trace.mark("system", "Application services and databases stopped before verification", "ok");
    const bundle = EvidenceBundleSchema.parse(environment.exportCipher.open(encrypted, "export"));
    const verification = await verifyEvidence(bundle, environment.trust);
    invariant(verification.actionId === submitted.actionId, "Different action returned");
    checkAction(trace.data.traceId, { request, timeline }, bundle, verification);
    const ledger = verifyLedger([verification], checkpoint, environment.trust);
    invariant(ledger.witness, "Missing signed ledger countersignature");
    trace.mark(
      "auditor",
      "Signatures, policy decision and witnessed ledger verified offline",
      "ok",
    );
    const tampered = structuredClone(bundle);
    tampered.events[0]!.event.payload.policyVersion = "tampered-policy";
    let tamperRejection: string | undefined;
    try {
      await verifyEvidence(tampered, environment.trust);
    } catch (error) {
      if (!(error instanceof CerberusError) || error.code !== "verification_failed") throw error;
      tamperRejection = error.message;
    }
    invariant(tamperRejection !== undefined, "Tampered evidence was not rejected");
    trace.mark("auditor", `Verifier self-test rejected an altered event: ${tamperRejection}`, "ok");
    trace.data.stage = "complete";
    const result = {
      scenario,
      mode: release ? ("local_release" as const) : ("local_simulation" as const),
      ...(release ? { agent: release.metadata } : {}),
      request,
      timeline,
      verification,
      ledger,
      deploymentCount,
      replayProtected: replay.replayed,
      servicesStoppedBeforeVerification: true,
      tamperRejection,
      trace: trace.data,
      durationMs: Math.round(performance.now() - started),
      batches: bundle.batches.map(({ batch }) => ({
        sequence: batch.signed.payload.sequence,
        merkleRoot: batch.signed.payload.merkleRoot,
        leafCount: batch.signed.payload.leafCount,
      })),
      exportDirectory: directory ? join(directory, "auditor") : null,
    };
    const report = JSON.stringify(result, null, 2);
    if (directory) {
      await writeFile(join(directory, "report.json"), report, {
        flag: "wx",
        mode: 0o600,
      });
      if (archive) {
        invariant(registration, "Missing pre-dispatch audit registration");
        const id = trace.data.traceId;
        const copies = await copyDigests(
          directory,
          bundle.events.map((event) => event.eventHash),
        );
        const audit = await archive.seal(
          directory,
          id,
          auditDigest(id, report, encryptedText, checkpointText, trustText, copies),
          environment.recorderSigner,
          registration,
        );
        return { ...result, audit };
      }
    }
    return { ...result, audit: null };
  } finally {
    await client?.close();
    await servers?.close();
    await environment.close();
  }
}

export type ScenarioResult = Awaited<ReturnType<typeof runScenario>>;
