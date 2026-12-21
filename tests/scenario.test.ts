import { describe, expect, it } from "vitest";
import { runScenario } from "../src/development/scenario.js";

describe("authenticated MCP deployment through isolated services", () => {
  it.each([
    ["success", "rollout_succeeded", "succeeded", 1, 6],
    ["failure", "rollout_failed", "failed", 1, 6],
    ["rejected", "rejected", "not_dispatched", 0, 3],
  ] as const)(
    "verifies %s without inventing success",
    async (scenario, state, execution, count, events) => {
      const result = await runScenario(scenario);
      expect(result.timeline.state).toBe(state);
      expect(result.timeline.workflowPending).toBe(false);
      expect(result.timeline.evidenceCopiesPending).toBe(0);
      expect(result.timeline.eventsAwaitingBatch).toBe(0);
      expect(result.verification).toMatchObject({
        state,
        execution,
        evaluation: {
          claim: { outcome: "succeeded", actionId: result.timeline.actionId },
          verdict: scenario === "success" ? "consistent_same_operator" : "contradicted",
          mismatches: scenario === "success" ? [] : ["outcome"],
        },
        eventCount: events,
        evidenceIntegrity: "verified",
        anchoring: "not_verified",
        authorization: scenario === "rejected" ? "rejected" : "verified",
        policy: {
          decision: scenario === "rejected" ? "denied" : "allowed",
          code: scenario === "rejected" ? "target_not_allowed" : "authorized",
          reproduced: true,
        },
        observerIndependence: scenario === "rejected" ? "not_observed" : "same_operator",
        ledger: { index: 1 },
      });
      expect(result.ledger).toMatchObject({
        checkpointIndex: 1,
        verifiedActions: 1,
        complete: true,
        witness: { independent: false },
      });
      expect(result.deploymentCount).toBe(count);
      expect(result.replayProtected).toBe(true);
      expect(result.servicesStoppedBeforeVerification).toBe(true);
      expect(result.tamperRejection).toBe("Invalid event signature");
      expect(result.batches[0]?.leafCount).toBe(events);
      expect(result.trace.actionId).toBe(result.timeline.actionId);
      expect(
        result.trace.entries.filter(
          (entry) =>
            entry.source === "gateway" &&
            entry.target === "recorder" &&
            entry.http?.path === "/v1/actions",
        ),
      ).toHaveLength(2);
      expect(
        result.trace.entries.filter((entry) => entry.http?.path === "/v1/execute"),
      ).toHaveLength(count);
      expect(result.trace.entries.some((entry) => entry.http?.path === "/v1/observe")).toBe(
        scenario !== "rejected",
      );
      expect(result.trace.entries).toContainEqual(
        expect.objectContaining({
          source: "auditor",
          operation: "Verifier self-test rejected an altered event: Invalid event signature",
          status: "ok",
        }),
      );
      expect(JSON.stringify(result.trace)).not.toMatch(/Bearer |PRIVATE KEY|"Authorization"/);
    },
  );
});
