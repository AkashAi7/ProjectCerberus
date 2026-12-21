import { z } from "zod";
import { hash, verifySignature, type Signer } from "../core/crypto.js";
import { invariant } from "../core/errors.js";
import { requireTarget } from "../core/policy.js";
import {
  ActionSchema,
  ObservationPayloadSchema,
  ObservationSchema,
  ReceiptSchema,
  type Action,
  type Observation,
  type Receipt,
  type Target,
  type Trust,
} from "../core/schemas.js";
import type { DeploymentProvider } from "../executor/provider.js";

export const ObservationRequestSchema = z
  .object({ action: ActionSchema, receipt: ReceiptSchema })
  .strict();

export interface ObserverClient {
  observe(action: Action, receipt: Receipt): Promise<Observation>;
}

/**
 * Holds the observer signing key and its own read-only view of the destination.
 * It checks the executor's receipt itself rather than trusting the recorder that asks.
 */
export class IndependentObserver implements ObserverClient {
  constructor(
    private readonly provider: Pick<DeploymentProvider, "observe">,
    private readonly signer: Signer,
    private readonly trust: Trust,
    private readonly targets: readonly Target[],
  ) {
    invariant(
      trust.keys.some(
        (key) =>
          key.role === "observer" && key.keyId === signer.keyId && key.identity === signer.identity,
      ),
      "Observer signer is not registered as an observer key",
    );
  }

  async observe(actionValue: Action, receiptValue: Receipt): Promise<Observation> {
    const { action, receipt } = ObservationRequestSchema.parse({
      action: actionValue,
      receipt: receiptValue,
    });
    const payload = receipt.payload;
    verifySignature(
      "receipt",
      receipt,
      this.trust,
      "executor",
      payload.executorIdentity,
      payload.recordedAt,
    );
    invariant(payload.actionId === action.actionId, "Receipt action ID mismatch");
    invariant(payload.actionHash === hash("action", action), "Receipt action hash mismatch");
    invariant(payload.targetId === action.request.targetId, "Receipt target mismatch");
    invariant(
      payload.status === "provider_accepted" && payload.operation !== null,
      "Receipt is not an acceptance",
    );
    const target = requireTarget(this.targets, action.request.targetId);
    let result = await this.provider.observe(action, payload.operation);
    if (
      result.status === "provider_accepted" &&
      Date.now() - Date.parse(payload.recordedAt) > target.rolloutTimeoutSeconds * 1000
    ) {
      result = {
        status: "outcome_unknown",
        operation: result.operation,
        code: "rollout_observation_timeout",
      };
    }
    return ObservationSchema.parse(
      await this.signer.sign(
        "observation",
        ObservationPayloadSchema.parse({
          schemaVersion: 1,
          actionId: action.actionId,
          actionHash: payload.actionHash,
          targetId: action.request.targetId,
          observerIdentity: this.signer.identity,
          status: result.status,
          operation: result.operation,
          code: result.code,
          observedAt: new Date().toISOString(),
        }),
      ),
    );
  }
}
