import { z } from "zod";
import { hash } from "../core/crypto.js";
import { invariant } from "../core/errors.js";
import { OperationSchema, type Action, type Operation } from "../core/schemas.js";
import { column, type Database } from "../infra/database.js";
import type { DeploymentProvider, ProviderObservation } from "./provider.js";

export class SimulatedProvider implements DeploymentProvider {
  constructor(
    private readonly database: Database,
    private readonly outcome: "succeed" | "fail" | "pending" = "succeed",
  ) {}

  async initialize(): Promise<void> {
    await this.database.exec(`
      CREATE TABLE IF NOT EXISTS simulated_operations (
        generation BIGSERIAL PRIMARY KEY,
        action_id UUID NOT NULL UNIQUE,
        action_hash TEXT NOT NULL,
        operation JSONB,
        polls INTEGER NOT NULL DEFAULT 0,
        outcome TEXT NOT NULL
      );
    `);
  }

  async dispatch(action: Action): Promise<Operation> {
    return this.database.transaction(async (connection) => {
      await connection.query(
        `INSERT INTO simulated_operations(action_id, action_hash, outcome)
         VALUES ($1, $2, $3) ON CONFLICT(action_id) DO NOTHING`,
        [action.actionId, hash("action", action), this.outcome],
      );
      const row = (
        await connection.query(
          "SELECT * FROM simulated_operations WHERE action_id = $1 FOR UPDATE",
          [action.actionId],
        )
      )[0]!;
      invariant(row.action_hash === hash("action", action), "Simulator idempotency conflict");
      if (row.operation !== null) return OperationSchema.parse(row.operation);
      const generation = Number(column(row, "generation", z.union([z.string(), z.number()])));
      const operation: Operation = {
        operationId: `simulated:${action.actionId}`,
        resourceUid: `simulated-${action.request.targetId}`,
        generation,
        artifactDigest: action.request.artifactDigest,
      };
      await connection.query(
        "UPDATE simulated_operations SET operation = $2 WHERE action_id = $1",
        [action.actionId, JSON.stringify(operation)],
      );
      return operation;
    });
  }

  async reconcile(action: Action): Promise<Operation | null> {
    const row = (
      await this.database.query("SELECT * FROM simulated_operations WHERE action_id = $1", [
        action.actionId,
      ])
    )[0];
    if (!row) return null;
    invariant(row.action_hash === hash("action", action), "Simulator action hash mismatch");
    return OperationSchema.parse(row.operation);
  }

  async observe(action: Action, operation: Operation): Promise<ProviderObservation> {
    const row = (
      await this.database.query(
        "UPDATE simulated_operations SET polls = polls + 1 WHERE action_id = $1 RETURNING *",
        [action.actionId],
      )
    )[0];
    if (!row)
      return { status: "outcome_unknown", operation: null, code: "simulated_operation_missing" };
    invariant(row.action_hash === hash("action", action), "Simulator observation mismatch");
    const polls = column(row, "polls", z.number());
    const outcome = column(row, "outcome", z.enum(["succeed", "fail", "pending"]));
    if (polls < 2 || outcome === "pending") {
      return { status: "provider_accepted", operation, code: null };
    }
    return outcome === "succeed"
      ? { status: "rollout_succeeded", operation, code: null }
      : { status: "rollout_failed", operation, code: "simulated_rollout_failed" };
  }

  async deploymentCount(): Promise<number> {
    const row = (
      await this.database.query("SELECT COUNT(*) AS count FROM simulated_operations")
    )[0]!;
    return Number(row.count);
  }
}
