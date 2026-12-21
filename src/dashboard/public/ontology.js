const element = (id) => document.getElementById(id);
const dialog = element("ontology");
const diagnostic = "Unsigned diagnostics";

function entity(type, name, facts, source = "Signed evidence") {
  return { type, name, facts, source, relations: [] };
}

function link(subject, predicate, object, inverse) {
  subject.relations.push({ predicate, object });
  object.relations.push({ predicate: inverse, object: subject });
}

function diagnostics({ trace, agent }) {
  const calls = trace.entries.filter((entry) => entry.http);
  const capture = entity(
    "Trace",
    `${calls.length} HTTP calls`,
    {
      "Trace ID": trace.traceId,
      Stage: trace.stage,
      "First entry": trace.entries[0].occurredAt,
      "Last entry": trace.entries.at(-1).operation,
    },
    diagnostic,
  );
  const model = agent && entity("Model", agent.model, { Digest: agent.modelDigest }, diagnostic);
  if (model) link(capture, "lists model", model, "listed in");

  const services = new Map();
  function participant(name) {
    if (!services.has(name)) {
      const role = ["planner", "writer", "reviewer", "reporter"].includes(name);
      const service = entity(
        role ? "Agent role" : "Service",
        name,
        {
          Sent: calls.filter((entry) => entry.source === name).length,
          Received: calls.filter((entry) => entry.target === name).length,
        },
        diagnostic,
      );
      services.set(name, service);
      link(capture, "includes", service, "appears in");
    }
    return services.get(name);
  }
  const routes = Map.groupBy(
    calls,
    (entry) => `${entry.source}:${entry.target}:${entry.operation}`,
  );
  for (const group of routes.values()) {
    const { source, target, http, operation } = group[0];
    const caller = participant(source);
    const endpoint = entity(
      "HTTP operation",
      operation,
      {
        Calls: group.length,
        Responses: group.map((entry) => entry.http.status ?? "Transport failed").join(", "),
        "Request IDs": group.map((entry) => entry.http.requestId).join(", "),
      },
      diagnostic,
    );
    link(caller, "requested", endpoint, "requested by");
    link(endpoint, "sent to", participant(target), "received");
    if (model && target === "ollama" && http.path === "/api/chat") {
      link(caller, "requested model", model, "requested by");
    }
  }
  return { capture, model };
}

function ontology(report) {
  const { capture: trace, model } = diagnostics(report);
  if (report.trace.stage === "failed") return trace;
  const { request, timeline, verification, ledger } = report;
  const { policy, principal, signers } = verification;
  if (
    report.trace.actionId !== timeline.actionId ||
    verification.actionId !== timeline.actionId ||
    verification.state !== timeline.state ||
    verification.eventCount !== timeline.events.length ||
    verification.evidenceIntegrity !== "verified"
  )
    throw new Error("The report does not match the captured action.");

  const action = entity(
    "Action",
    report.mode === "local_release" ? "Publish local file" : "Simulated deployment",
    {
      "Action ID": timeline.actionId,
      "Action hash": timeline.actionHash,
      Requested: timeline.events[0].occurredAt,
    },
  );
  link(
    action,
    "requested by",
    entity("Agent", principal.subject, { Tenant: principal.tenantId }),
    "requested",
  );
  const destination = entity("Destination", request.targetId, { Environment: request.environment });
  link(action, "targets", destination, "targeted by");
  if (policy) {
    const decision = entity("Policy", policy.decision === "allowed" ? "Allowed" : "Denied", {
      Rule: policy.version,
      Reason: policy.code,
      "Policy hash": policy.hash,
    });
    link(action, "evaluated by", decision, "evaluates");
    const radius = policy.blastRadius;
    if (radius) {
      const scope = entity(
        "Blast radius",
        radius.resources ? `${radius.resources.length} potential resources` : "Unknown reach",
        {
          Limit: radius.limit,
          Basis: "Configured consumer links. This is potential reach, not observed damage.",
        },
        "Recomputed from the signed policy",
      );
      link(action, "could affect", scope, "estimated for");
      link(scope, "constrained by", decision, "limits");
      const resources = new Map([[request.targetId, destination]]);
      for (const id of radius.resources ?? []) {
        if (id !== request.targetId)
          resources.set(
            id,
            entity("Consumer", id, { Impact: "Not measured" }, "Configured dependency"),
          );
        link(scope, "includes", resources.get(id), "within");
      }
      for (const [from, to] of radius.links)
        link(resources.get(from), "feeds", resources.get(to), "receives from");
    }
  }
  const outcome = entity("Outcome", verification.execution.replaceAll("_", " "), {
    State: verification.state,
    Observation: verification.observerIndependence.replaceAll("_", " "),
  });
  link(action, "resulted in", outcome, "outcome of");
  const evidence = entity("Evidence", `${verification.eventCount} signed events`, {
    "Ledger entry": verification.ledger.index,
    "Entry hash": verification.ledger.entryHash,
  });
  link(action, "recorded in", evidence, "records");
  const evaluation = verification.evaluation;
  if (evaluation) {
    const comparison = entity(
      "Evaluation",
      evaluation.verdict.replaceAll("_", " "),
      {
        Differences: evaluation.mismatches.join(", ") || "None established",
      },
      "Derived from verified evidence",
    );
    link(action, "assessed by", comparison, "assesses");
    link(comparison, "checked against", outcome, "used in");
    const claim = evaluation.claim;
    if (claim) {
      const statement = entity(
        "Claim",
        claim.outcome.replaceAll("_", " "),
        {
          Agent: principal.subject,
          "State when reported": evaluation.reportedAt,
          Statement: claim.summary ?? "Structured fields only",
          Target: claim.targetId ?? "Not stated",
          Digest: claim.artifactDigest ?? "Not stated",
        },
        "Agent statement · recording signed, assertion untrusted",
      );
      link(comparison, "compares", statement, "assessed in");
    }
  }
  if (report.audit) {
    const { digest, key, receipt, status } = report.audit;
    const commitment = entity(
      "Audit digest",
      status.replaceAll("_", " "),
      {
        Digest: digest,
        "Capture key": key,
      },
      "Saved report and evidence files",
    );
    link(evidence, "bound to", commitment, "covers");
    if (receipt)
      link(
        commitment,
        "submitted in",
        entity(
          "Transaction",
          `Block ${receipt.blockNumber}`,
          {
            Hash: receipt.transactionHash,
            Contract: receipt.contractAddress,
            Network: "Hardhat 31337",
          },
          "Local simulation · no public finality",
        ),
        "commits",
      );
  }
  link(
    action,
    "references",
    entity("Artifact", request.artifactDigest.slice(0, 19) + "…", {
      Digest: request.artifactDigest,
    }),
    "referenced by",
  );
  link(action, "correlated with", trace, "correlated with");
  if (model) link(action, "model in trace", model, "listed for");
  for (const event of timeline.events) {
    const record = entity("Event", `${event.sequence}. ${event.type.replaceAll("_", " ")}`, {
      Time: event.occurredAt,
      "Event hash": event.eventHash,
    });
    link(evidence, "contains", record, "part of");
  }
  function signer(role, identity) {
    return entity(
      role,
      identity.identity,
      {
        "Key ID": identity.keyId,
        Operator: identity.operator ?? "Not declared",
      },
      "Signer · trust registry",
    );
  }
  link(evidence, "signed by", signer("Recorder", signers.recorder), "signed");
  if (ledger?.witness)
    link(
      evidence,
      "ledger witnessed by",
      signer("Witness", ledger.witness),
      "witnessed ledger for",
    );
  for (const executor of signers.executor)
    link(outcome, "receipt from", signer("Executor", executor), "issued receipt for");
  for (const observer of signers.observer)
    link(outcome, "observed by", signer("Observer", observer), "observed");
  return action;
}

function textNode(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

export function showOntology(report, saved = false) {
  const root = ontology(report);
  const home = element("ontology-root");
  element("ontology-caption").textContent = [
    saved
      ? report.audit
        ? "Saved report · evidence rechecked."
        : "Saved report · not reverified."
      : "Current report.",
    report.trace.stage === "failed"
      ? "Run failed. Diagnostics only."
      : "Follow a connection to inspect its details.",
  ].join(" ");

  function select(node) {
    home.hidden = node === root;
    element("entity-type").textContent = node.type;
    element("entity-name").textContent = node.name;
    element("entity-source").textContent = node.source;
    element("entity-facts").replaceChildren(
      ...Object.entries(node.facts).flatMap(([key, value]) => [
        textNode("dt", key),
        textNode("dd", value),
      ]),
    );
    element("relations").replaceChildren(
      ...node.relations.map(({ predicate, object }) => {
        const row = document.createElement("li");
        const button = document.createElement("button");
        const label = object.source === diagnostic ? `${object.type} · unsigned` : object.type;
        button.append(textNode("small", label), textNode("strong", object.name));
        button.setAttribute("aria-label", `${node.name} ${predicate} ${label}: ${object.name}`);
        button.addEventListener("click", () => select(object));
        row.append(textNode("span", predicate), button);
        return row;
      }),
    );
    if (dialog.open) {
      element("entity-name").focus();
      dialog.scrollTop = 0;
    }
  }
  home.onclick = () => select(root);
  select(root);
  dialog.showModal();
  dialog.scrollTop = 0;
}
