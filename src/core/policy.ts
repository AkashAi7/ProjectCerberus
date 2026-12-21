import { hash } from "./crypto.js";
import type {
  Action,
  Actor,
  DeploymentPreview,
  DeploymentRequest,
  DeploymentScope,
  Policy,
  PolicyCommitment,
  PolicyDisclosure,
  State,
  Target,
} from "./schemas.js";
import { CerberusError, invariant } from "./errors.js";

const tenantHash = (tenantId: string) => hash("policy-tenant", tenantId);
const targetIdHash = (targetId: string) => hash("policy-target-id", targetId);

export function commitPolicy(policy: Policy, targets: readonly Target[]): PolicyCommitment {
  return {
    schemaVersion: 1,
    policyVersion: policy.version,
    authorizationTtlSeconds: policy.authorizationTtlSeconds,
    rules: policy.rules.map((rule) => ({
      tenantHash: tenantHash(rule.tenantId),
      ruleHash: hash("policy-rule", rule),
    })),
    targets: targets.map((target) => ({
      idHash: targetIdHash(target.id),
      targetHash: hash("policy-target", target),
    })),
  };
}

export function policyHash(commitment: PolicyCommitment): string {
  return hash("policy", commitment);
}

/** Discloses only the caller tenant's rules and the requested target, so a verifier can re-run the decision. */
export function disclosePolicy(
  policy: Policy,
  targets: readonly Target[],
  actor: Actor,
  request: DeploymentRequest,
  decision: { allowed: boolean; code: string },
): PolicyDisclosure {
  return {
    schemaVersion: 1,
    commitment: commitPolicy(policy, targets),
    rules: policy.rules.filter((rule) => rule.tenantId === actor.principal.tenantId),
    target: targets.find((target) => target.id === request.targetId) ?? null,
    scopes: actor.scopes,
    decision: { allowed: decision.allowed, code: decision.code },
  };
}

export function verifyPolicyDisclosure(
  disclosure: PolicyDisclosure,
  action: Action,
  policyVersion: string,
): DeploymentPreview & { policyHash: string } {
  const { commitment } = disclosure;
  invariant(commitment.policyVersion === policyVersion, "Disclosed policy version mismatch");
  const tenant = tenantHash(action.principal.tenantId);
  const committedRules = commitment.rules
    .filter((rule) => rule.tenantHash === tenant)
    .map((rule) => rule.ruleHash)
    .sort();
  const disclosedRules = disclosure.rules
    .map((rule) => {
      invariant(
        rule.tenantId === action.principal.tenantId,
        "Disclosed another tenant's policy rule",
      );
      return hash("policy-rule", rule);
    })
    .sort();
  invariant(
    committedRules.length === disclosedRules.length &&
      committedRules.every((ruleHash, index) => ruleHash === disclosedRules[index]),
    "Disclosed policy rules do not match the committed policy",
  );
  const committedTargets = commitment.targets.filter(
    (target) => target.idHash === targetIdHash(action.request.targetId),
  );
  if (disclosure.target === null) {
    invariant(committedTargets.length === 0, "Recorder withheld a committed target");
  } else {
    invariant(
      disclosure.target.id === action.request.targetId &&
        committedTargets.length === 1 &&
        committedTargets[0]!.targetHash === hash("policy-target", disclosure.target),
      "Disclosed target does not match the committed policy",
    );
  }
  const recomputed = authorize(
    { principal: action.principal, scopes: disclosure.scopes },
    action.request,
    {
      schemaVersion: 1,
      version: policyVersion,
      authorizationTtlSeconds: commitment.authorizationTtlSeconds,
      rules: disclosure.rules,
    },
    disclosure.target === null ? [] : [disclosure.target],
  );
  invariant(
    recomputed.allowed === disclosure.decision.allowed &&
      recomputed.code === disclosure.decision.code,
    "Policy decision cannot be reproduced from the committed policy",
  );
  return { policyHash: policyHash(commitment), ...recomputed };
}

export function authorize(
  actor: Actor,
  request: DeploymentScope,
  policy: Policy,
  targets: readonly Target[],
): DeploymentPreview {
  const target = targets.find((candidate) => candidate.id === request.targetId);
  if (!target || target.environment !== request.environment) {
    return { allowed: false, code: "target_not_allowed" };
  }
  const matching = policy.rules.filter(
    (rule) =>
      rule.tenantId === actor.principal.tenantId &&
      rule.subject === actor.principal.subject &&
      actor.scopes.includes(rule.requiredScope) &&
      rule.targets.includes(request.targetId),
  );
  if (!matching.length) return { allowed: false, code: "identity_or_scope_not_allowed" };
  const limit = Math.min(...matching.map((rule) => rule.maxBlastRadius ?? Infinity));
  if (!Number.isFinite(limit))
    return target.consumers
      ? { allowed: false, code: "impact_limit_missing" }
      : { allowed: true, code: "authorized" };
  if (
    !target.consumers ||
    (target.consumers.length > 0 && !target.consumers.some(([from]) => from === target.id))
  )
    return {
      allowed: false,
      code: "impact_unknown",
      blastRadius: { limit, resources: null, links: [] },
    };

  // Follow producer -> consumer links. A shared dependency or cycle counts only once.
  const outgoing = new Map<string, Set<string>>();
  for (const [producer, consumer] of target.consumers) {
    if (!outgoing.has(producer)) outgoing.set(producer, new Set());
    outgoing.get(producer)!.add(consumer);
  }
  const reached = new Set([target.id]);
  const links: [string, string][] = [];
  for (const resource of reached) {
    for (const consumer of outgoing.get(resource) ?? []) {
      links.push([resource, consumer]);
      reached.add(consumer);
    }
  }
  const allowed = reached.size <= limit;
  return {
    allowed,
    code: allowed ? "authorized" : "blast_radius_exceeded",
    blastRadius: { limit, resources: [...reached], links },
  };
}

export function requireTarget(targets: readonly Target[], targetId: string): Target {
  const target = targets.find((candidate) => candidate.id === targetId);
  if (!target)
    throw new CerberusError("target_not_allowed", "Deployment target is not allowlisted", 403);
  return target;
}

const transitions: Record<State, readonly State[]> = {
  requested: ["authorized", "rejected"],
  authorized: ["dispatch_started", "rejected"],
  dispatch_started: ["provider_accepted", "rollout_failed", "outcome_unknown"],
  provider_accepted: ["rollout_succeeded", "rollout_failed", "outcome_unknown"],
  outcome_unknown: ["provider_accepted", "rollout_succeeded", "rollout_failed"],
  rejected: [],
  rollout_succeeded: [],
  rollout_failed: [],
};

export function assertTransition(previous: State, next: State): void {
  invariant(
    transitions[previous].includes(next),
    `Invalid action transition: ${previous} -> ${next}`,
  );
}

export function isTerminal(state: State): boolean {
  return state === "rejected" || state === "rollout_succeeded" || state === "rollout_failed";
}
