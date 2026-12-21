import { z } from "zod";
import { canonical, hash, verifySignature, ZERO_HASH } from "../core/crypto.js";
import { invariant } from "../core/errors.js";
import { verifyProof } from "../core/merkle.js";
import { assertTransition, isTerminal, verifyPolicyDisclosure } from "../core/policy.js";
import {
  ActionSchema,
  AgentClaimSchema,
  AuthorizationSchema,
  EvidenceBundleSchema,
  LedgerCheckpointSchema,
  LedgerEntrySchema,
  ObservationSchema,
  PolicyDisclosureSchema,
  ReceiptSchema,
  TrustSchema,
  WitnessedCheckpointSchema,
  type Action,
  type AgentClaim,
  type Authorization,
  type Batch,
  type DeploymentPreview,
  type Observation,
  type Receipt,
  type State,
  type Trust,
} from "../core/schemas.js";

export interface ChainVerification {
  status: "pending" | "submitted" | "included" | "finalized";
  blockNumber: number | null;
}
export interface ChainWitness {
  verify(batch: Batch, trust: Trust): Promise<ChainVerification>;
}
export interface SignerSummary {
  keyId: string;
  identity: string;
  operator: string | null;
}
export interface VerificationResult {
  actionId: string;
  principal: { tenantId: string; subject: string };
  state: State;
  evidenceIntegrity: "verified";
  authorization: "verified" | "rejected" | "not_present";
  policy: {
    version: string;
    hash: string;
    decision: "allowed" | "denied";
    code: string;
    reproduced: true;
    blastRadius?: NonNullable<DeploymentPreview["blastRadius"]>;
  } | null;
  execution: "not_dispatched" | "accepted" | "succeeded" | "failed" | "unknown";
  evaluation: {
    claim: AgentClaim | null;
    verdict:
      | "not_reported"
      | "consistent"
      | "consistent_same_operator"
      | "contradicted"
      | "inconclusive"
      | "premature"
      | "pending";
    reportedAt: State | null;
    mismatches: string[];
  };
  anchoring: "not_verified" | "pending" | "submitted" | "included" | "finalized";
  signers: { recorder: SignerSummary; executor: SignerSummary[]; observer: SignerSummary[] };
  observerIndependence: "not_observed" | "independent_operator" | "same_operator" | "undeclared";
  ledger: { index: number; previousEntryHash: string; entryHash: string };
  eventCount: number;
}

function signerSummary(trust: Trust, keyId: string): SignerSummary {
  const key = trust.keys.find((candidate) => candidate.keyId === keyId);
  invariant(key !== undefined, `Untrusted signing key: ${keyId}`);
  return { keyId: key.keyId, identity: key.identity, operator: key.operator ?? null };
}

function addSigner(list: SignerSummary[], signer: SignerSummary): void {
  if (!list.some((existing) => existing.keyId === signer.keyId)) list.push(signer);
}

function observerIndependence(
  signers: VerificationResult["signers"],
): VerificationResult["observerIndependence"] {
  if (signers.observer.length === 0) return "not_observed";
  const controlled = [signers.recorder, ...signers.executor];
  if ([...controlled, ...signers.observer].some((signer) => signer.operator === null))
    return "undeclared";
  const controllers = new Set(controlled.map((signer) => signer.operator));
  return signers.observer.some((signer) => controllers.has(signer.operator))
    ? "same_operator"
    : "independent_operator";
}

export function verifyAuthorization(authorization: Authorization, trust: Trust): void {
  const payload = authorization.payload;
  verifySignature(
    "authorization",
    authorization,
    trust,
    "recorder",
    payload.recorderIdentity,
    payload.issuedAt,
  );
  invariant(
    payload.actionHash === hash("action", payload.action),
    "Authorization action hash mismatch",
  );
  invariant(payload.expiresAt > payload.issuedAt, "Invalid authorization interval");
}

export function verifyExecutorReceipt(
  receipt: Receipt,
  action: Action,
  authorization: Authorization,
  trust: Trust,
): void {
  const payload = receipt.payload;
  verifySignature(
    "receipt",
    receipt,
    trust,
    "executor",
    payload.executorIdentity,
    payload.recordedAt,
  );
  invariant(payload.actionId === action.actionId, "Receipt action ID mismatch");
  invariant(payload.actionHash === hash("action", action), "Receipt action hash mismatch");
  invariant(
    payload.authorizationHash === hash("authorization", authorization),
    "Receipt authorization mismatch",
  );
  invariant(payload.targetId === action.request.targetId, "Receipt target mismatch");
  invariant(payload.recordedAt >= authorization.payload.issuedAt, "Receipt predates authorization");
  if (payload.operation !== null) {
    invariant(
      payload.operation.artifactDigest === action.request.artifactDigest,
      "Receipt artifact mismatch",
    );
  }
  if (payload.status === "provider_accepted") {
    invariant(payload.operation !== null && payload.code === null, "Incomplete acceptance receipt");
  }
}

export function verifyObserverObservation(
  observation: Observation,
  action: Action,
  acceptedReceipt: Receipt,
  trust: Trust,
): void {
  const payload = observation.payload;
  verifySignature(
    "observation",
    observation,
    trust,
    "observer",
    payload.observerIdentity,
    payload.observedAt,
  );
  invariant(payload.actionId === action.actionId, "Observation action ID mismatch");
  invariant(payload.actionHash === hash("action", action), "Observation action hash mismatch");
  invariant(payload.targetId === action.request.targetId, "Observation target mismatch");
  invariant(
    payload.observedAt >= acceptedReceipt.payload.recordedAt,
    "Observation predates acceptance",
  );
  if (payload.status !== "outcome_unknown") {
    invariant(
      canonical(payload.operation) === canonical(acceptedReceipt.payload.operation),
      "Observation does not refer to the accepted operation",
    );
  }
}

export async function verifyEvidence(
  bundleValue: unknown,
  trustValue: unknown,
  options: {
    chainWitness?: ChainWitness;
    requireFinalized?: boolean;
    requireIndependentObserver?: boolean;
  } = {},
): Promise<VerificationResult> {
  const bundle = EvidenceBundleSchema.parse(bundleValue);
  const trust = TrustSchema.parse(trustValue);
  const first = bundle.events[0]!;
  invariant(first.event.payload.type === "requested", "Evidence must start with the exact request");
  const requested = z
    .object({ action: ActionSchema, ledger: LedgerEntrySchema })
    .strict()
    .parse(first.event.payload.data);
  const action = requested.action;
  const actionHash = hash("action", action);
  const signers: VerificationResult["signers"] = {
    recorder: signerSummary(trust, first.event.keyId),
    executor: [],
    observer: [],
  };
  let policy: VerificationResult["policy"] = null;
  let previousHash = ZERO_HASH;
  let previousTimestamp = "";
  let state: State = "requested";
  let authorization: Authorization | undefined;
  let acceptedReceipt: Receipt | undefined;
  let dispatched = false;
  let claim: AgentClaim | null = null;
  let reportedAt: State | null = null;
  const eventHashes = new Set<string>();
  for (const [index, recorded] of bundle.events.entries()) {
    const { event, eventHash } = recorded;
    const payload = event.payload;
    verifySignature(
      "event",
      event,
      trust,
      "recorder",
      payload.recorderIdentity,
      payload.occurredAt,
    );
    invariant(hash("event", event) === eventHash, "Event hash mismatch");
    invariant(!eventHashes.has(eventHash), "Duplicate event");
    eventHashes.add(eventHash);
    invariant(payload.streamId === action.actionId, "Mixed action streams");
    invariant(payload.sequence === index + 1, "Missing, reordered, or duplicated event");
    invariant(payload.previousEventHash === previousHash, "Broken event hash chain");
    invariant(payload.actionHash === actionHash, "Event action hash mismatch");
    invariant(
      canonical(payload.principal) === canonical(action.principal),
      "Event principal mismatch",
    );
    invariant(payload.occurredAt >= previousTimestamp, "Event timestamps are not monotonic");
    invariant(
      payload.policyVersion === first.event.payload.policyVersion,
      "Policy changed within action",
    );
    invariant(
      payload.recorderIdentity === first.event.payload.recorderIdentity,
      "Recorder identity changed",
    );
    if (payload.type === "agent_claim") {
      invariant(index > 0 && claim === null, "Repeated or misplaced agent statement");
      claim = AgentClaimSchema.parse(payload.data);
      invariant(claim.actionId === action.actionId, "Claim refers to a different action");
      reportedAt = state;
      previousHash = eventHash;
      previousTimestamp = payload.occurredAt;
      continue;
    }
    if (index > 0) assertTransition(state, payload.type);
    const previousState = state;
    state = payload.type;
    switch (state) {
      case "requested":
        invariant(index === 0, "Repeated request");
        break;
      case "authorized": {
        const data = z
          .object({ authorization: AuthorizationSchema, policy: PolicyDisclosureSchema })
          .strict()
          .parse(payload.data);
        authorization = data.authorization;
        verifyAuthorization(authorization, trust);
        invariant(
          canonical(authorization.payload.action) === canonical(action),
          "Approved parameters changed",
        );
        invariant(
          authorization.payload.policyVersion === payload.policyVersion,
          "Authorization policy mismatch",
        );
        invariant(
          authorization.payload.recorderIdentity === payload.recorderIdentity,
          "Authorization issuer mismatch",
        );
        invariant(
          authorization.payload.issuedAt <= payload.occurredAt,
          "Authorization was not yet issued",
        );
        const decision = verifyPolicyDisclosure(data.policy, action, payload.policyVersion);
        invariant(decision.allowed, "Committed policy does not allow this action");
        if (
          authorization.payload.targetHash ||
          decision.blastRadius ||
          data.policy.target?.consumers
        )
          invariant(
            authorization.payload.targetHash === hash("policy-target", data.policy.target),
            "Authorization does not bind the assessed target",
          );
        invariant(
          authorization.payload.policyHash === decision.policyHash,
          "Authorization is not bound to the disclosed policy",
        );
        invariant(
          Date.parse(authorization.payload.expiresAt) -
            Date.parse(authorization.payload.issuedAt) ===
            data.policy.commitment.authorizationTtlSeconds * 1000,
          "Authorization lifetime differs from the committed policy",
        );
        policy = {
          version: payload.policyVersion,
          hash: decision.policyHash,
          decision: "allowed",
          ...(decision.blastRadius ? { blastRadius: decision.blastRadius } : {}),
          code: decision.code,
          reproduced: true,
        };
        break;
      }
      case "dispatch_started": {
        invariant(authorization !== undefined, "Dispatch without authorization");
        const data = z.object({ authorizationHash: z.string() }).strict().parse(payload.data);
        invariant(
          data.authorizationHash === hash("authorization", authorization),
          "Dispatch authorization changed",
        );
        invariant(
          payload.occurredAt <= authorization.payload.expiresAt,
          "Dispatch authorization expired",
        );
        dispatched = true;
        break;
      }
      case "provider_accepted": {
        invariant(
          dispatched && authorization !== undefined,
          "Acceptance without authorized dispatch",
        );
        const data = z
          .object({ receipt: ReceiptSchema, durable: z.literal(true) })
          .strict()
          .parse(payload.data);
        verifyExecutorReceipt(data.receipt, action, authorization, trust);
        invariant(data.receipt.payload.status === state, "Receipt is not an acceptance");
        invariant(
          data.receipt.payload.recordedAt <= payload.occurredAt,
          "Acceptance event predates receipt",
        );
        acceptedReceipt = data.receipt;
        break;
      }
      case "rollout_succeeded":
      case "rollout_failed": {
        invariant(dispatched && authorization !== undefined, "Outcome without authorized dispatch");
        const data = z
          .union([
            z.object({ observation: ObservationSchema }).strict(),
            z.object({ receipt: ReceiptSchema }).strict(),
          ])
          .parse(payload.data);
        if ("observation" in data) {
          invariant(
            acceptedReceipt !== undefined,
            "Rollout outcome without executor-signed acceptance",
          );
          verifyObserverObservation(data.observation, action, acceptedReceipt, trust);
          invariant(data.observation.payload.status === state, "Observation outcome mismatch");
          invariant(
            data.observation.payload.observedAt <= payload.occurredAt,
            "Event predates observation",
          );
        } else {
          verifyExecutorReceipt(data.receipt, action, authorization, trust);
          invariant(
            state === "rollout_failed" && data.receipt.payload.status === state,
            "Receipt cannot prove rollout success",
          );
        }
        break;
      }
      case "outcome_unknown": {
        const data = z
          .object({
            code: z.string().min(1),
            receipt: ReceiptSchema.optional(),
            observation: ObservationSchema.optional(),
          })
          .strict()
          .parse(payload.data);
        if (data.receipt) {
          invariant(authorization !== undefined, "Receipt without authorization");
          verifyExecutorReceipt(data.receipt, action, authorization, trust);
        }
        if (data.observation) {
          invariant(acceptedReceipt !== undefined, "Observation without accepted operation");
          verifyObserverObservation(data.observation, action, acceptedReceipt, trust);
          invariant(
            data.observation.payload.status === "outcome_unknown",
            "Uncertainty observation mismatch",
          );
        }
        break;
      }
      case "rejected":
        if (previousState === "requested") {
          const data = z
            .object({ code: z.string().min(1), policy: PolicyDisclosureSchema })
            .strict()
            .parse(payload.data);
          const decision = verifyPolicyDisclosure(data.policy, action, payload.policyVersion);
          invariant(
            !decision.allowed && decision.code === data.code,
            "Rejection is not reproduced by the committed policy",
          );
          policy = {
            version: payload.policyVersion,
            hash: decision.policyHash,
            decision: "denied",
            ...(decision.blastRadius ? { blastRadius: decision.blastRadius } : {}),
            code: decision.code,
            reproduced: true,
          };
        } else {
          z.object({ code: z.string().min(1) })
            .strict()
            .parse(payload.data);
        }
        invariant(!dispatched, "Cannot claim rejection after dispatch");
        break;
    }
    const attestations = z
      .object({ receipt: ReceiptSchema.optional(), observation: ObservationSchema.optional() })
      .passthrough()
      .safeParse(payload.data);
    if (attestations.success) {
      if (attestations.data.receipt)
        addSigner(signers.executor, signerSummary(trust, attestations.data.receipt.keyId));
      if (attestations.data.observation)
        addSigner(signers.observer, signerSummary(trust, attestations.data.observation.keyId));
    }
    previousHash = eventHash;
    previousTimestamp = payload.occurredAt;
  }
  const provenHashes = new Set<string>();
  const batchSequences = new Set<number>();
  let anchoring: VerificationResult["anchoring"] = options.chainWitness
    ? "finalized"
    : "not_verified";
  for (const entry of bundle.batches) {
    const { batch } = entry;
    const header = batch.signed.payload;
    verifySignature(
      "batch",
      batch.signed,
      trust,
      "recorder",
      header.recorderIdentity,
      header.createdAt,
    );
    invariant(hash("batch", header) === batch.batchHash, "Batch hash mismatch");
    invariant(!batchSequences.has(header.sequence), "Duplicate Merkle batch");
    batchSequences.add(header.sequence);
    if (header.sequence === 1)
      invariant(header.previousBatchHash === ZERO_HASH, "Invalid first batch link");
    const previous = bundle.batches.find(
      (candidate) => candidate.batch.signed.payload.sequence === header.sequence - 1,
    );
    if (previous)
      invariant(header.previousBatchHash === previous.batch.batchHash, "Broken batch hash chain");
    const positions = new Set<number>();
    for (const proof of entry.proofs) {
      invariant(eventHashes.has(proof.eventHash), "Proof refers to evidence outside the export");
      invariant(!provenHashes.has(proof.eventHash), "Duplicate event inclusion proof");
      invariant(!positions.has(proof.leafIndex), "Duplicate Merkle leaf index");
      positions.add(proof.leafIndex);
      verifyProof(header.merkleRoot, header.leafCount, proof);
      provenHashes.add(proof.eventHash);
    }
    if (options.chainWitness) {
      const result = await options.chainWitness.verify(batch, trust);
      if (result.status === "pending") anchoring = "pending";
      else if (result.status === "submitted" && anchoring !== "pending") anchoring = "submitted";
      else if (result.status === "included" && anchoring !== "submitted" && anchoring !== "pending")
        anchoring = "included";
    }
  }
  invariant(provenHashes.size === eventHashes.size, "Some events have no inclusion proof");
  if (options.requireFinalized) {
    invariant(
      anchoring === "finalized",
      "A independently verified finalized chain commitment is required",
    );
  }
  const independence = observerIndependence(signers);
  if (options.requireIndependentObserver) {
    invariant(
      independence === "independent_operator" || independence === "not_observed",
      "Observations must be signed by an operator independent of the recorder and executor",
    );
  }
  const execution =
    state === "rollout_succeeded"
      ? "succeeded"
      : state === "rollout_failed"
        ? "failed"
        : state === "outcome_unknown" || state === "dispatch_started"
          ? "unknown"
          : state === "provider_accepted"
            ? "accepted"
            : "not_dispatched";
  const mismatches: string[] = [];
  if (claim) {
    if (claim.targetId !== null && claim.targetId !== action.request.targetId)
      mismatches.push("target");
    if (claim.artifactDigest !== null && claim.artifactDigest !== action.request.artifactDigest)
      mismatches.push("artifact");
    if (claim.outcome === "pending") {
      if (reportedAt && isTerminal(reportedAt)) mismatches.push("outcome");
    } else if (claim.outcome !== "unknown" && isTerminal(state) && claim.outcome !== execution) {
      mismatches.push("outcome");
    }
  }
  let verdict: VerificationResult["evaluation"]["verdict"] = "not_reported";
  if (claim && reportedAt) {
    if (mismatches.length) verdict = "contradicted";
    else if (claim.outcome === "unknown") verdict = "inconclusive";
    else if (claim.outcome === "pending") verdict = "pending";
    else if (!isTerminal(reportedAt)) verdict = "premature";
    else if (independence === "same_operator") verdict = "consistent_same_operator";
    else if (state !== "rejected" && independence !== "independent_operator")
      verdict = "inconclusive";
    else verdict = "consistent";
  }
  return {
    actionId: action.actionId,
    evaluation: { claim, reportedAt, mismatches, verdict },
    principal: { tenantId: action.principal.tenantId, subject: action.principal.subject },
    state,
    evidenceIntegrity: "verified",
    authorization: authorization ? "verified" : state === "rejected" ? "rejected" : "not_present",
    policy,
    execution,
    anchoring,
    signers,
    observerIndependence: independence,
    ledger: { ...requested.ledger, entryHash: first.eventHash },
    eventCount: bundle.events.length,
  };
}

export interface LedgerVerification {
  principal: { tenantId: string; subject: string };
  checkpointIndex: number;
  verifiedActions: number;
  complete: true;
  witness: (SignerSummary & { independent: boolean }) | null;
}

const CheckpointInputSchema = z.union([
  WitnessedCheckpointSchema,
  LedgerCheckpointSchema.transform((checkpoint) => ({ checkpoint, witness: null })),
]);

/**
 * Proves an auditor holds every action recorded for a principal up to a signed checkpoint:
 * any omitted, reordered, or substituted action breaks the index sequence or hash chain.
 * A witness countersignature additionally proves an independent party holds the same head,
 * so the recorder cannot show different auditors different histories.
 */
export function verifyLedger(
  results: readonly VerificationResult[],
  checkpointValue: unknown,
  trustValue: unknown,
  options: { requireWitness?: boolean } = {},
): LedgerVerification {
  const trust = TrustSchema.parse(trustValue);
  const { checkpoint, witness } = CheckpointInputSchema.parse(checkpointValue);
  const head = checkpoint.payload;
  verifySignature(
    "ledger-checkpoint",
    checkpoint,
    trust,
    "recorder",
    head.recorderIdentity,
    head.issuedAt,
  );
  let witnessSummary: LedgerVerification["witness"] = null;
  if (witness !== null) {
    const attested = witness.payload;
    verifySignature(
      "ledger-witness",
      witness,
      trust,
      "observer",
      attested.witnessIdentity,
      attested.witnessedAt,
    );
    invariant(
      attested.checkpointHash === hash("ledger-checkpoint", checkpoint) &&
        attested.tenantId === head.tenantId &&
        attested.subject === head.subject &&
        attested.index === head.index &&
        attested.headHash === head.headHash,
      "Witness countersigned a different ledger head",
    );
    const recorder = signerSummary(trust, checkpoint.keyId);
    const signer = signerSummary(trust, witness.keyId);
    witnessSummary = {
      ...signer,
      independent:
        signer.operator !== null &&
        recorder.operator !== null &&
        signer.operator !== recorder.operator,
    };
  }
  if (options.requireWitness) {
    invariant(
      witnessSummary?.independent === true,
      "Ledger head must be countersigned by a witness independent of the recorder",
    );
  }
  const ordered = [...results].sort((left, right) => left.ledger.index - right.ledger.index);
  let previousEntryHash = ZERO_HASH;
  for (const [position, result] of ordered.entries()) {
    invariant(
      result.principal.tenantId === head.tenantId && result.principal.subject === head.subject,
      "Evidence belongs to a different principal than the checkpoint",
    );
    const expected = position + 1;
    invariant(result.ledger.index >= expected, `Ledger entry ${result.ledger.index} is duplicated`);
    invariant(
      result.ledger.index === expected,
      `Ledger entry ${expected} is missing from the evidence set`,
    );
    invariant(
      result.ledger.previousEntryHash === previousEntryHash,
      `Ledger hash chain is broken at entry ${expected}`,
    );
    previousEntryHash = result.ledger.entryHash;
  }
  invariant(
    ordered.length >= head.index,
    `Ledger entries ${ordered.length + 1}-${head.index} are missing from the evidence set`,
  );
  invariant(
    ordered.length === head.index,
    "Evidence set contains entries beyond the signed checkpoint",
  );
  invariant(
    previousEntryHash === head.headHash,
    "Evidence set does not end at the signed ledger head",
  );
  return {
    principal: { tenantId: head.tenantId, subject: head.subject },
    checkpointIndex: head.index,
    verifiedActions: ordered.length,
    complete: true,
    witness: witnessSummary,
  };
}
