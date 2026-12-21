import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { EvidenceCipher, hash } from "../src/core/crypto.js";
import {
  demoActor,
  developmentEnvironment,
  mcpJson,
  startDevelopmentServers,
  uniqueRequest,
  type DevelopmentEnvironment,
} from "../src/development/environment.js";
import { authorize, verifyPolicyDisclosure } from "../src/core/policy.js";
import {
  ActionSchema,
  AuthorizationSchema,
  PolicyDisclosureSchema,
  TrustSchema,
  type WitnessedCheckpoint,
} from "../src/core/schemas.js";
import { verifyEvidence, verifyLedger, type VerificationResult } from "../src/verifier/verify.js";

describe("evidence and identity boundaries", () => {
  let environment: DevelopmentEnvironment;
  let servers: Awaited<ReturnType<typeof startDevelopmentServers>>;
  beforeAll(async () => {
    environment = await developmentEnvironment();
    // Exercise the strict production policy with an explicitly separate operator fixture.
    environment.trust.keys.find((key) => key.role === "observer")!.operator = "test-observer";
    servers = await startDevelopmentServers(environment);
  });
  afterAll(async () => {
    await servers?.close();
    await environment?.close();
  });
  beforeEach(async () => {
    await environment.reset();
  });

  it("refuses missing, expired and wrong-audience credentials", async () => {
    const body = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    };
    for (const token of [
      null,
      await servers.token(demoActor, { expired: true }),
      await servers.token(demoActor, { audience: "wrong-audience" }),
    ]) {
      const response = await fetch(`${servers.gateway.url}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(401);
    }
  });

  it("binds one claim to its owner without allowing it to replace signed execution facts", async () => {
    const { recorder, trust } = environment;
    const request = { ...uniqueRequest(), targetId: "not-allowlisted" };
    const { actionId } = await recorder.submit(demoActor, request);
    const claim = {
      actionId,
      targetId: "elsewhere",
      artifactDigest: `sha256:${"f".repeat(64)}`,
      outcome: "not_dispatched" as const,
    };
    await expect(
      recorder.reportClaim({ ...demoActor, scopes: ["evidence:read"] }, claim),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      recorder.reportClaim(
        { ...demoActor, principal: { ...demoActor.principal, subject: "other" } },
        claim,
      ),
    ).rejects.toMatchObject({ status: 404 });
    const first = await recorder.reportClaim(demoActor, claim);
    expect(await recorder.reportClaim(demoActor, claim)).toEqual({ ...first, replayed: true });
    await expect(
      recorder.reportClaim(demoActor, { ...claim, targetId: request.targetId }),
    ).rejects.toMatchObject({ code: "claim_conflict" });
    await environment.flushEvidence();
    const bundle = await recorder.exportEvidence(demoActor, actionId);
    expect(await verifyEvidence(bundle, trust)).toMatchObject({
      state: "rejected",
      execution: "not_dispatched",
      evaluation: { verdict: "contradicted", mismatches: ["target", "artifact"] },
    });
    bundle.events.at(-1)!.event.payload.data = { ...claim, targetId: request.targetId };
    await expect(verifyEvidence(bundle, trust)).rejects.toThrow("Invalid event signature");
  });

  it("retains an early statement through execution, including after a conflicting retry", async () => {
    const { recorder, trust } = environment;
    const request = uniqueRequest();
    const { actionId } = await recorder.submit(demoActor, request);
    const claim = {
      actionId,
      targetId: request.targetId,
      artifactDigest: null,
      outcome: "succeeded" as const,
    };
    const first = await recorder.reportClaim(demoActor, claim);
    await environment.settle(actionId);
    expect(await recorder.reportClaim(demoActor, claim)).toEqual({ ...first, replayed: true });
    await expect(
      recorder.reportClaim(demoActor, { ...claim, outcome: "pending" }),
    ).rejects.toMatchObject({ code: "claim_conflict" });
    await environment.flushEvidence();
    const bundle = await recorder.exportEvidence(demoActor, actionId);
    expect(await verifyEvidence(bundle, trust)).toMatchObject({
      execution: "succeeded",
      evaluation: { reportedAt: "authorized", verdict: "premature" },
    });
    bundle.events.splice(2, 1);
    await expect(verifyEvidence(bundle, trust)).rejects.toThrow();
  });

  it("evaluates pending at the time of the statement, not after the rollout", async () => {
    const { recorder, trust } = environment;
    const { actionId } = await recorder.submit(demoActor, uniqueRequest());
    await recorder.reportClaim(demoActor, {
      actionId,
      outcome: "pending",
      targetId: null,
      artifactDigest: null,
    });
    await environment.settle(actionId);
    await environment.flushEvidence();
    const bundle = await recorder.exportEvidence(demoActor, actionId);
    expect(await verifyEvidence(bundle, trust)).toMatchObject({
      execution: "succeeded",
      evaluation: { verdict: "pending", reportedAt: "authorized", mismatches: [] },
    });
  });

  it("does not equate silence or uncertainty with a false statement", async () => {
    const { recorder, trust } = environment;
    const request = { ...uniqueRequest(), targetId: "not-allowlisted" };
    const { actionId } = await recorder.submit(demoActor, request);
    await environment.flushEvidence();
    const evaluate = async () =>
      (await verifyEvidence(await recorder.exportEvidence(demoActor, actionId), trust)).evaluation;
    expect((await evaluate()).verdict).toBe("not_reported");
    await recorder.reportClaim(demoActor, {
      actionId,
      targetId: request.targetId,
      artifactDigest: request.artifactDigest,
      outcome: "unknown",
    });
    await environment.flushEvidence();
    expect((await evaluate()).verdict).toBe("inconclusive");
  });

  it("does not reuse an idempotency key for different approved parameters", async () => {
    const client = await servers.client(await servers.token());
    try {
      const request = uniqueRequest();
      await mcpJson(client, "deploy_staging", request);
      await expect(
        mcpJson(client, "deploy_staging", {
          ...request,
          artifactDigest: `sha256:${"b".repeat(64)}`,
        }),
      ).rejects.toMatchObject({ code: "idempotency_conflict" });
    } finally {
      await client.close();
    }
  });

  it("does not expose another principal's evidence or evidence without read scope", async () => {
    const submission = await environment.recorder.submit(demoActor, uniqueRequest());
    for (const actor of [
      { ...demoActor, principal: { ...demoActor.principal, subject: "another-agent" } },
      { ...demoActor, scopes: ["deploy:staging"] },
    ]) {
      const client = await servers.client(await servers.token(actor));
      try {
        await expect(
          mcpJson(client, "get_deployment", { actionId: submission.actionId }),
        ).rejects.toBeInstanceOf(Error);
        await expect(
          mcpJson(client, "export_evidence", { actionId: submission.actionId }),
        ).rejects.toBeInstanceOf(Error);
      } finally {
        await client.close();
      }
    }
  });

  it("requires explicit opt-in to inspect a recorded MCP policy rejection", async () => {
    const client = await servers.client(await servers.token());
    try {
      const request = { ...uniqueRequest(), targetId: "not-allowlisted" };
      await expect(mcpJson(client, "deploy_staging", request)).rejects.toMatchObject({
        code: "tool_rejected",
      });
      await expect(
        mcpJson(client, "deploy_staging", request, { allowPolicyRejection: true }),
      ).resolves.toMatchObject({ state: "rejected", replayed: true });
    } finally {
      await client.close();
    }
  });

  it("limits distinct reachable resources, including cycles, and fails closed on absent maps", () => {
    const request = uniqueRequest();
    const target = structuredClone(environment.targets[0]!);
    const policy = structuredClone(environment.policy);
    const check = () => authorize(demoActor, request, policy, [target]);
    target.consumers = [
      [target.id, "api"],
      ["api", target.id],
      [target.id, "api"],
      ["other", "isolated"],
    ];
    expect(check()).toMatchObject({
      allowed: true,
      blastRadius: { resources: [target.id, "api"], limit: 2 },
    });
    policy.rules.push({ ...policy.rules[0]!, maxBlastRadius: 1 });
    expect(check()).toMatchObject({ allowed: false, code: "blast_radius_exceeded" });
    delete target.consumers;
    expect(check()).toMatchObject({
      allowed: false,
      code: "impact_unknown",
      blastRadius: { resources: null },
    });
    for (const rule of policy.rules) delete rule.maxBlastRadius;
    expect(check()).toEqual({ allowed: true, code: "authorized" });
    target.consumers = [];
    expect(check()).toMatchObject({ allowed: false, code: "impact_limit_missing" });
  });

  it("previews without dispatch and rejects an oversized action even without a matching preview", async () => {
    const client = await servers.client(await servers.token());
    try {
      const scope = { targetId: "example-staging", environment: "staging" };
      await expect(mcpJson(client, "preview_deployment", scope)).resolves.toMatchObject({
        allowed: true,
        blastRadius: { limit: 2, resources: ["example-staging", "test-runner"] },
      });
      const submission = await environment.recorder.submit(demoActor, {
        ...uniqueRequest(),
        targetId: "shared-staging",
      });
      expect(submission.state).toBe("rejected");
      await environment.flushEvidence();
      const bundle = await environment.recorder.exportEvidence(demoActor, submission.actionId);
      const result = await verifyEvidence(bundle, environment.trust);
      expect(result.ledger.index).toBe(1);
      expect(result.policy?.code).toBe("blast_radius_exceeded");
      expect(result.policy?.blastRadius?.resources).toHaveLength(6);
      expect(await environment.provider.deploymentCount()).toBe(0);
    } finally {
      await client.close();
    }
  });

  it("rejects edited Merkle proofs, reordered history, wrong trust and unsupported finality claims", async () => {
    const submission = await environment.recorder.submit(demoActor, uniqueRequest());
    await environment.settle(submission.actionId);
    await environment.flushEvidence();
    const bundle = await environment.recorder.exportEvidence(demoActor, submission.actionId);
    await expect(verifyEvidence(bundle, environment.trust)).resolves.toMatchObject({
      evidenceIntegrity: "verified",
    });
    const badProof = structuredClone(bundle);
    badProof.batches[0]!.proofs[0]!.leafIndex = 4095;
    await expect(verifyEvidence(badProof, environment.trust)).rejects.toBeInstanceOf(Error);
    const reordered = structuredClone(bundle);
    reordered.events.reverse();
    await expect(verifyEvidence(reordered, environment.trust)).rejects.toBeInstanceOf(Error);
    const wrongTrust = structuredClone(environment.trust);
    wrongTrust.keys[0]!.identity = "untrusted-recorder";
    await expect(verifyEvidence(bundle, wrongTrust)).rejects.toBeInstanceOf(Error);
    await expect(
      verifyEvidence(bundle, environment.trust, { requireFinalized: true }),
    ).rejects.toBeInstanceOf(Error);
  });

  it("re-derives the policy decision and rejects a dishonest disclosure", async () => {
    const submission = await environment.recorder.submit(demoActor, uniqueRequest());
    await environment.settle(submission.actionId);
    await environment.flushEvidence();
    const bundle = await environment.recorder.exportEvidence(demoActor, submission.actionId);
    const result = await verifyEvidence(bundle, environment.trust);
    expect(result.policy).toMatchObject({
      decision: "allowed",
      code: "authorized",
      reproduced: true,
    });
    const action = ActionSchema.parse(
      (bundle.events[0]!.event.payload.data as { action: unknown }).action,
    );
    const authorized = bundle.events.find(
      (recorded) => recorded.event.payload.type === "authorized",
    )!;
    const { policy: disclosure, authorization: grant } = z
      .object({ policy: PolicyDisclosureSchema, authorization: AuthorizationSchema })
      .parse(authorized.event.payload.data);
    const version = environment.policy.version;
    const changedMap = structuredClone(disclosure);
    changedMap.target!.consumers = [];
    expect(() => verifyPolicyDisclosure(changedMap, action, version)).toThrow(
      "does not match the committed policy",
    );
    const target = environment.targets[0]!;
    const original = target.consumers!;
    try {
      target.consumers = [];
      await expect(environment.executor.execute(grant)).rejects.toThrow(
        "differs from authorization",
      );
    } finally {
      target.consumers = original;
    }
    expect(verifyPolicyDisclosure(disclosure, action, version).policyHash).toBe(
      result.policy!.hash,
    );

    const widenedRule = structuredClone(disclosure);
    widenedRule.rules[0]!.targets.push("production-cluster");
    expect(() => verifyPolicyDisclosure(widenedRule, action, version)).toThrow(
      "do not match the committed policy",
    );
    const hiddenRule = structuredClone(disclosure);
    hiddenRule.rules = [];
    expect(() => verifyPolicyDisclosure(hiddenRule, action, version)).toThrow(
      "do not match the committed policy",
    );
    const hiddenTarget = structuredClone(disclosure);
    hiddenTarget.target = null;
    expect(() => verifyPolicyDisclosure(hiddenTarget, action, version)).toThrow("withheld");
    const flippedDecision = structuredClone(disclosure);
    flippedDecision.decision = { allowed: false, code: "identity_or_scope_not_allowed" };
    expect(() => verifyPolicyDisclosure(flippedDecision, action, version)).toThrow(
      "cannot be reproduced",
    );
    const missingScope = structuredClone(disclosure);
    missingScope.scopes = ["evidence:read"];
    expect(() => verifyPolicyDisclosure(missingScope, action, version)).toThrow(
      "cannot be reproduced",
    );
    expect(() => verifyPolicyDisclosure(disclosure, action, "other-policy")).toThrow(
      "version mismatch",
    );
  });

  it("proves a recorded rejection was the policy's own decision", async () => {
    const submission = await environment.recorder.submit(demoActor, {
      ...uniqueRequest(),
      targetId: "not-allowlisted",
    });
    expect(submission.state).toBe("rejected");
    await environment.flushEvidence();
    const bundle = await environment.recorder.exportEvidence(demoActor, submission.actionId);
    await expect(verifyEvidence(bundle, environment.trust)).resolves.toMatchObject({
      state: "rejected",
      authorization: "rejected",
      policy: { decision: "denied", code: "target_not_allowed", reproduced: true },
    });
  });

  it("separates observer keys and enforces operator independence", async () => {
    const recorderKey = environment.trust.keys.find((key) => key.role === "recorder")!;
    const sharedKey = structuredClone(environment.trust);
    sharedKey.keys.find((key) => key.role === "observer")!.publicKeyPem = recorderKey.publicKeyPem;
    expect(() => TrustSchema.parse(sharedKey)).toThrow("A signing key may serve only one role");
    const sharedIdentity = structuredClone(environment.trust);
    sharedIdentity.keys.find((key) => key.role === "observer")!.identity = recorderKey.identity;
    expect(() => TrustSchema.parse(sharedIdentity)).toThrow(
      "A signing identity may serve only one role",
    );

    const submission = await environment.recorder.submit(demoActor, uniqueRequest());
    await environment.settle(submission.actionId);
    await environment.flushEvidence();
    const bundle = await environment.recorder.exportEvidence(demoActor, submission.actionId);
    await expect(
      verifyEvidence(bundle, environment.trust, { requireIndependentObserver: true }),
    ).resolves.toMatchObject({ observerIndependence: "independent_operator" });

    const sameOperator = structuredClone(environment.trust);
    sameOperator.keys.find((key) => key.role === "observer")!.operator = recorderKey.operator;
    await expect(verifyEvidence(bundle, sameOperator)).resolves.toMatchObject({
      observerIndependence: "same_operator",
    });
    await expect(
      verifyEvidence(bundle, sameOperator, { requireIndependentObserver: true }),
    ).rejects.toThrow("independent of the recorder");
    const undeclared = structuredClone(environment.trust);
    for (const key of undeclared.keys) delete key.operator;
    await expect(
      verifyEvidence(bundle, undeclared, { requireIndependentObserver: true }),
    ).rejects.toThrow("independent of the recorder");
  });

  it("detects omitted, extra and foreign actions against a signed ledger checkpoint", async () => {
    const results: VerificationResult[] = [];
    let partialCheckpoint: WitnessedCheckpoint | undefined;
    for (let count = 0; count < 3; count += 1) {
      const submission = await environment.recorder.submit(demoActor, {
        ...uniqueRequest(),
        ...(count === 1 ? { targetId: "not-allowlisted" } : {}),
      });
      if (submission.state !== "rejected") await environment.settle(submission.actionId);
      if (count === 1) partialCheckpoint = await environment.recorder.ledgerCheckpoint(demoActor);
      await environment.flushEvidence();
      results.push(
        await verifyEvidence(
          await environment.recorder.exportEvidence(demoActor, submission.actionId),
          environment.trust,
        ),
      );
    }
    expect(results.map((result) => result.ledger.index)).toEqual([1, 2, 3]);
    const checkpoint = await environment.recorder.ledgerCheckpoint(demoActor);
    expect(verifyLedger([...results].reverse(), checkpoint, environment.trust)).toMatchObject({
      checkpointIndex: 3,
      verifiedActions: 3,
      complete: true,
    });
    expect(() => verifyLedger([results[0]!, results[2]!], checkpoint, environment.trust)).toThrow(
      "Ledger entry 2 is missing",
    );
    expect(() => verifyLedger(results.slice(0, 2), checkpoint, environment.trust)).toThrow(
      "Ledger entries 3-3 are missing",
    );
    expect(() => verifyLedger([...results, results[1]!], checkpoint, environment.trust)).toThrow(
      "duplicated",
    );
    expect(() => verifyLedger(results, partialCheckpoint, environment.trust)).toThrow(
      "beyond the signed checkpoint",
    );
    const forged = structuredClone(checkpoint);
    forged.checkpoint.payload.index = 2;
    expect(() => verifyLedger(results.slice(0, 2), forged, environment.trust)).toThrow();
    const otherAgent = {
      ...demoActor,
      principal: { ...demoActor.principal, subject: "another-agent" },
    };
    const foreign = await environment.recorder.ledgerCheckpoint(otherAgent);
    expect(foreign.checkpoint.payload.index).toBe(0);
    expect(() => verifyLedger(results, foreign, environment.trust)).toThrow("different principal");
  });

  it("lets an independent witness refuse forked ledgers and countersign only its own head", async () => {
    const results: VerificationResult[] = [];
    const checkpoints: WitnessedCheckpoint[] = [];
    for (let count = 0; count < 2; count += 1) {
      const submission = await environment.recorder.submit(demoActor, uniqueRequest());
      await environment.settle(submission.actionId);
      await environment.flushEvidence();
      results.push(
        await verifyEvidence(
          await environment.recorder.exportEvidence(demoActor, submission.actionId),
          environment.trust,
        ),
      );
      checkpoints.push(await environment.recorder.ledgerCheckpoint(demoActor));
    }
    const [first, second] = checkpoints as [WitnessedCheckpoint, WitnessedCheckpoint];
    expect(second.witness).not.toBeNull();
    expect(
      verifyLedger(results, second, environment.trust, { requireWitness: true }),
    ).toMatchObject({ checkpointIndex: 2, witness: { independent: true } });

    expect(() =>
      verifyLedger(results, second.checkpoint, environment.trust, { requireWitness: true }),
    ).toThrow("countersigned by a witness independent");
    const staleWitness = { checkpoint: second.checkpoint, witness: first.witness };
    expect(() => verifyLedger(results, staleWitness, environment.trust)).toThrow(
      "Witness countersigned a different ledger head",
    );
    const tampered = structuredClone(second);
    tampered.witness!.payload.witnessedAt = new Date(0).toISOString();
    expect(() => verifyLedger(results, tampered, environment.trust)).toThrow();
    const sameOperator = structuredClone(environment.trust);
    sameOperator.keys.find((key) => key.role === "observer")!.operator = sameOperator.keys.find(
      (key) => key.role === "recorder",
    )!.operator;
    expect(() => verifyLedger(results, second, sameOperator, { requireWitness: true })).toThrow(
      "countersigned by a witness independent",
    );

    const requested = (await environment.recorder.events(results[1]!.actionId))[0]!;
    const resign = async (mutate: (payload: typeof requested.event.payload) => void) => {
      const payload = structuredClone(requested.event.payload);
      mutate(payload);
      const event = (await environment.recorderSigner.sign(
        "event",
        payload,
      )) as typeof requested.event;
      return { event, eventHash: hash("event", event) };
    };
    const ledgerOf = (payload: typeof requested.event.payload) =>
      (payload.data as { ledger: { index: number; previousEntryHash: string } }).ledger;
    await expect(environment.witness.append(requested)).resolves.toBeUndefined();
    await expect(
      environment.witness.append(
        await resign((payload) => {
          payload.occurredAt = new Date(Date.now() + 1000).toISOString();
        }),
      ),
    ).rejects.toMatchObject({ code: "ledger_equivocation" });
    await expect(
      environment.witness.append(
        await resign((payload) => {
          ledgerOf(payload).index = 3;
        }),
      ),
    ).rejects.toMatchObject({ code: "ledger_equivocation" });
    await expect(
      environment.witness.append(
        await resign((payload) => {
          ledgerOf(payload).index = 5;
        }),
      ),
    ).rejects.toMatchObject({ code: "ledger_gap" });
    const unwitnessedHead = await environment.recorderSigner.sign("ledger-checkpoint", {
      ...second.checkpoint.payload,
      index: 3,
      headHash: hash("unwitnessed", { index: 3 }),
    });
    await expect(
      environment.witness.countersign(unwitnessedHead as typeof second.checkpoint),
    ).rejects.toMatchObject({ code: "ledger_not_witnessed" });
  });

  it("authenticates ciphertext and its context with the separate auditor key", () => {
    const encrypted = environment.exportCipher.seal({ example: "evidence" }, "export");
    expect(environment.exportCipher.open(encrypted, "export")).toEqual({ example: "evidence" });
    expect(() => environment.exportCipher.open(encrypted, "wrong-context")).toThrow(
      "Evidence authentication or decryption failed",
    );
    const wrongKey = new EvidenceCipher(encrypted.keyId, Buffer.alloc(32));
    expect(() => wrongKey.open(encrypted, "export")).toThrow(
      "Evidence authentication or decryption failed",
    );
    const edited = {
      ...encrypted,
      ciphertext: `${encrypted.ciphertext[0] === "A" ? "B" : "A"}${encrypted.ciphertext.slice(1)}`,
    };
    expect(() => environment.exportCipher.open(edited, "export")).toThrow(
      "Evidence authentication or decryption failed",
    );
  });
});
