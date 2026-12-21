import { randomUUID } from "node:crypto";
import { z } from "zod";
import { hash } from "../core/crypto.js";
import { CerberusError, invariant, logError } from "../core/errors.js";
import { isTerminal } from "../core/policy.js";
import { ObservationSchema, ReceiptSchema, type Receipt, type Trust } from "../core/schemas.js";
import type { ExecutorClient, ExecutorResult } from "../executor/executor.js";
import type { Connection } from "../infra/database.js";
import type { ObserverClient } from "../observer/observer.js";
import { verifyExecutorReceipt, verifyObserverObservation } from "../verifier/verify.js";
import type { Recorder } from "./recorder.js";
import { type ActionRecord } from "./recorder.js";

interface Claim {
  actionId: string;
  owner: string;
  kind: "dispatch" | "reconcile" | "observe" | "resolve";
  attempts: number;
  record: ActionRecord;
}

export class OutboxWorker {
  constructor(
    private readonly recorder: Recorder,
    private readonly executor: ExecutorClient,
    private readonly observer: ObserverClient,
    private readonly trust: Trust,
    private readonly pollMs = 1000,
  ) {}

  private async claim(): Promise<Claim | null> {
    return this.recorder.database.transaction(async (connection) => {
      const row = (
        await connection.query(
          `SELECT * FROM outbox WHERE next_attempt_at <= now()
           AND (state = 'pending' OR (state = 'working' AND lease_until <= now()))
           ORDER BY next_attempt_at, action_id LIMIT 1 FOR UPDATE SKIP LOCKED`,
        )
      )[0];
      if (!row) return null;
      const actionId = z.uuid().parse(row.action_id);
      const record = await this.recorder.load(actionId, connection, true);
      const kind = z.enum(["dispatch", "reconcile", "observe", "resolve"]).parse(row.kind);
      if (record.status === "authorized" && kind === "dispatch") {
        invariant(record.authorization !== null, "Authorized action is missing its grant");
        if (new Date().toISOString() > record.authorization.payload.expiresAt) {
          await this.recorder.append(connection, record, "rejected", {
            code: "authorization_expired_before_dispatch",
          });
          await connection.query("UPDATE outbox SET state = 'done' WHERE action_id = $1", [
            actionId,
          ]);
          return null;
        }
        await this.recorder.append(connection, record, "dispatch_started", {
          authorizationHash: hash("authorization", record.authorization),
        });
      }
      const owner = randomUUID();
      const attempts = z.number().parse(row.attempts) + 1;
      await connection.query(
        `UPDATE outbox SET state = 'working', lease_owner = $2, lease_until = $3,
         attempts = $4 WHERE action_id = $1`,
        [actionId, owner, new Date(Date.now() + 60000).toISOString(), attempts],
      );
      return { actionId, owner, kind, attempts, record };
    });
  }

  private async owned(connection: Connection, claim: Claim): Promise<boolean> {
    const row = (
      await connection.query(
        "SELECT lease_owner, state FROM outbox WHERE action_id = $1 FOR UPDATE",
        [claim.actionId],
      )
    )[0];
    return row?.lease_owner === claim.owner && row.state === "working";
  }

  private async queue(
    connection: Connection,
    claim: Claim,
    kind: Claim["kind"],
    state: "pending" | "done" | "blocked",
    code: string | null = null,
    delay = this.pollMs,
  ): Promise<void> {
    await connection.query(
      `UPDATE outbox SET kind = $2, state = $3, last_error = $4, next_attempt_at = $5,
       lease_owner = NULL, lease_until = NULL WHERE action_id = $1 AND lease_owner = $6`,
      [claim.actionId, kind, state, code, new Date(Date.now() + delay).toISOString(), claim.owner],
    );
  }

  private async acceptedReceipt(actionId: string): Promise<Receipt> {
    const events = await this.recorder.events(actionId);
    const accepted = events.findLast((entry) => entry.event.payload.type === "provider_accepted");
    invariant(accepted !== undefined, "No durable executor acceptance exists");
    return z.object({ receipt: ReceiptSchema }).passthrough().parse(accepted.event.payload.data)
      .receipt;
  }

  private async captureResult(claim: Claim, result: ExecutorResult): Promise<void> {
    const authorization = claim.record.authorization;
    invariant(authorization !== null, "Execution has no authorization");
    const receipt = ReceiptSchema.parse(result.receipt);
    verifyExecutorReceipt(receipt, claim.record.action, authorization, this.trust);
    await this.recorder.database.transaction(async (connection) => {
      if (!(await this.owned(connection, claim))) return;
      const record = await this.recorder.load(claim.actionId, connection, true);
      const status = receipt.payload.status;
      if (!result.durable || status === "outcome_unknown") {
        const code = result.durable
          ? (receipt.payload.code ?? "provider_outcome_unknown")
          : "executor_journal_not_durable";
        if (record.status !== "outcome_unknown") {
          await this.recorder.append(connection, record, "outcome_unknown", { code, receipt });
        }
        await this.queue(
          connection,
          claim,
          "reconcile",
          code === "manual_resolution_required" ? "blocked" : "pending",
          code,
        );
      } else if (status === "provider_accepted") {
        if (record.status !== "provider_accepted") {
          await this.recorder.append(connection, record, "provider_accepted", {
            receipt,
            durable: true,
          });
        }
        await this.queue(connection, claim, "observe", "pending");
      } else {
        await this.recorder.append(connection, record, "rollout_failed", { receipt });
        await this.queue(connection, claim, "dispatch", "done");
      }
    });
  }

  private async observe(claim: Claim): Promise<void> {
    const receipt = await this.acceptedReceipt(claim.actionId);
    invariant(receipt.payload.operation !== null, "Accepted operation reference is missing");
    const observation = await this.observer.observe(claim.record.action, receipt);
    verifyObserverObservation(observation, claim.record.action, receipt, this.trust);
    await this.recorder.database.transaction(async (connection) => {
      if (!(await this.owned(connection, claim))) return;
      const record = await this.recorder.load(claim.actionId, connection, true);
      if (isTerminal(record.status)) return;
      const status = observation.payload.status;
      if (status === "provider_accepted") {
        await this.queue(connection, claim, "observe", "pending");
      } else if (status === "outcome_unknown") {
        if (record.status !== "outcome_unknown") {
          await this.recorder.append(connection, record, status, {
            code: observation.payload.code ?? "observation_uncertain",
            observation,
          });
        }
        await this.queue(connection, claim, "observe", "blocked", observation.payload.code);
      } else {
        await this.recorder.append(connection, record, status, { observation });
        await this.queue(connection, claim, "resolve", "pending", null, 0);
      }
    });
  }

  private async resolve(claim: Claim): Promise<void> {
    const events = await this.recorder.events(claim.actionId);
    const last = events[events.length - 1]!;
    const observation = z
      .object({ observation: ObservationSchema })
      .strict()
      .parse(last.event.payload.data).observation;
    await this.executor.resolve(observation);
    await this.recorder.database.transaction(async (connection) => {
      if (await this.owned(connection, claim)) {
        await this.queue(connection, claim, "resolve", "done", null, 0);
      }
    });
  }

  private async failure(claim: Claim, error: unknown): Promise<void> {
    logError("recorder-outbox", error, claim.actionId);
    const code = error instanceof CerberusError ? error.code : "protected_service_unavailable";
    await this.recorder.database.transaction(async (connection) => {
      if (!(await this.owned(connection, claim))) return;
      const record = await this.recorder.load(claim.actionId, connection, true);
      if (code === "target_busy") {
        await this.queue(connection, claim, claim.kind, "pending", code);
        return;
      }
      if (!isTerminal(record.status) && record.status !== "outcome_unknown") {
        await this.recorder.append(connection, record, "outcome_unknown", { code });
      }
      const nextKind = claim.kind === "dispatch" ? "reconcile" : claim.kind;
      await this.queue(
        connection,
        claim,
        nextKind,
        code === "journal_missing" || code === "authorization_expired" ? "blocked" : "pending",
        code,
        Math.min(60000, Math.max(this.pollMs, 1000) * 2 ** Math.min(claim.attempts - 1, 6)),
      );
    });
  }

  async runOnce(): Promise<boolean> {
    const claim = await this.claim();
    if (claim === null) return false;
    try {
      if (claim.kind === "observe") await this.observe(claim);
      else if (claim.kind === "resolve") await this.resolve(claim);
      else {
        invariant(claim.record.authorization !== null, "Dispatch grant is missing");
        const result =
          claim.kind === "dispatch"
            ? await this.executor.execute(claim.record.authorization)
            : await this.executor.reconcile(claim.record.authorization);
        await this.captureResult(claim, result);
      }
    } catch (error) {
      await this.failure(claim, error);
    }
    return true;
  }
}
