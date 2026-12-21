import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { EvidenceCipher } from "../core/crypto.js";
import { canonical, EnvelopeSchema, hash, ZERO_HASH, type Signer } from "../core/crypto.js";
import { CerberusError, invariant } from "../core/errors.js";
import { principalLedgerKey as ledgerKey } from "../core/ledger.js";
import { buildMerkle } from "../core/merkle.js";
import { assertTransition, authorize, disclosePolicy, policyHash } from "../core/policy.js";
import {
  ActionSchema,
  ActorSchema,
  AgentClaimSchema,
  AnchorSchema,
  AuthorizationSchema,
  BatchSchema,
  DeploymentRequestSchema,
  DeploymentScopeSchema,
  EventSchema,
  EventTypeSchema,
  EvidenceBundleSchema,
  JsonSchema,
  LedgerCheckpointSchema,
  RecordedEventSchema,
  StateSchema,
  WitnessedCheckpointSchema,
  type Action,
  type Actor,
  type AgentClaim,
  type Authorization,
  type BatchHeader,
  type DeploymentRequest,
  type DeploymentScope,
  type EvidenceBundle,
  type Policy,
  type Principal,
  type RecordedEvent,
  type State,
  type Target,
  type Trust,
  type WitnessedCheckpoint,
} from "../core/schemas.js";
import type { LedgerWitnessClient } from "../observer/witness.js";
import {
  column,
  initializeDatabase,
  type Connection,
  type Database,
  type Row,
} from "../infra/database.js";
import type { EvidenceStore } from "../infra/evidence-store.js";

export interface ActionRecord {
  action: Action;
  actionHash: string;
  policyVersion: string;
  status: State;
  authorization: Authorization | null;
  lastSequence: number;
  lastEventHash: string;
  createdAt: Date;
}

export const SubmissionSchema = z
  .object({
    actionId: z.uuid(),
    actionHash: z.string(),
    state: StateSchema,
    replayed: z.boolean(),
  })
  .strict();
export type Submission = z.infer<typeof SubmissionSchema>;

export const TimelineSchema = z
  .object({
    actionId: z.uuid(),
    actionHash: z.string(),
    state: StateSchema,
    manualResolutionRequired: z.boolean(),
    workflowPending: z.boolean(),
    lastWorkflowError: z.string().nullable(),
    evidenceCopiesPending: z.number().int().nonnegative(),
    eventsAwaitingBatch: z.number().int().nonnegative(),
    anchors: z.array(
      z.object({
        batchSequence: z.number().int().positive(),
        status: z.enum(["not_configured", "pending", "submitted", "included", "finalized"]),
        error: z.string().nullable(),
      }),
    ),
    events: z.array(
      z.object({
        sequence: z.number().int().positive(),
        type: EventTypeSchema,
        occurredAt: z.string(),
        eventHash: z.string(),
      }),
    ),
  })
  .strict();
export type Timeline = z.infer<typeof TimelineSchema>;

function principalLedgerKey(principal: Principal): string {
  return ledgerKey(principal);
}

export class Recorder {
  constructor(
    readonly database: Database,
    readonly cipher: EvidenceCipher,
    readonly signer: Signer,
    private readonly policy: Policy,
    private readonly targets: readonly Target[],
    private readonly evidenceStore: EvidenceStore,
    private readonly chain: Trust["chain"] = null,
    private witness: LedgerWitnessClient | null = null,
  ) {}

  /** Points ledger witnessing at a different client, such as the observer's HTTP endpoint. */
  useWitness(witness: LedgerWitnessClient | null): void {
    this.witness = witness;
  }

  initialize(): Promise<void> {
    return initializeDatabase(this.database, "recorder");
  }

  decode(row: Row): ActionRecord {
    const actionId = column(row, "action_id", z.uuid());
    return {
      action: ActionSchema.parse(this.cipher.open(row.payload, `action:${actionId}`)),
      actionHash: column(row, "action_hash", z.string()),
      policyVersion: column(row, "policy_version", z.string()),
      status: column(row, "status", StateSchema),
      authorization:
        row.authorization_envelope === null
          ? null
          : AuthorizationSchema.parse(
              this.cipher.open(row.authorization_envelope, `authorization:${actionId}`),
            ),
      lastSequence: column(row, "last_sequence", z.number().int()),
      lastEventHash: column(row, "last_event_hash", z.string()),
      createdAt: z.coerce.date().parse(row.created_at),
    };
  }

  async load(
    actionId: string,
    connection: Connection = this.database,
    lock = false,
  ): Promise<ActionRecord> {
    const row = (
      await connection.query(
        `SELECT * FROM actions WHERE action_id = $1${lock ? " FOR UPDATE" : ""}`,
        [z.uuid().parse(actionId)],
      )
    )[0];
    if (!row) throw new CerberusError("action_not_found", "Action was not found", 404);
    return this.decode(row);
  }

  async append(
    connection: Connection,
    record: ActionRecord,
    type: State | "agent_claim",
    data: unknown,
  ): Promise<RecordedEvent> {
    if (type === "agent_claim") invariant(record.lastSequence > 0, "Claim without request");
    else if (record.lastSequence > 0) assertTransition(record.status, type);
    else invariant(type === "requested", "A stream must begin with the request");
    const state = type === "agent_claim" ? record.status : type;
    const event = EventSchema.parse(
      await this.signer.sign("event", {
        schemaVersion: 1,
        streamId: record.action.actionId,
        sequence: record.lastSequence + 1,
        previousEventHash: record.lastEventHash,
        actionHash: record.actionHash,
        policyVersion: record.policyVersion,
        principal: record.action.principal,
        recorderIdentity: this.signer.identity,
        type,
        occurredAt: new Date().toISOString(),
        data: JsonSchema.parse(data),
      }),
    );
    const eventHash = hash("event", event);
    await connection.query(
      "INSERT INTO events(event_hash, stream_id, sequence, encrypted_payload) VALUES ($1, $2, $3, $4)",
      [
        eventHash,
        record.action.actionId,
        event.payload.sequence,
        JSON.stringify(this.cipher.seal({ event, eventHash }, `event:${eventHash}`)),
      ],
    );
    await connection.query(
      `UPDATE actions SET status = $2, last_sequence = $3, last_event_hash = $4, updated_at = now()
       WHERE action_id = $1`,
      [record.action.actionId, state, event.payload.sequence, eventHash],
    );
    record.status = state;
    record.lastSequence = event.payload.sequence;
    record.lastEventHash = eventHash;
    return { event, eventHash };
  }

  async reportClaim(actor: Actor, value: AgentClaim) {
    const claim = AgentClaimSchema.parse(value);
    await this.requireOwner(actor, claim.actionId);
    if (!actor.scopes.includes("deploy:staging"))
      throw new CerberusError("claim_forbidden", "Deployment scope required", 403);
    return this.database.transaction(async (connection) => {
      const record = await this.load(claim.actionId, connection, true);
      if (canonical(record.action.principal) !== canonical(actor.principal))
        throw new CerberusError("claim_forbidden", "Only the original principal may report", 403);
      const events = await this.events(claim.actionId, connection);
      const last = events.at(-1);
      invariant(last && last.eventHash === record.lastEventHash, "Action history is incomplete");
      const previous = events.find(({ event }) => event.payload.type === "agent_claim");
      if (previous) {
        if (canonical(previous.event.payload.data) !== canonical(claim))
          throw new CerberusError("claim_conflict", "The agent statement cannot be replaced", 409);
        return { eventHash: previous.eventHash, replayed: true };
      }
      const recorded = await this.append(connection, record, "agent_claim", claim);
      return { eventHash: recorded.eventHash, replayed: false };
    });
  }

  preview(actor: Actor, scope: DeploymentScope) {
    return authorize(
      ActorSchema.parse(actor),
      DeploymentScopeSchema.parse(scope),
      this.policy,
      this.targets,
    );
  }

  async submit(actorValue: Actor, requestValue: DeploymentRequest): Promise<Submission> {
    const actor = ActorSchema.parse(actorValue);
    const request = DeploymentRequestSchema.parse(requestValue);
    const action: Action = {
      schemaVersion: 1,
      actionType: "deploy_staging",
      actionId: randomUUID(),
      principal: actor.principal,
      request,
    };
    const idempotencyHash = hash("idempotency", {
      tenantId: actor.principal.tenantId,
      subject: actor.principal.subject,
      key: request.idempotencyKey,
    });
    const requestHash = hash("request", { principal: actor.principal, request });
    const actionHash = hash("action", action);
    const decision = authorize(actor, request, this.policy, this.targets);
    const disclosure = disclosePolicy(this.policy, this.targets, actor, request, decision);
    const now = new Date();
    const authorization = decision.allowed
      ? AuthorizationSchema.parse(
          await this.signer.sign("authorization", {
            schemaVersion: 1,
            action,
            actionHash,
            policyVersion: this.policy.version,
            policyHash: policyHash(disclosure.commitment),
            ...(disclosure.target && (decision.blastRadius || disclosure.target.consumers)
              ? { targetHash: hash("policy-target", disclosure.target) }
              : {}),
            recorderIdentity: this.signer.identity,
            issuedAt: now.toISOString(),
            expiresAt: new Date(
              now.getTime() + this.policy.authorizationTtlSeconds * 1000,
            ).toISOString(),
          }),
        )
      : null;
    return this.database.transaction(async (connection) => {
      const inserted = await connection.query(
        `INSERT INTO actions(action_id, idempotency_hash, request_hash, action_hash, status,
          policy_version, payload, authorization_envelope, last_event_hash)
         VALUES ($1, $2, $3, $4, 'requested', $5, $6, $7, $8)
         ON CONFLICT(idempotency_hash) DO NOTHING RETURNING *`,
        [
          action.actionId,
          idempotencyHash,
          requestHash,
          actionHash,
          this.policy.version,
          JSON.stringify(this.cipher.seal(action, `action:${action.actionId}`)),
          authorization === null
            ? null
            : JSON.stringify(this.cipher.seal(authorization, `authorization:${action.actionId}`)),
          ZERO_HASH,
        ],
      );
      if (inserted.length === 0) {
        const row = (
          await connection.query("SELECT * FROM actions WHERE idempotency_hash = $1 FOR UPDATE", [
            idempotencyHash,
          ])
        )[0]!;
        if (row.request_hash !== requestHash) {
          throw new CerberusError(
            "idempotency_conflict",
            "This idempotency key already binds different approved parameters",
            409,
          );
        }
        const existing = this.decode(row);
        return {
          actionId: existing.action.actionId,
          actionHash: existing.actionHash,
          state: existing.status,
          replayed: true,
        };
      }
      const record = this.decode(inserted[0]!);
      const ledgerKey = principalLedgerKey(action.principal);
      await connection.query(
        `INSERT INTO principal_ledgers(principal_hash, last_index, head_hash) VALUES ($1, 0, $2)
         ON CONFLICT DO NOTHING`,
        [ledgerKey, ZERO_HASH],
      );
      const ledger = (
        await connection.query(
          "SELECT last_index, head_hash FROM principal_ledgers WHERE principal_hash = $1 FOR UPDATE",
          [ledgerKey],
        )
      )[0]!;
      const requested = await this.append(connection, record, "requested", {
        action,
        ledger: {
          index: Number(ledger.last_index) + 1,
          previousEntryHash: z.string().parse(ledger.head_hash),
        },
      });
      await connection.query(
        "UPDATE principal_ledgers SET last_index = last_index + 1, head_hash = $2 WHERE principal_hash = $1",
        [ledgerKey, requested.eventHash],
      );
      await connection.query("INSERT INTO ledger_witness_outbox(event_hash) VALUES ($1)", [
        requested.eventHash,
      ]);
      if (authorization !== null) {
        await this.append(connection, record, "authorized", { authorization, policy: disclosure });
        await connection.query("INSERT INTO outbox(action_id, kind) VALUES ($1, 'dispatch')", [
          action.actionId,
        ]);
      } else {
        await this.append(connection, record, "rejected", {
          code: decision.code,
          policy: disclosure,
        });
      }
      return { actionId: action.actionId, actionHash, state: record.status, replayed: false };
    });
  }

  async events(actionId: string, connection: Connection = this.database): Promise<RecordedEvent[]> {
    const rows = await connection.query(
      "SELECT event_hash, encrypted_payload FROM events WHERE stream_id = $1 ORDER BY sequence",
      [actionId],
    );
    return rows.map((row) =>
      RecordedEventSchema.parse(
        this.cipher.open(row.encrypted_payload, `event:${z.string().parse(row.event_hash)}`),
      ),
    );
  }

  async get(actor: Actor, actionId: string): Promise<Timeline> {
    const record = await this.requireOwner(actor, actionId);
    const events = await this.events(actionId);
    const outbox = (
      await this.database.query("SELECT state, last_error FROM outbox WHERE action_id = $1", [
        actionId,
      ])
    )[0];
    const pending = (
      await this.database.query(
        `SELECT COUNT(*) FILTER(WHERE copied_at IS NULL) AS copies,
         COUNT(*) FILTER(WHERE batch_sequence IS NULL) AS batches
         FROM events WHERE stream_id = $1`,
        [actionId],
      )
    )[0]!;
    const anchored = await this.database.query(
      `SELECT DISTINCT b.sequence, b.anchor, b.anchor_error FROM batches b
       JOIN events e ON e.batch_sequence = b.sequence WHERE e.stream_id = $1 ORDER BY b.sequence`,
      [actionId],
    );
    return {
      actionId,
      actionHash: record.actionHash,
      state: record.status,
      manualResolutionRequired: outbox?.state === "blocked",
      workflowPending: outbox !== undefined && outbox.state !== "done",
      lastWorkflowError: outbox ? z.string().nullable().parse(outbox.last_error) : null,
      evidenceCopiesPending: Number(pending.copies),
      eventsAwaitingBatch: Number(pending.batches),
      anchors: anchored.map((row) => ({
        batchSequence: Number(row.sequence),
        status: row.anchor === null ? "not_configured" : AnchorSchema.parse(row.anchor).status,
        error: z.string().nullable().parse(row.anchor_error),
      })),
      events: events.map(({ event, eventHash }) => ({
        sequence: event.payload.sequence,
        type: event.payload.type,
        occurredAt: event.payload.occurredAt,
        eventHash,
      })),
    };
  }

  async requireOwner(actorValue: Actor, actionId: string): Promise<ActionRecord> {
    const actor = this.requireEvidenceReader(actorValue);
    const record = await this.load(actionId);
    if (
      record.action.principal.tenantId !== actor.principal.tenantId ||
      record.action.principal.subject !== actor.principal.subject
    ) {
      throw new CerberusError("action_not_found", "Action was not found", 404);
    }
    return record;
  }

  private requireEvidenceReader(actorValue: Actor): Actor {
    const actor = ActorSchema.parse(actorValue);
    if (!actor.scopes.includes("evidence:read")) {
      throw new CerberusError(
        "evidence_scope_required",
        "The evidence:read scope is required",
        403,
      );
    }
    return actor;
  }

  /**
   * Signs the caller's ledger head so an auditor can demand every action up to this index.
   * When a witness is configured, the head is also countersigned by that independent party.
   */
  async ledgerCheckpoint(actorValue: Actor): Promise<WitnessedCheckpoint> {
    const actor = this.requireEvidenceReader(actorValue);
    for (let attempt = 1; ; attempt++) {
      if (this.witness !== null) while ((await this.witnessLedger()) > 0);
      const row = (
        await this.database.query(
          "SELECT last_index, head_hash FROM principal_ledgers WHERE principal_hash = $1",
          [principalLedgerKey(actor.principal)],
        )
      )[0];
      const checkpoint = LedgerCheckpointSchema.parse(
        await this.signer.sign("ledger-checkpoint", {
          schemaVersion: 1,
          tenantId: actor.principal.tenantId,
          subject: actor.principal.subject,
          index: row ? Number(row.last_index) : 0,
          headHash: row ? z.string().parse(row.head_hash) : ZERO_HASH,
          recorderIdentity: this.signer.identity,
          issuedAt: new Date().toISOString(),
        }),
      );
      if (this.witness === null) return { checkpoint, witness: null };
      try {
        return WitnessedCheckpointSchema.parse({
          checkpoint,
          witness: await this.witness.countersign(checkpoint),
        });
      } catch (error) {
        // A request committed between draining and countersigning; retry with the newer head.
        if (
          attempt >= 3 ||
          !(error instanceof CerberusError) ||
          error.code !== "ledger_not_witnessed"
        ) {
          throw error;
        }
      }
    }
  }

  /** Sends committed ledger entries, in order, to the independent witness. */
  async witnessLedger(limit = 512): Promise<number> {
    if (this.witness === null) return 0;
    const rows = await this.database.query(
      `SELECT o.event_hash, e.encrypted_payload FROM ledger_witness_outbox o
       JOIN events e ON e.event_hash = o.event_hash
       WHERE o.witnessed_at IS NULL ORDER BY o.position LIMIT $1`,
      [z.number().int().min(1).max(4096).parse(limit)],
    );
    for (const row of rows) {
      const eventHash = column(row, "event_hash", z.string());
      const recorded = RecordedEventSchema.parse(
        this.cipher.open(EnvelopeSchema.parse(row.encrypted_payload), `event:${eventHash}`),
      );
      await this.witness.append(recorded);
      await this.database.query(
        "UPDATE ledger_witness_outbox SET witnessed_at = now() WHERE event_hash = $1",
        [eventHash],
      );
    }
    return rows.length;
  }

  async copyEvidence(limit = 512): Promise<number> {
    const rows = await this.database.query(
      "SELECT * FROM events WHERE copied_at IS NULL ORDER BY position LIMIT $1",
      [z.number().int().min(1).max(4096).parse(limit)],
    );
    for (const row of rows) {
      const eventHash = column(row, "event_hash", z.string());
      const envelope = EnvelopeSchema.parse(row.encrypted_payload);
      await this.evidenceStore.put(eventHash, envelope);
      await this.database.query("UPDATE events SET copied_at = now() WHERE event_hash = $1", [
        eventHash,
      ]);
    }
    return rows.length;
  }

  async createBatch(limit = 1024): Promise<number | null> {
    return this.database.transaction(async (connection) => {
      await connection.query("SELECT id FROM batch_lock WHERE id = 1 FOR UPDATE");
      const rows = await connection.query(
        `SELECT event_hash FROM events WHERE batch_sequence IS NULL AND copied_at IS NOT NULL
         ORDER BY position LIMIT $1 FOR UPDATE`,
        [z.number().int().min(1).max(4096).parse(limit)],
      );
      if (rows.length === 0) return null;
      const leaves = rows.map((row) => column(row, "event_hash", z.string()));
      const merkle = buildMerkle(leaves);
      const previous = (
        await connection.query(
          "SELECT sequence, batch_hash FROM batches ORDER BY sequence DESC LIMIT 1",
        )
      )[0];
      const sequence = previous ? Number(previous.sequence) + 1 : 1;
      const header: BatchHeader = {
        schemaVersion: 1,
        sequence,
        previousBatchHash: previous ? column(previous, "batch_hash", z.string()) : ZERO_HASH,
        merkleRoot: merkle.root,
        leafCount: leaves.length,
        recorderIdentity: this.signer.identity,
        createdAt: new Date().toISOString(),
      };
      const batch = BatchSchema.parse({
        signed: await this.signer.sign("batch", header),
        batchHash: hash("batch", header),
      });
      await connection.query(
        "INSERT INTO batches(sequence, batch_hash, previous_batch_hash, payload, leaf_hashes, anchor) VALUES ($1, $2, $3, $4, $5, $6)",
        [
          sequence,
          batch.batchHash,
          header.previousBatchHash,
          JSON.stringify(batch),
          JSON.stringify(leaves),
          this.chain === null
            ? null
            : JSON.stringify({
                chainId: this.chain.chainId,
                contractAddress: this.chain.contractAddress,
                transactionHash: null,
                status: "pending",
                blockNumber: null,
                blockHash: null,
              }),
        ],
      );
      await connection.query(
        "UPDATE events SET batch_sequence = $1 WHERE event_hash = ANY($2::text[])",
        [sequence, leaves],
      );
      return sequence;
    });
  }

  async exportEvidence(actor: Actor, actionId: string): Promise<EvidenceBundle> {
    await this.requireOwner(actor, actionId);
    const events = await this.events(actionId);
    const assigned = await this.database.query(
      "SELECT DISTINCT batch_sequence FROM events WHERE stream_id = $1",
      [actionId],
    );
    if (assigned.some((row) => row.batch_sequence === null)) {
      throw new CerberusError(
        "evidence_pending",
        "Some evidence has not been copied and batched; export is pending",
        503,
      );
    }
    const exportedHashes = new Set(events.map((event) => event.eventHash));
    const batches: EvidenceBundle["batches"] = [];
    for (const assignedRow of assigned) {
      const row = (
        await this.database.query("SELECT * FROM batches WHERE sequence = $1", [
          assignedRow.batch_sequence,
        ])
      )[0]!;
      const batch = BatchSchema.parse(row.payload);
      const leaves = column(row, "leaf_hashes", z.array(z.string()));
      const merkle = buildMerkle(leaves);
      invariant(
        merkle.root === batch.signed.payload.merkleRoot,
        "Stored Merkle batch differs from leaves",
      );
      batches.push({
        batch,
        proofs: merkle.proofs.filter((proof) => exportedHashes.has(proof.eventHash)),
        anchor: row.anchor === null ? null : AnchorSchema.parse(row.anchor),
        anchorError: z.string().nullable().parse(row.anchor_error),
      });
    }
    batches.sort(
      (left, right) => left.batch.signed.payload.sequence - right.batch.signed.payload.sequence,
    );
    return EvidenceBundleSchema.parse({ schemaVersion: 1, events, batches });
  }
}
