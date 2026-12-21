import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { EvidenceCipher, generateSigningKey, LocalSigner, type Envelope } from "../core/crypto.js";
import { CerberusError, invariant } from "../core/errors.js";
import { authorize } from "../core/policy.js";
import {
  PolicySchema,
  TargetsSchema,
  TrustSchema,
  type Actor,
  type DeploymentRequest,
  type Trust,
} from "../core/schemas.js";
import { ProtectedExecutor } from "../executor/executor.js";
import { SimulatedProvider } from "../executor/simulator.js";
import { JwtAuthenticator } from "../gateway/auth.js";
import { gatewayApp } from "../gateway/mcp.js";
import { statelessTransport } from "../gateway/transport.js";
import { jsonApp, listen, ProtectedHttpClient, type RunningServer } from "../http/common.js";
import { executorApp, RemoteExecutor } from "../http/executor.js";
import { observerApp, RemoteObserver, RemoteWitness } from "../http/observer.js";
import { recorderApp, RemoteRecorder } from "../http/recorder.js";
import { DevelopmentDatabase } from "../infra/database.js";
import { DevelopmentFileStore, type EvidenceStore } from "../infra/evidence-store.js";
import { IndependentObserver } from "../observer/observer.js";
import { FileObserver } from "../observer/file.js";
import { LedgerWitnessService, MemoryWitnessStore } from "../observer/witness.js";
import { Recorder, SubmissionSchema } from "../recorder/recorder.js";
import { OutboxWorker } from "../recorder/worker.js";
import type { ReleaseProvider } from "./release.js";
import type { ScenarioTrace } from "./trace.js";

export const demoActor: Actor = {
  principal: { tenantId: "demo-tenant", subject: "demo-agent", delegationRef: null },
  scopes: ["deploy:staging", "evidence:read"],
};
export const demoRequest: DeploymentRequest = {
  targetId: "example-staging",
  environment: "staging",
  artifactDigest: `sha256:${"a".repeat(64)}`,
  idempotencyKey: "demo-deployment-0001",
};

export class MemoryEvidenceStore implements EvidenceStore {
  readonly objects = new Map<string, string>();

  put(eventHash: string, envelope: Envelope): Promise<void> {
    const value = JSON.stringify(envelope);
    const previous = this.objects.get(eventHash);
    invariant(previous === undefined || previous === value, "Immutable evidence object changed");
    this.objects.set(eventHash, value);
    return Promise.resolve();
  }
}

function developmentPolicy(release: boolean) {
  const actor: Actor = release
    ? { ...demoActor, principal: { ...demoActor.principal, subject: "local-release-agent" } }
    : demoActor;
  const targetId = release ? "local-staging" : demoRequest.targetId;
  const policy = PolicySchema.parse({
    schemaVersion: 1,
    version: "staging-policy-v2",
    authorizationTtlSeconds: 300,
    rules: [
      {
        tenantId: actor.principal.tenantId,
        subject: actor.principal.subject,
        requiredScope: "deploy:staging",
        targets: [targetId, "shared-staging"],
        maxBlastRadius: 2,
      },
    ],
  });
  const base = {
    environment: "staging",
    namespace: "staging",
    container: "app",
    repository: "registry.example.com/example",
    rolloutTimeoutSeconds: 60,
  };
  const targets = TargetsSchema.parse([
    {
      ...base,
      id: targetId,
      deployment: "example",
      consumers: release ? [] : [[targetId, "test-runner"]],
    },
    {
      ...base,
      id: "shared-staging",
      deployment: "shared",
      consumers: [
        ["shared-staging", "release-feed"],
        ["shared-staging", "help-center"],
        ["release-feed", "email-preview"],
        ["release-feed", "status-page"],
        ["help-center", "support-portal"],
        ["release-feed", "support-portal"],
      ],
    },
  ]);
  return { actor, policy, targets };
}

export function developmentPreviews(release: boolean) {
  const { actor, policy, targets } = developmentPolicy(release);
  return Object.fromEntries(
    targets.map(
      ({ id, environment }) =>
        [id, authorize(actor, { targetId: id, environment }, policy, targets)] as const,
    ),
  );
}

export async function developmentEnvironment(
  options: {
    directory?: string;
    outcome?: "succeed" | "fail" | "pending";
    store?: EvidenceStore;
    releaseProvider?: ReleaseProvider;
  } = {},
) {
  const { actor, policy, targets } = developmentPolicy(Boolean(options.releaseProvider));
  const recorderKey = generateSigningKey();
  const executorKey = generateSigningKey();
  const observerKey = generateSigningKey();
  const keys = [
    { role: "recorder" as const, pair: recorderKey },
    { role: "executor" as const, pair: executorKey },
    { role: "observer" as const, pair: observerKey },
  ];
  const trust: Trust = TrustSchema.parse({
    schemaVersion: 1,
    keys: keys.map(({ role, pair }) => ({
      keyId: `${role}-dev-v1`,
      role,
      identity: `cerberus-${role}`,
      operator: "local-development",
      publicKeyPem: pair.publicKeyPem,
      validFrom: new Date(Date.now() - 60000).toISOString(),
      validUntil: null,
    })),
    chain: null,
  });
  const recorderSigner = new LocalSigner(
    "recorder-dev-v1",
    "cerberus-recorder",
    recorderKey.privateKeyPem,
  );
  const executorSigner = new LocalSigner(
    "executor-dev-v1",
    "cerberus-executor",
    executorKey.privateKeyPem,
  );
  const observerSigner = new LocalSigner(
    "observer-dev-v1",
    "cerberus-observer",
    observerKey.privateKeyPem,
  );
  const recorderEncryption = randomBytes(32);
  const executorEncryption = randomBytes(32);
  const exportKey = randomBytes(32);
  if (options.directory) {
    for (const { role } of keys) {
      const directory = join(options.directory, role);
      await mkdir(directory, { recursive: true, mode: 0o700 });
    }
    await mkdir(join(options.directory, "auditor"), { recursive: true, mode: 0o700 });
    await writeFile(
      join(options.directory, "auditor", "export-key.txt"),
      exportKey.toString("hex"),
      { flag: "wx", mode: 0o600 },
    );
  }
  const recorderDatabase = new DevelopmentDatabase(
    options.directory ? join(options.directory, "recorder", "database") : undefined,
  );
  const executorDatabase = new DevelopmentDatabase(
    options.directory ? join(options.directory, "executor", "database") : undefined,
  );
  const providerDatabase = options.releaseProvider
    ? undefined
    : new DevelopmentDatabase(
        options.directory ? join(options.directory, "staging-destination") : undefined,
      );
  const provider =
    options.releaseProvider ??
    new SimulatedProvider(providerDatabase!, options.outcome ?? "succeed");
  if (provider instanceof SimulatedProvider) await provider.initialize();
  const store =
    options.store ??
    (options.directory
      ? new DevelopmentFileStore(join(options.directory, "immutable-evidence"))
      : new MemoryEvidenceStore());
  const witnessStore = new MemoryWitnessStore();
  const witness = new LedgerWitnessService(observerSigner, trust, witnessStore);
  const recorder = new Recorder(
    recorderDatabase,
    new EvidenceCipher("recorder-encryption-v1", recorderEncryption),
    recorderSigner,
    policy,
    targets,
    store,
    null,
    witness,
  );
  const executor = new ProtectedExecutor(
    executorDatabase,
    new EvidenceCipher("executor-encryption-v1", executorEncryption),
    executorSigner,
    trust,
    targets,
    provider,
  );
  await Promise.all([recorder.initialize(), executor.initialize()]);
  const reader =
    options.releaseProvider && options.directory ? new FileObserver(options.directory) : provider;
  const observer = new IndependentObserver(reader, observerSigner, trust, targets);
  const worker = new OutboxWorker(recorder, executor, observer, trust, 0);
  let closed = false;
  return {
    actor,
    recorder,
    executor,
    observer,
    witness,
    provider,
    worker,
    policy,
    targets,
    trust,
    exportKey,
    exportCipher: new EvidenceCipher("auditor-export-v1", exportKey),
    recorderSigner,
    executorSigner,
    recorderDatabase,
    executorDatabase,
    providerDatabase,
    async flushEvidence() {
      let copied: number;
      do {
        copied = await recorder.copyEvidence();
      } while (copied > 0);
      let batch: number | null;
      do {
        batch = await recorder.createBatch();
      } while (batch !== null);
      let witnessed: number;
      do {
        witnessed = await recorder.witnessLedger();
      } while (witnessed > 0);
    },
    async settle(actionId: string) {
      for (let attempt = 0; attempt < 20; attempt++) {
        const timeline = await recorder.get(actor, actionId);
        if (!timeline.workflowPending) return timeline;
        if (timeline.manualResolutionRequired) return timeline;
        await worker.runOnce();
      }
      throw new CerberusError(
        "demo_did_not_settle",
        "Development action did not reach a settled state",
        500,
      );
    },
    async reset() {
      await recorderDatabase.exec(
        "TRUNCATE ledger_witness_outbox, principal_ledgers, anchor_transactions, outbox, events, batches, actions RESTART IDENTITY CASCADE",
      );
      witnessStore.clear();
      await executorDatabase.exec("TRUNCATE target_locks, journal RESTART IDENTITY CASCADE");
      await providerDatabase?.exec("TRUNCATE simulated_operations RESTART IDENTITY");
    },
    async close() {
      if (closed) return;
      closed = true;
      await Promise.all([
        recorderDatabase.close(),
        executorDatabase.close(),
        providerDatabase?.close(),
      ]);
    },
  };
}

export type DevelopmentEnvironment = Awaited<ReturnType<typeof developmentEnvironment>>;

export async function startDevelopmentServers(
  environment: DevelopmentEnvironment,
  trace?: ScenarioTrace,
) {
  const issuerKey = await generateKeyPair("EdDSA", { extractable: true });
  const jwk = await exportJWK(issuerKey.publicKey);
  const issuerApp = jsonApp();
  issuerApp.get("/.well-known/jwks.json", (_request, response) =>
    response.json({ keys: [{ ...jwk, alg: "EdDSA", use: "sig", kid: "development-issuer" }] }),
  );
  const issuer = await listen(issuerApp);
  const executorToken = randomBytes(32).toString("hex");
  const recorderToken = randomBytes(32).toString("hex");
  const observerToken = randomBytes(32).toString("hex");
  const executorServer = await listen(
    executorApp(environment.executor, environment.executorDatabase, executorToken),
  );
  const observerServer = await listen(
    observerApp(environment.observer, observerToken, environment.witness),
  );
  environment.recorder.useWitness(
    new RemoteWitness(
      new ProtectedHttpClient(
        observerServer.url,
        observerToken,
        true,
        trace?.fetch("recorder", "observer"),
      ),
    ),
  );
  const recorderServer = await listen(
    recorderApp(environment.recorder, recorderToken, environment.exportCipher),
  );
  const recorderClient = new RemoteRecorder(
    new ProtectedHttpClient(
      recorderServer.url,
      recorderToken,
      true,
      trace?.fetch("gateway", "recorder"),
    ),
  );
  const gateway = await listen(
    gatewayApp(
      new JwtAuthenticator(
        issuer.url,
        "cerberus-gateway",
        `${issuer.url}/.well-known/jwks.json`,
        true,
      ),
      recorderClient,
    ),
  );
  const worker = new OutboxWorker(
    environment.recorder,
    new RemoteExecutor(
      new ProtectedHttpClient(
        executorServer.url,
        executorToken,
        true,
        trace?.fetch("recorder", "executor"),
      ),
    ),
    new RemoteObserver(
      new ProtectedHttpClient(
        observerServer.url,
        observerToken,
        true,
        trace?.fetch("recorder", "observer"),
      ),
    ),
    environment.trust,
    0,
  );
  const servers: RunningServer[] = [
    gateway,
    recorderServer,
    executorServer,
    observerServer,
    issuer,
  ];
  let closed = false;
  return {
    gateway,
    recorderServer,
    executorServer,
    observerServer,
    worker,
    async token(
      actor: Actor = environment.actor,
      overrides: { audience?: string; expired?: boolean } = {},
    ) {
      return new SignJWT({ tid: actor.principal.tenantId, scope: actor.scopes.join(" ") })
        .setProtectedHeader({ alg: "EdDSA", kid: "development-issuer" })
        .setSubject(actor.principal.subject)
        .setIssuer(issuer.url)
        .setAudience(overrides.audience ?? "cerberus-gateway")
        .setIssuedAt()
        .setExpirationTime(overrides.expired ? Math.floor(Date.now() / 1000) - 60 : "15m")
        .sign(issuerKey.privateKey);
    },
    async client(token: string) {
      const client = new Client({ name: environment.actor.principal.subject, version: "0.1.0" });
      await client.connect(
        statelessTransport(
          new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp`), {
            requestInit: { headers: { Authorization: `Bearer ${token}` } },
            ...(trace ? { fetch: trace.fetch("agent", "gateway") } : {}),
          }),
        ),
      );
      return client;
    },
    async close() {
      if (closed) return;
      closed = true;
      await Promise.all(servers.map((server) => server.close()));
    },
  };
}

export async function mcpJson(
  client: Client,
  name: string,
  parameters: Record<string, unknown>,
  options: { allowPolicyRejection?: boolean } = {},
): Promise<unknown> {
  const result = z
    .object({
      isError: z.boolean().optional(),
      content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
    })
    .passthrough()
    .parse(await client.callTool({ name, arguments: parameters }));
  invariant(result.content[0] !== undefined, "MCP returned no tool result");
  const value: unknown = JSON.parse(result.content[0].text);
  if (result.isError) {
    if (options.allowPolicyRejection && name === "deploy_staging") {
      const submission = SubmissionSchema.safeParse(value);
      if (submission.success && submission.data.state === "rejected") return submission.data;
    }
    const error = z
      .object({ error: z.object({ code: z.string(), message: z.string() }) })
      .safeParse(value);
    if (error.success) throw new CerberusError(error.data.error.code, error.data.error.message);
    throw new CerberusError("tool_rejected", "Protected tool rejected the request", 403);
  }
  return value;
}

export function uniqueRequest(): DeploymentRequest {
  return { ...demoRequest, idempotencyKey: randomUUID() };
}
