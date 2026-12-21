import { z } from "zod";
import type { EvidenceCipher } from "../core/crypto.js";
import { hash, verifySignature, type Signer } from "../core/crypto.js";
import { CerberusError, invariant, logError } from "../core/errors.js";
import { requireTarget } from "../core/policy.js";
import {
  AuthorizationSchema,
  ObservationSchema,
  ReceiptPayloadSchema,
  ReceiptSchema,
  type Authorization,
  type Observation,
  type Receipt,
  type Target,
  type Trust,
} from "../core/schemas.js";
import { column, initializeDatabase, type Database, type Row } from "../infra/database.js";
import { verifyAuthorization } from "../verifier/verify.js";
import { ProviderRejected, type DeploymentProvider } from "./provider.js";

export interface ExecutorResult {
  receipt: Receipt;
  durable: boolean;
}
export interface ExecutorClient {
  execute(authorization: Authorization): Promise<ExecutorResult>;
  reconcile(authorization: Authorization): Promise<ExecutorResult>;
  resolve(observation: Observation): Promise<void>;
}

export class ProtectedExecutor implements ExecutorClient {
  constructor(
    private readonly database: Database,
    private readonly cipher: EvidenceCipher,
    private readonly signer: Signer,
    private readonly trust: Trust,
    private readonly targets: readonly Target[],
    private readonly provider: DeploymentProvider,
  ) {}

  initialize(): Promise<void> {
    return initializeDatabase(this.database, "executor");
  }

  private validate(value: Authorization): Authorization {
    const authorization = AuthorizationSchema.parse(value);
    verifyAuthorization(authorization, this.trust);
    const target = requireTarget(this.targets, authorization.payload.action.request.targetId);
    if (authorization.payload.targetHash || target.consumers)
      invariant(
        authorization.payload.targetHash === hash("policy-target", target),
        "Executor target or dependency map differs from authorization",
      );
    return authorization;
  }

  private validateJournal(row: Row, authorization: Authorization): void {
    invariant(row.action_hash === authorization.payload.actionHash, "Journal action hash mismatch");
    const stored = AuthorizationSchema.parse(
      this.cipher.open(
        row.authorization_envelope,
        `journal:${authorization.payload.action.actionId}`,
      ),
    );
    invariant(
      hash("authorization", stored) === hash("authorization", authorization),
      "Journal authorization mismatch",
    );
  }

  private readReceipt(row: Row, actionId: string): Receipt | null {
    return row.receipt === null
      ? null
      : ReceiptSchema.parse(this.cipher.open(row.receipt, `receipt:${actionId}`));
  }

  async execute(value: Authorization): Promise<ExecutorResult> {
    const authorization = this.validate(value);
    const { action, actionHash } = authorization.payload;
    const shouldDispatch = await this.database.transaction(async (connection) => {
      const existing = (
        await connection.query("SELECT * FROM journal WHERE action_id = $1 FOR UPDATE", [
          action.actionId,
        ])
      )[0];
      if (existing) {
        this.validateJournal(existing, authorization);
        return false;
      }
      const now = new Date().toISOString();
      if (now < authorization.payload.issuedAt || now > authorization.payload.expiresAt) {
        throw new CerberusError(
          "authorization_expired",
          "Authorization is not currently valid",
          403,
        );
      }
      const inserted = await connection.query(
        `INSERT INTO journal(action_id, action_hash, target_id, state, authorization_envelope)
         VALUES ($1, $2, $3, 'dispatch_started', $4)
         ON CONFLICT(action_id) DO NOTHING RETURNING action_id`,
        [
          action.actionId,
          actionHash,
          action.request.targetId,
          JSON.stringify(this.cipher.seal(authorization, `journal:${action.actionId}`)),
        ],
      );
      if (inserted.length === 0) return false;
      const lock = await connection.query(
        `INSERT INTO target_locks(target_id, action_id) VALUES ($1, $2)
         ON CONFLICT(target_id) DO NOTHING RETURNING action_id`,
        [action.request.targetId, action.actionId],
      );
      if (lock.length === 0) {
        throw new CerberusError(
          "target_busy",
          "Target has an unresolved protected deployment",
          409,
        );
      }
      return true;
    });
    if (!shouldDispatch) return this.reconcile(authorization);
    let status: Receipt["payload"]["status"];
    let operation: Receipt["payload"]["operation"] = null;
    let code: string | null = null;
    try {
      operation = await this.provider.dispatch(action);
      status = "provider_accepted";
    } catch (error) {
      logError("executor-provider", error, action.actionId);
      status = error instanceof ProviderRejected ? "rollout_failed" : "outcome_unknown";
      code = error instanceof CerberusError ? error.code : "unexpected_provider_failure";
    }
    return this.recordReceipt(authorization, status, operation, code, false);
  }

  private async recordReceipt(
    authorization: Authorization,
    status: Receipt["payload"]["status"],
    operation: Receipt["payload"]["operation"],
    code: string | null,
    reconciled: boolean,
  ): Promise<ExecutorResult> {
    const { action, actionHash } = authorization.payload;
    const payload = ReceiptPayloadSchema.parse({
      schemaVersion: 1,
      actionId: action.actionId,
      actionHash,
      authorizationHash: hash("authorization", authorization),
      targetId: action.request.targetId,
      executorIdentity: this.signer.identity,
      status,
      operation,
      code,
      reconciled,
      recordedAt: new Date().toISOString(),
    });
    const receipt = ReceiptSchema.parse(await this.signer.sign("receipt", payload));
    try {
      await this.database.transaction(async (connection) => {
        const rows = await connection.query(
          "UPDATE journal SET state = $2, receipt = $3 WHERE action_id = $1 RETURNING action_id",
          [
            action.actionId,
            status,
            JSON.stringify(this.cipher.seal(receipt, `receipt:${action.actionId}`)),
          ],
        );
        invariant(rows.length === 1, "Executor journal entry disappeared");
        if (status === "rollout_failed") {
          await connection.query("DELETE FROM target_locks WHERE action_id = $1", [
            action.actionId,
          ]);
        }
      });
      return { receipt, durable: true };
    } catch (error) {
      logError("executor-journal-after-dispatch", error, action.actionId);
      return { receipt, durable: false };
    }
  }

  async reconcile(value: Authorization): Promise<ExecutorResult> {
    const authorization = this.validate(value);
    const { action } = authorization.payload;
    const row = (
      await this.database.query("SELECT * FROM journal WHERE action_id = $1", [action.actionId])
    )[0];
    if (!row) {
      throw new CerberusError(
        "journal_missing",
        "No journal entry exists; no provider retry will be attempted automatically",
        409,
      );
    }
    this.validateJournal(row, authorization);
    const receipt = this.readReceipt(row, action.actionId);
    if (receipt !== null && receipt.payload.status !== "outcome_unknown")
      return { receipt, durable: true };
    const operation = await this.provider.reconcile(action);
    return this.recordReceipt(
      authorization,
      operation === null ? "outcome_unknown" : "provider_accepted",
      operation,
      operation === null ? "manual_resolution_required" : null,
      true,
    );
  }

  async resolve(value: Observation): Promise<void> {
    const observation = ObservationSchema.parse(value);
    const payload = observation.payload;
    verifySignature(
      "observation",
      observation,
      this.trust,
      "observer",
      payload.observerIdentity,
      payload.observedAt,
    );
    invariant(
      payload.status === "rollout_succeeded" || payload.status === "rollout_failed",
      "Only an independently observed terminal outcome releases a target",
    );
    await this.database.transaction(async (connection) => {
      const row = (
        await connection.query("SELECT * FROM journal WHERE action_id = $1 FOR UPDATE", [
          payload.actionId,
        ])
      )[0];
      invariant(row !== undefined, "Executor journal entry is missing");
      invariant(
        row.action_hash === payload.actionHash && row.target_id === payload.targetId,
        "Resolution action mismatch",
      );
      const receipt = this.readReceipt(row, payload.actionId);
      invariant(
        receipt !== null && receipt.payload.status === "provider_accepted",
        "Resolution requires durable acceptance",
      );
      invariant(
        hash("operation", receipt.payload.operation) === hash("operation", payload.operation),
        "Resolution operation mismatch",
      );
      const state = column(row, "state", z.string());
      invariant(
        state === "provider_accepted" || state === "outcome_unknown" || state === payload.status,
        "Conflicting terminal resolution",
      );
      await connection.query("UPDATE journal SET state = $2 WHERE action_id = $1", [
        payload.actionId,
        payload.status,
      ]);
      await connection.query("DELETE FROM target_locks WHERE action_id = $1", [payload.actionId]);
    });
  }
}
