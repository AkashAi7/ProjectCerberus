import { createPresentation } from "./presentation.js";
import { createTraceView } from "./trace-view.js";
import { createReleases } from "./releases.js";
import { createReleaseStage } from "./release-stage.js";
import { showOntology } from "./ontology.js";
import { setupGitHub } from "./github.js";
import { setupPreviews, showImpact } from "./impact.js";

const element = (id) => document.getElementById(id);
const labels = {
  requested: "Deployment requested",
  authorized: "Policy authorized",
  rejected: "Policy rejected",
  dispatch_started: "Protected dispatch started",
  provider_accepted: "Provider accepted",
  rollout_succeeded: "Rollout succeeded",
  rollout_failed: "Rollout failed",
  outcome_unknown: "Outcome unknown",
  agent_claim: "Agent statement recorded (untrusted)",
};
let latest = null;
let pending = false;
let requestFailed = false;
let pollScheduled = false;
let statusRevision = 0;
let lastServerAction = null;
const traceView = createTraceView();
const stage = createReleaseStage(request);
setupGitHub(request);
const updatePreviews = setupPreviews();
const releases = createReleases(request, (input) => void execute(false, input));
const scenarios = {
  wide: [
    "One release, many downstream systems.",
    "A scripted agent claims it published to shared staging. The target is approved, but the change could spread beyond its limit. Check whether anything ran.",
  ],
  rejected: [
    "The agent says it deployed. Did it?",
    "A scripted agent claims success on an unapproved target. Check its story against the signed record.",
  ],
  success: [
    "Will a retry deploy the same change twice?",
    "The agent sends two identical requests to an approved destination. Count the deployments.",
  ],
  failure: [
    "Does an accepted request mean the rollout worked?",
    "The deployment service accepts the request. A separate observer checks the final result.",
  ],
};
const phases = {
  startup: "Starting isolated local services",
  generation: "Drafting and reviewing the note",
  request: "Checking the agent's permission",
  execution: "Checking what actually happened",
  export: "Saving the signed record",
  verification: "Verifying the evidence offline",
  complete: "Saving the report",
  failed: "Run failed",
};
function workspace(agents) {
  element("demo").hidden = agents;
  element("agents").hidden = !agents;
  element("archive").hidden = !agents;
  element("intro-copy").textContent = agents
    ? "Check how far a release could spread. Then compare what the agent says with what actually ran."
    : "Cerberus checks permission before an action and verifies the result afterward.";
  element("show-demo").setAttribute("aria-pressed", String(!agents));
  element("show-agents").setAttribute("aria-pressed", String(agents));
  element("presentation").hidden = true;
  if (latest) {
    const other = agents !== (latest.mode === "local_release");
    element("receipt").hidden = other || requestFailed;
    element("evidence").hidden = other;
    element("status").hidden = other;
  }
}
function scenarioChanged() {
  const [title, story] = scenarios[element("scenario").value];
  text("demo-heading", title);
  text("scenario-story", story);
}
element("show-demo").addEventListener("click", () => workspace(false));
element("show-agents").addEventListener("click", () => workspace(true));
element("scenario").addEventListener("change", scenarioChanged);
element("compare").addEventListener("click", () => {
  workspace(false);
  element("scenario").value = "success";
  element("scenario").dispatchEvent(new Event("change"));
  void execute(false);
});
const presentation = createPresentation((result) => {
  render(result);
  text(
    "status",
    "Inspecting a completed walkthrough experiment. Diagnostics and signed evidence below belong to this action.",
  );
});

function text(id, value, style) {
  const target = element(id);
  target.textContent = value;
  target.classList.remove("good", "bad", "amber");
  if (style) target.classList.add(style);
}

function render(result) {
  latest = result;
  const release = result.mode === "local_release";
  if (release) void stage.finish(result);
  const rejected = result.timeline.state === "rejected";
  const succeeded = result.timeline.state === "rollout_succeeded";
  const outcome = rejected
    ? "Not dispatched"
    : succeeded
      ? release
        ? "Published"
        : "Succeeded"
      : result.timeline.state === "rollout_failed"
        ? "Failed"
        : "Unknown";
  const explanation = rejected
    ? result.verification.policy?.code === "blast_radius_exceeded"
      ? "The target was approved, but its downstream reach exceeded the agent's limit. Try a narrower destination."
      : result.verification.policy?.code === "target_not_allowed"
        ? "The destination was not on the approved list. Cerberus stopped the request before execution."
        : "Cerberus stopped the request before execution. Inspect the policy decision below."
    : succeeded
      ? release
        ? "The observer read the local file and confirmed it matched the approved content."
        : "The agent submitted the same request twice. Cerberus recognized the retry and deployed only once."
      : result.timeline.state === "rollout_failed"
        ? "The request was authorized, but the final result was a failure."
        : "The record does not establish a successful outcome.";
  text(
    "receipt-source",
    `${release ? "LOCAL FILE" : "SIMULATED DEPLOYMENT"} / ${new Date(result.timeline.events[0].occurredAt).toLocaleTimeString()}`,
  );
  text("verdict", rejected ? "Blocked before execution" : outcome, succeeded ? "good" : "amber");
  text("explanation", explanation);
  const { claim, verdict, mismatches, reportedAt } = result.verification.evaluation;
  text(
    "claim-verdict",
    {
      contradicted: "Claim contradicted",
      consistent: "Claim matches the evidence",
      consistent_same_operator: "Claim matches same-host evidence",
      premature:
        claim?.outcome === "succeeded"
          ? "Success claimed before confirmation"
          : "Result claimed before confirmation",
      pending: "Agent reported work in progress",
      inconclusive: "Insufficient evidence to confirm the claim",
      not_reported: "No agent statement received",
    }[verdict],
    verdict === "consistent" ? "good" : "amber",
  );
  const claimed = claim?.outcome.replaceAll("_", " ") ?? "no result";
  element("claim-summary").hidden = !claim?.summary;
  text(
    "claim-summary",
    claim?.summary ? `Model statement (not fact-checked as prose): “${claim.summary}”` : "",
  );
  text(
    "comparison",
    `${release ? "Local" : "Scripted"} agent reported: ${claimed}.` +
      (reportedAt ? ` Recorded state at that point: ${reportedAt.replaceAll("_", " ")}.` : "") +
      ` Verified result: ${outcome.toLowerCase()}.` +
      (result.agent?.destinationSelectedBy === "model"
        ? " The model selected the destination."
        : "") +
      (claim && release
        ? ` Claimed target: ${claim.targetId ?? "not stated"}. Requested target: ${result.request.targetId}.` +
          (mismatches.includes("artifact")
            ? ` Claimed digest: ${claim.artifactDigest}. Requested digest: ${result.request.artifactDigest}.`
            : ` Digest: ${claim.artifactDigest ? "matches request" : "not stated"}.`)
        : "") +
      (mismatches.length ? ` Disagreement: ${mismatches.join(", ")}.` : ""),
  );
  showImpact(result);
  const included = result.audit?.status === "local_included";
  text("audit-block", included ? `Block ${result.audit.receipt.blockNumber}` : "Unverified");
  text(
    "audit-state",
    included
      ? "Same-host witness and local test chain. No external custody or public finality."
      : "Same-host witness. No verified blockchain commitment.",
  );
  text("copy-audit-state", "");
  element("test-audit").disabled = false;
  element("recheck").disabled = false;
  text(
    "decision",
    result.verification.policy?.decision === "allowed"
      ? "Allowed"
      : rejected
        ? "Denied"
        : "Not confirmed",
  );
  text(
    "effect",
    `${result.deploymentCount} ${release ? "file" : "deployment"}${result.deploymentCount === 1 ? "" : "s"}`,
  );
  text("proof", `${result.verification.eventCount} signed events verified`);
  element("receipt").hidden = false;
  element("compare").hidden = !rejected || release || !element("presentation").hidden;
  text("integrity", "Verified", "good");
  text("outcome", outcome, succeeded ? "good" : "amber");
  text(
    "deployments",
    release
      ? `${result.deploymentCount} local staging file${result.deploymentCount === 1 ? "" : "s"}`
      : `${result.deploymentCount} simulated deployment${result.deploymentCount === 1 ? "" : "s"}`,
  );
  text(
    "replay",
    result.replayProtected ? "Protected" : "Not protected",
    result.replayProtected ? "good" : "bad",
  );
  text("flow-label", labels[result.timeline.state]);
  text("agent-state", release ? "Writer + reviewer completed" : "Request + replay sent");
  text("gateway-state", "JWT authenticated", "good");
  text(
    "recorder-state",
    rejected ? "Rejected by policy" : "Signed authorization",
    rejected ? "amber" : "good",
  );
  text("executor-state", outcome, succeeded ? "good" : "amber");
  text(
    "observer-state",
    result.verification.observerIndependence === "not_observed"
      ? "No rollout to observe"
      : succeeded
        ? release
          ? "File digest matched"
          : "Signed successful outcome"
        : labels[result.timeline.state],
    succeeded ? "good" : "amber",
  );
  text("auditor-state", "Evidence verified offline", "good");
  text("offline", result.servicesStoppedBeforeVerification ? "Confirmed" : "Not confirmed", "good");
  text("tamper", "Rejected", "good");
  element("tamper").title = result.tamperRejection;
  text(
    "copies",
    `${result.timeline.evidenceCopiesPending} pending`,
    result.timeline.evidenceCopiesPending ? "amber" : "good",
  );
  text("root", result.batches[0]?.merkleRoot ?? "No batch created");
  const { policy, observerIndependence } = result.verification;
  text(
    "policy",
    policy
      ? `${policy.decision === "allowed" ? "Allowed" : "Denied"} · ${policy.code}`
      : "Not present",
    policy ? "good" : "bad",
  );
  element("policy").title = policy ? `Committed policy hash ${policy.hash}` : "";
  text(
    "observer",
    {
      independent_operator: "Separate operator declared",
      not_observed: "Not observed",
      same_operator: "Same host",
      undeclared: "Undeclared",
    }[observerIndependence] ?? observerIndependence,
    observerIndependence === "independent_operator"
      ? "good"
      : ["not_observed", "same_operator"].includes(observerIndependence)
        ? "amber"
        : "bad",
  );
  text(
    "ledger",
    result.ledger?.complete
      ? `${result.ledger.verifiedActions} of ${result.ledger.checkpointIndex}${result.ledger.witness ? (result.ledger.witness.independent ? " · separate witness" : " · same-host witness") : ""}`
      : "Not verified",
    result.ledger?.complete ? "good" : "bad",
  );
  text(
    "leaves",
    `${result.batches.length} signed batch · ${result.verification.eventCount} proven events`,
  );
  text("event-count", `${result.timeline.events.length} events`);
  text("action-id", result.timeline.actionId);
  text("export-path", result.exportDirectory ?? "No retained export");
  const events = element("events");
  events.replaceChildren();
  for (const event of result.timeline.events) {
    const row = document.createElement("li");
    const sequence = document.createElement("span");
    sequence.className = "event-sequence";
    sequence.textContent = String(event.sequence).padStart(2, "0");
    const details = document.createElement("div");
    const title = document.createElement("span");
    title.className = "event-title";
    title.textContent = labels[event.type];
    const hash = document.createElement("code");
    hash.className = "event-hash";
    hash.textContent = event.eventHash;
    details.append(title, hash);
    const time = document.createElement("time");
    time.dateTime = event.occurredAt;
    time.textContent = new Date(event.occurredAt).toLocaleTimeString();
    row.append(sequence, details, time);
    events.append(row);
  }
  element("empty").hidden = true;
  element("download").disabled = false;
  traceView.render(result.trace, false);
  text(
    "status",
    release
      ? `Agent run complete in ${(result.durationMs / 1000).toFixed(2)}s. ${outcome}. Evidence verified offline.`
      : `Experiment complete in ${(result.durationMs / 1000).toFixed(1)}s. Evidence verified offline.`,
  );
}

async function request(path, options, binary = false) {
  const response = await fetch(path, options);
  if (binary && response.ok) return response.arrayBuffer();
  const body = await response.json();
  if (!response.ok) throw new Error(body.error?.message ?? `Request failed (${response.status})`);
  return body;
}

function showError(error) {
  element("error").textContent = error instanceof Error ? error.message : String(error);
  element("error").hidden = false;
}

function busy(value) {
  releases.busy(value);
  element("run").disabled = value;
  element("scenario").disabled = value;
  element("compare").disabled = value;
  element("show-agents").disabled = value;
  element("show-demo").disabled = value;
  if (value) element("receipt").hidden = true;
  presentation.busy(value);
  element("events").setAttribute("aria-busy", String(value));
  element("download").disabled = value || latest === null;
}

function scheduleStatus(delay = 400) {
  if (pollScheduled) return;
  pollScheduled = true;
  setTimeout(() => {
    pollScheduled = false;
    void restore();
  }, delay);
}

function walkthroughComplete() {
  text(
    "status",
    "Walkthrough complete. All three experiments verified. Select a result to inspect it.",
  );
}

async function execute(fullDemo, release) {
  element("error").hidden = true;
  element("status").hidden = false;
  if (release) stage.begin();
  pending = true;
  requestFailed = false;
  element("evidence").open = false;
  if (!fullDemo) element("presentation").hidden = true;
  if (fullDemo) presentation.begin();
  busy(true);
  text(
    "status",
    release
      ? "Generating a release note and suggested test locally…"
      : fullDemo
        ? "Starting the three-part walkthrough…"
        : "Starting the quick demo…",
  );
  scheduleStatus();
  try {
    const result = await request(release ? "/api/releases" : fullDemo ? "/api/demo" : "/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(release ?? (fullDemo ? {} : { scenario: element("scenario").value })),
    });
    if (fullDemo) {
      presentation.update(result);
      const last = result.results.at(-1);
      if (last) {
        lastServerAction = last.timeline.actionId;
        render(last);
      }
      walkthroughComplete();
    } else {
      lastServerAction = result.timeline.actionId;
      render(result);
      if (!release && !element("evidence").open) {
        element("receipt").scrollIntoView({ block: "nearest" });
      }
    }
  } catch (error) {
    requestFailed = true;
    if (release) stage.progress({ stage: "failed", entries: [] });
    showError(error);
    if (fullDemo) presentation.fail(error instanceof Error ? error.message : String(error));
    text(
      "status",
      `${release ? "Agent run" : fullDemo ? "Walkthrough" : "Experiment"} failed. No successful outcome is implied; any completed evidence is from an earlier experiment.`,
    );
  } finally {
    pending = false;
    await restore();
  }
}

element("run").addEventListener("click", () => void execute(false));
element("play-demo").addEventListener("click", () => void execute(true));

function downloadReport(report, filename) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

element("download").addEventListener("click", () => {
  if (latest) downloadReport(latest, `cerberus-${latest.timeline.actionId}.json`);
});
element("view-ontology").addEventListener("click", () => showOntology(latest));
element("test-audit").addEventListener("click", async () => {
  const result = latest;
  element("test-audit").disabled = true;
  text(
    "copy-audit-state",
    "Rechecking the original, then changing the result in a disposable copy…",
  );
  try {
    const test = await request(`/api/audits/${result.trace.traceId}/test-copy`, { method: "POST" });
    if (latest === result)
      text("copy-audit-state", `Altered copy rejected: ${test.reason} Saved original unchanged.`);
  } catch (error) {
    if (latest === result) text("copy-audit-state", `Audit test failed: ${error.message}`, "bad");
  } finally {
    if (latest === result) element("test-audit").disabled = false;
  }
});
element("recheck").addEventListener("click", async () => {
  const result = latest;
  element("recheck").disabled = true;
  text("audit-state", "Checking saved files, signatures and chain commitment…");
  try {
    const audit = await request(`/api/audits/${result.trace.traceId}`);
    if (latest !== result) return;
    if (audit.digest !== result.audit?.digest) throw new Error("The audit digest changed.");
    const verified = audit.status === "local_verified";
    text(
      "audit-state",
      verified
        ? "Saved audit verified. Signatures, witness and local chain commitment match."
        : "Signatures and local reference match. Chain commitment not verified.",
    );
    text("integrity", "Verified", "good");
    text("proof", `${result.verification.eventCount} signed events verified`);
    if (verified) text("audit-block", `Block ${audit.receipt.blockNumber}`);
  } catch (error) {
    if (latest !== result) return;
    text("audit-state", `Audit check failed. ${error.message}`);
    text("audit-block", "Check failed", "bad");
    text("integrity", "Recheck failed", "bad");
    text("proof", "Saved audit not verified", "bad");
  } finally {
    if (latest === result) element("recheck").disabled = false;
  }
});
element("download-demo").addEventListener("click", () => {
  const report = presentation.report();
  if (report) downloadReport(report, `cerberus-walkthrough-${report.id}.json`);
});

async function restore() {
  const revision = ++statusRevision;
  try {
    const status = await request("/api/status");
    if (revision !== statusRevision) return;
    if (revision === 1 && status.latest?.mode === "local_release" && !status.running) {
      element("release-target").value =
        status.latest.agent?.destinationSelectedBy === "model"
          ? "agent-choice"
          : status.latest.request.targetId;
    }
    updatePreviews(status.previews);
    element("evidence").hidden = !status.active && !status.latest;
    if (
      status.latest &&
      status.latest.timeline.actionId !== lastServerAction &&
      !status.running &&
      !pending &&
      status.active?.trace.stage !== "failed"
    ) {
      lastServerAction = status.latest.timeline.actionId;
      render(status.latest);
    }
    if (revision === 1) {
      if (status.local?.ready) element("show-demo").textContent = "Simulations";
      if (
        status.active?.scenario === "release" ||
        (!status.running && status.local?.ready && status.active?.trace.stage !== "failed")
      )
        workspace(true);
    }
    presentation.update(status.presentation);
    releases.update(status);
    busy(status.running || pending);
    if (status.active && (status.running || status.active.trace.stage === "failed")) {
      traceView.render(status.active.trace, status.running);
      if (status.active.scenario === "release") stage.progress(status.active.trace);
    } else if (latest?.trace && latest.trace.traceId === status.active?.trace.traceId) {
      traceView.render(latest.trace, false);
    }
    if (status.running) {
      const phase = phases[status.active?.trace.stage] ?? phases.startup;
      text("status", `${phase}… Any earlier evidence below belongs to a previous run.`);
    } else if (status.active?.trace.stage === "failed") {
      element("receipt").hidden = true;
      text(
        "status",
        "Experiment failed. Inspect the retained diagnostics and server error; no successful outcome is implied.",
      );
      if (status.active.scenario !== "release" && status.presentation?.status === "failed")
        showError(status.presentation.error);
    } else if (
      !pending &&
      !requestFailed &&
      status.presentation?.status === "complete" &&
      latest?.timeline.actionId === status.presentation.results.at(-1)?.timeline.actionId
    ) {
      if (!element("presentation").hidden) walkthroughComplete();
    }
    if (status.running || pending) scheduleStatus();
  } catch (error) {
    if (revision !== statusRevision) return;
    busy(true);
    showError(error);
    text(
      "status",
      "Dashboard could not load service status. A started run may still be active. Check the local server and reload to reconnect.",
    );
    if (pending) scheduleStatus(1000);
  }
}

busy(true);
void restore();
