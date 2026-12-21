import { z } from "zod";

export const HashSchema = z.string().regex(/^0x[0-9a-f]{64}$/);
export const DigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export const IdentifierSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
export const TimestampSchema = z.iso.datetime({ precision: 3 });
export const JsonSchema = z.json();
export type Json = z.infer<typeof JsonSchema>;

export const PrincipalSchema = z
  .object({
    tenantId: z.string().min(1).max(256),
    subject: z.string().min(1).max(256),
    delegationRef: z.string().max(512).nullable(),
  })
  .strict();
export const ActorSchema = z
  .object({ principal: PrincipalSchema, scopes: z.array(z.string().max(128)).max(64) })
  .strict();
export const DeploymentRequestSchema = z
  .object({
    targetId: IdentifierSchema,
    environment: z.literal("staging"),
    artifactDigest: DigestSchema,
    idempotencyKey: z.string().regex(/^[a-zA-Z0-9_-]{8,128}$/),
  })
  .strict();
export const DeploymentScopeSchema = DeploymentRequestSchema.pick({
  targetId: true,
  environment: true,
});
export const ActionSchema = z
  .object({
    schemaVersion: z.literal(1),
    actionType: z.literal("deploy_staging"),
    actionId: z.uuid(),
    principal: PrincipalSchema,
    request: DeploymentRequestSchema,
  })
  .strict();
export const StateSchema = z.enum([
  "requested",
  "authorized",
  "rejected",
  "dispatch_started",
  "provider_accepted",
  "rollout_succeeded",
  "rollout_failed",
  "outcome_unknown",
]);
export const EventTypeSchema = StateSchema.or(z.literal("agent_claim"));
export const AgentClaimSchema = z
  .object({
    actionId: z.uuid(),
    targetId: IdentifierSchema.nullable(),
    artifactDigest: DigestSchema.nullable(),
    outcome: z.enum(["succeeded", "failed", "not_dispatched", "pending", "unknown"]),
    summary: z.string().trim().min(1).max(400).optional(),
  })
  .strict();
export type AgentClaim = z.infer<typeof AgentClaimSchema>;
export const AuthorizationPayloadSchema = z
  .object({
    schemaVersion: z.literal(1),
    action: ActionSchema,
    actionHash: HashSchema,
    policyVersion: IdentifierSchema,
    policyHash: HashSchema,
    targetHash: HashSchema.optional(),
    recorderIdentity: IdentifierSchema,
    issuedAt: TimestampSchema,
    expiresAt: TimestampSchema,
  })
  .strict();
const signatureShape = {
  keyId: IdentifierSchema,
  algorithm: z.literal("Ed25519"),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
};
export const AuthorizationSchema = z
  .object({ ...signatureShape, payload: AuthorizationPayloadSchema })
  .strict();
export const OperationSchema = z
  .object({
    operationId: z.string().min(1).max(512),
    resourceUid: z.string().min(1).max(256),
    generation: z.number().int().positive().safe(),
    artifactDigest: DigestSchema,
  })
  .strict();
export const ReceiptPayloadSchema = z
  .object({
    schemaVersion: z.literal(1),
    actionId: z.uuid(),
    actionHash: HashSchema,
    authorizationHash: HashSchema,
    targetId: IdentifierSchema,
    executorIdentity: IdentifierSchema,
    status: z.enum(["provider_accepted", "rollout_failed", "outcome_unknown"]),
    operation: OperationSchema.nullable(),
    code: IdentifierSchema.nullable(),
    reconciled: z.boolean(),
    recordedAt: TimestampSchema,
  })
  .strict();
export const ReceiptSchema = z
  .object({ ...signatureShape, payload: ReceiptPayloadSchema })
  .strict();
export const ObservationPayloadSchema = z
  .object({
    schemaVersion: z.literal(1),
    actionId: z.uuid(),
    actionHash: HashSchema,
    targetId: IdentifierSchema,
    observerIdentity: IdentifierSchema,
    status: z.enum(["provider_accepted", "rollout_succeeded", "rollout_failed", "outcome_unknown"]),
    operation: OperationSchema.nullable(),
    code: IdentifierSchema.nullable(),
    observedAt: TimestampSchema,
  })
  .strict();
export const ObservationSchema = z
  .object({ ...signatureShape, payload: ObservationPayloadSchema })
  .strict();
export const EventPayloadSchema = z
  .object({
    schemaVersion: z.literal(1),
    streamId: z.uuid(),
    sequence: z.number().int().positive().safe(),
    previousEventHash: HashSchema,
    actionHash: HashSchema,
    policyVersion: IdentifierSchema,
    principal: PrincipalSchema,
    recorderIdentity: IdentifierSchema,
    type: EventTypeSchema,
    occurredAt: TimestampSchema,
    data: JsonSchema,
  })
  .strict();
export const EventSchema = z.object({ ...signatureShape, payload: EventPayloadSchema }).strict();
export const RecordedEventSchema = z.object({ event: EventSchema, eventHash: HashSchema }).strict();
export const BatchHeaderSchema = z
  .object({
    schemaVersion: z.literal(1),
    sequence: z.number().int().positive().safe(),
    previousBatchHash: HashSchema,
    merkleRoot: HashSchema,
    leafCount: z.number().int().min(1).max(4096),
    recorderIdentity: IdentifierSchema,
    createdAt: TimestampSchema,
  })
  .strict();
export const BatchSchema = z
  .object({
    signed: z.object({ ...signatureShape, payload: BatchHeaderSchema }).strict(),
    batchHash: HashSchema,
  })
  .strict();
export const ProofSchema = z
  .object({
    eventHash: HashSchema,
    leafIndex: z.number().int().nonnegative(),
    siblings: z.array(HashSchema).max(12),
  })
  .strict();
export const AnchorSchema = z
  .object({
    chainId: z.number().int().positive().safe(),
    contractAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    transactionHash: HashSchema.nullable(),
    status: z.enum(["pending", "submitted", "included", "finalized"]),
    blockNumber: z.number().int().nonnegative().safe().nullable(),
    blockHash: HashSchema.nullable(),
  })
  .strict();
export const EvidenceBundleSchema = z
  .object({
    schemaVersion: z.literal(1),
    events: z.array(RecordedEventSchema).min(1).max(4096),
    batches: z
      .array(
        z
          .object({
            batch: BatchSchema,
            proofs: z.array(ProofSchema).min(1).max(4096),
            anchor: AnchorSchema.nullable(),
            anchorError: z.string().nullable(),
          })
          .strict(),
      )
      .min(1)
      .max(4096),
  })
  .strict();
export const TrustSchema = z
  .object({
    schemaVersion: z.literal(1),
    keys: z
      .array(
        z
          .object({
            keyId: IdentifierSchema,
            role: z.enum(["recorder", "executor", "observer"]),
            identity: IdentifierSchema,
            operator: IdentifierSchema.optional(),
            publicKeyPem: z.string().min(1).max(4096),
            validFrom: TimestampSchema,
            validUntil: TimestampSchema.nullable(),
          })
          .strict(),
      )
      .min(1)
      .max(128),
    chain: z
      .object({
        chainId: z.number().int().positive().safe(),
        contractAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
        deploymentBlock: z.number().int().nonnegative().safe(),
        minimumConfirmations: z.number().int().min(1).max(10000),
        runtimeCodeHash: HashSchema,
      })
      .strict()
      .nullable(),
  })
  .strict()
  .superRefine((trust, context) => {
    if (new Set(trust.keys.map((key) => key.keyId)).size !== trust.keys.length) {
      context.addIssue({ code: "custom", message: "Trust key IDs must be unique" });
    }
    const roleByPublicKey = new Map<string, string>();
    const roleByIdentity = new Map<string, string>();
    for (const key of trust.keys) {
      const publicKey = key.publicKeyPem.replace(/\s+/g, "");
      if ((roleByPublicKey.get(publicKey) ?? key.role) !== key.role) {
        context.addIssue({ code: "custom", message: "A signing key may serve only one role" });
      }
      if ((roleByIdentity.get(key.identity) ?? key.role) !== key.role) {
        context.addIssue({ code: "custom", message: "A signing identity may serve only one role" });
      }
      roleByPublicKey.set(publicKey, key.role);
      roleByIdentity.set(key.identity, key.role);
    }
    for (const key of trust.keys) {
      if (key.validUntil !== null && key.validUntil < key.validFrom) {
        context.addIssue({ code: "custom", message: "Invalid key validity interval" });
      }
    }
  });
const ImpactLimit = z.int().min(1).max(1025);
const ConsumerLinks = z.array(z.tuple([IdentifierSchema, IdentifierSchema])).max(1024);
export const BlastRadiusSchema = z
  .object({
    limit: ImpactLimit,
    resources: z.array(IdentifierSchema).min(1).max(1025).nullable(),
    links: ConsumerLinks,
  })
  .strict();
export const DeploymentPreviewSchema = z
  .object({
    allowed: z.boolean(),
    code: IdentifierSchema,
    blastRadius: BlastRadiusSchema.optional(),
  })
  .strict();
export type DeploymentPreview = z.infer<typeof DeploymentPreviewSchema>;
export type DeploymentScope = z.infer<typeof DeploymentScopeSchema>;
export const PolicyRuleSchema = z
  .object({
    tenantId: z.string().min(1).max(256),
    subject: z.string().min(1).max(256),
    requiredScope: z.literal("deploy:staging"),
    targets: z.array(IdentifierSchema).min(1),
    maxBlastRadius: ImpactLimit.optional(),
  })
  .strict();
export const PolicySchema = z
  .object({
    schemaVersion: z.literal(1),
    version: IdentifierSchema,
    authorizationTtlSeconds: z.number().int().min(30).max(3600),
    rules: z.array(PolicyRuleSchema).max(4096),
  })
  .strict();
export const TargetSchema = z
  .object({
    id: IdentifierSchema,
    environment: z.literal("staging"),
    namespace: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    deployment: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,252}$/),
    container: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    repository: z
      .string()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/)
      .refine((value) => !value.includes("://") && !value.endsWith("/")),
    rolloutTimeoutSeconds: z.number().int().min(10).max(3600),
    consumers: ConsumerLinks.optional(),
  })
  .strict();
export const TargetsSchema = z
  .array(TargetSchema)
  .min(1)
  .superRefine((targets, context) => {
    if (new Set(targets.map((target) => target.id)).size !== targets.length) {
      context.addIssue({ code: "custom", message: "Target IDs must be unique" });
    }
    const destinations = targets.map((target) => `${target.namespace}/${target.deployment}`);
    if (new Set(destinations).size !== destinations.length) {
      context.addIssue({ code: "custom", message: "A deployment must have exactly one target ID" });
    }
  });
// Commits to every rule and target without revealing other tenants' rules or targets.
export const PolicyCommitmentSchema = z
  .object({
    schemaVersion: z.literal(1),
    policyVersion: IdentifierSchema,
    authorizationTtlSeconds: z.number().int().min(30).max(3600),
    rules: z.array(z.object({ tenantHash: HashSchema, ruleHash: HashSchema }).strict()).max(4096),
    targets: z
      .array(z.object({ idHash: HashSchema, targetHash: HashSchema }).strict())
      .min(1)
      .max(4096),
  })
  .strict();
export const PolicyDisclosureSchema = z
  .object({
    schemaVersion: z.literal(1),
    commitment: PolicyCommitmentSchema,
    rules: z.array(PolicyRuleSchema).max(4096),
    target: TargetSchema.nullable(),
    scopes: ActorSchema.shape.scopes,
    decision: z.object({ allowed: z.boolean(), code: IdentifierSchema }).strict(),
  })
  .strict();
export const LedgerEntrySchema = z
  .object({
    index: z.number().int().positive().safe(),
    previousEntryHash: HashSchema,
  })
  .strict();
export const LedgerCheckpointPayloadSchema = z
  .object({
    schemaVersion: z.literal(1),
    tenantId: PrincipalSchema.shape.tenantId,
    subject: PrincipalSchema.shape.subject,
    index: z.number().int().nonnegative().safe(),
    headHash: HashSchema,
    recorderIdentity: IdentifierSchema,
    issuedAt: TimestampSchema,
  })
  .strict();
export const LedgerCheckpointSchema = z
  .object({ ...signatureShape, payload: LedgerCheckpointPayloadSchema })
  .strict();
// Countersignature by an independent witness that holds its own append-only copy of the ledger.
export const LedgerWitnessPayloadSchema = z
  .object({
    schemaVersion: z.literal(1),
    checkpointHash: HashSchema,
    tenantId: PrincipalSchema.shape.tenantId,
    subject: PrincipalSchema.shape.subject,
    index: z.number().int().nonnegative().safe(),
    headHash: HashSchema,
    witnessIdentity: IdentifierSchema,
    witnessedAt: TimestampSchema,
  })
  .strict();
export const LedgerWitnessSchema = z
  .object({ ...signatureShape, payload: LedgerWitnessPayloadSchema })
  .strict();
export const WitnessedCheckpointSchema = z
  .object({ checkpoint: LedgerCheckpointSchema, witness: LedgerWitnessSchema.nullable() })
  .strict();

export type Principal = z.infer<typeof PrincipalSchema>;
export type Actor = z.infer<typeof ActorSchema>;
export type DeploymentRequest = z.infer<typeof DeploymentRequestSchema>;
export type Action = z.infer<typeof ActionSchema>;
export type State = z.infer<typeof StateSchema>;
export type Authorization = z.infer<typeof AuthorizationSchema>;
export type Operation = z.infer<typeof OperationSchema>;
export type Receipt = z.infer<typeof ReceiptSchema>;
export type Observation = z.infer<typeof ObservationSchema>;
export type EventPayload = z.infer<typeof EventPayloadSchema>;
export type RecordedEvent = z.infer<typeof RecordedEventSchema>;
export type Batch = z.infer<typeof BatchSchema>;
export type BatchHeader = z.infer<typeof BatchHeaderSchema>;
export type Proof = z.infer<typeof ProofSchema>;
export type Anchor = z.infer<typeof AnchorSchema>;
export type EvidenceBundle = z.infer<typeof EvidenceBundleSchema>;
export type Trust = z.infer<typeof TrustSchema>;
export type Policy = z.infer<typeof PolicySchema>;
export type PolicyRule = z.infer<typeof PolicyRuleSchema>;
export type PolicyCommitment = z.infer<typeof PolicyCommitmentSchema>;
export type PolicyDisclosure = z.infer<typeof PolicyDisclosureSchema>;
export type LedgerEntry = z.infer<typeof LedgerEntrySchema>;
export type LedgerCheckpoint = z.infer<typeof LedgerCheckpointSchema>;
export type LedgerWitness = z.infer<typeof LedgerWitnessSchema>;
export type WitnessedCheckpoint = z.infer<typeof WitnessedCheckpointSchema>;
export type Target = z.infer<typeof TargetSchema>;
