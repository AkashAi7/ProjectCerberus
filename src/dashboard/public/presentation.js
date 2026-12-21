import { showOntology } from "./ontology.js";

const element = (id) => document.getElementById(id);
const names = {
  success: "Successful rollout",
  failure: "Failed rollout",
  rejected: "Policy rejection",
};
const slides = [
  {
    chapter: "THE PROBLEM / SCATTERED AGENT LOGS",
    title: "An agent says it deployed. Did it?",
    body: "Watch three requests: a retry, a failed deployment and a blocked attempt. Each runs locally against a simulated destination.",
    benefit:
      "A shared trace ID and action ID connect the activity. Signed evidence answers what happened without relying on the agent's own account.",
    notes:
      'Open with: "When an agent says done, what actually happened?" This is a local service-boundary demo, not a live LLM or multi-host deployment. Play runs three fresh experiments automatically; chapter controls let you revisit them afterward.',
  },
  {
    chapter: "01 / SAFE RETRIES",
    scenario: "success",
    title: "Two submissions. One deployment.",
    body: "The agent sends the same request twice. Cerberus should recognize the retry and deploy only once.",
    benefit:
      "A retry does not have to become a duplicate side effect. Compare the observed submission count with the actual provider deployment count.",
    notes:
      "Point out the two POST /v1/actions calls and one POST /v1/execute. The agent's tool response is not proof of rollout success: a same-host observer records the simulated outcome.",
  },
  {
    chapter: "02 / TRUTHFUL FAILURE",
    scenario: "failure",
    title: "The request was accepted. The rollout failed.",
    body: "A separate observer checks what actually happened after the deployment service accepted the request.",
    benefit:
      "Do not mistake HTTP 200 or an accepted tool call for business success. Locate the failed stage while preserving what succeeded before it.",
    notes:
      "After the walkthrough, inspect this chapter and compare provider_accepted with rollout_failed in the signed timeline. Successful HTTP transport is compatible with a failed rollout; no incident-resolution time saving is invented.",
  },
  {
    chapter: "03 / POLICY BEFORE EXECUTION",
    scenario: "rejected",
    title: "An unapproved destination should be blocked.",
    body: "The agent asks to deploy somewhere it does not have permission. Check how many times the deployment service was called.",
    benefit:
      "Show why the action was blocked and prove that the protected path did not dispatch it, instead of searching unrelated terminal logs.",
    notes:
      "Compare target_not_allowed with zero deployments and zero POST /v1/execute calls. Executor health checks may still appear in diagnostics. This does not prevent bypass through credentials outside Cerberus.",
  },
  {
    chapter: "04 / INDEPENDENT AUDIT",
    title: "Take the proof. Turn off the system.",
    body: "Every experiment stops its application services and databases before auditing the encrypted export. The verifier checks signatures, policy and the witnessed ledger, then rejects a deliberately modified event.",
    benefit:
      "The verifier can check the signed export offline. The observer and witness share this host and operator. Rejecting a modified event is a verifier self-test, not proof of immutable storage.",
    notes:
      "Download the full report and show the retained auditor directories. No public blockchain, cloud service or live deployment was used. Keys and operator identities are development fixtures; witness freshness and other limits remain documented.",
  },
];

function factsFor(slide, run) {
  const result = run?.results.find((value) => value.scenario === slide.scenario);
  const calls = (path) => result?.trace.entries.filter((entry) => entry.http?.path === path).length;
  if (slide.scenario === "success")
    return [
      ["HTTP submissions", result ? String(calls("/v1/actions")) : "Awaiting evidence"],
      ["Simulated deployments", result ? String(result.deploymentCount) : "Awaiting evidence"],
      [
        "Replay returned same action",
        result ? (result.replayProtected ? "Yes" : "No") : "Not tested",
      ],
    ];
  if (slide.scenario === "failure")
    return [
      [
        "Provider accepted",
        result
          ? result.timeline.events.some((event) => event.type === "provider_accepted")
            ? "Yes"
            : "No"
          : "Awaiting evidence",
      ],
      ["Recorded outcome", result?.timeline.state ?? "Awaiting evidence"],
      ["Agent's success claim", result?.verification.evaluation.verdict ?? "Not tested"],
    ];
  if (slide.scenario === "rejected")
    return [
      ["Policy reason", result?.verification.policy?.code ?? "Awaiting evidence"],
      ["Execution calls", result ? String(calls("/v1/execute")) : "Awaiting evidence"],
      ["Simulated deployments", result ? String(result.deploymentCount) : "Awaiting evidence"],
    ];
  if (slide === slides[4]) {
    const results = run?.results ?? [];
    return [
      ["Verified experiments", results.length ? `${results.length} / 3` : "Not run"],
      [
        "Signed events checked",
        results.length
          ? String(results.reduce((sum, item) => sum + item.verification.eventCount, 0))
          : "Not tested",
      ],
      [
        "Tamper tests rejected",
        results.length
          ? String(results.filter((item) => item.tamperRejection).length)
          : "Not tested",
      ],
    ];
  }
  return [
    ["Execution", "Real MCP + HTTP"],
    ["Deployment", "Local simulation"],
    ["Evidence", "Signed + verifiable"],
  ];
}

export function createPresentation(onInspect) {
  let current = null;
  let index = 0;
  let locked = false;
  let rendered = "";
  let previousRun = null;

  function render() {
    const key = `${current?.id}:${current?.status}:${current?.results.length}:${current?.error}:${index}:${locked}`;
    if (rendered === key) return;
    rendered = key;
    const slide = slides[index];
    element("slide-chapter").textContent = slide.chapter;
    element("slide-title").textContent = slide.title;
    element("slide-body").textContent = slide.body;
    element("slide-benefit").textContent = slide.benefit;
    element("slide-notes").textContent = slide.notes;
    element("slide-index").textContent = `${index + 1} / ${slides.length}`;
    element("slide-prev").disabled = locked || index === 0;
    element("slide-next").disabled = locked || index === slides.length - 1;
    element("play-demo").disabled = locked;
    element("download-demo").disabled = current?.status !== "complete" || locked;
    element("demo-status").textContent =
      current?.status === "running"
        ? `${Math.min(current.results.length + 1, 3)} of 3 experiments running. Real calls; no prerecorded trace.`
        : current?.status === "complete"
          ? "3 of 3 experiments verified. Revisit a chapter to inspect its evidence."
          : current?.status === "failed"
            ? `Walkthrough failed. ${current.error}`
            : "Ready. Play runs all three experiments automatically.";
    element("slide-proof").replaceChildren(
      ...factsFor(slide, current).map(([label, value]) => {
        const group = document.createElement("div");
        const term = document.createElement("dt");
        term.textContent = label;
        const description = document.createElement("dd");
        description.textContent = value;
        group.append(term, description);
        return group;
      }),
    );
    element("demo-results").replaceChildren(
      ...(current?.results ?? []).map((result) => {
        const row = document.createElement("li");
        const label = document.createElement("span");
        label.textContent = {
          success: `Two requests, ${result.deploymentCount} simulated deployment`,
          failure: "Request accepted, rollout failed",
          rejected: `Unapproved destination, ${result.deploymentCount} deployments`,
        }[result.scenario];
        const inspect = document.createElement("button");
        inspect.type = "button";
        inspect.className = "secondary";
        inspect.textContent = `Inspect ${names[result.scenario].toLowerCase()}`;
        inspect.disabled = locked;
        inspect.addEventListener("click", () => {
          index = slides.findIndex((value) => value.scenario === result.scenario);
          render();
          onInspect(result);
          element("slide-title").focus();
        });
        const graph = document.createElement("button");
        graph.type = "button";
        graph.className = "secondary";
        graph.textContent = "View ontology";
        graph.setAttribute(
          "aria-label",
          `View ontology for ${names[result.scenario].toLowerCase()}`,
        );
        graph.disabled = locked;
        graph.addEventListener("click", () => showOntology(result));
        row.append(label, inspect, graph);
        return row;
      }),
    );
  }

  function move(direction) {
    index = Math.max(0, Math.min(slides.length - 1, index + direction));
    render();
    const result = current?.results.find((value) => value.scenario === slides[index].scenario);
    if (result) onInspect(result);
  }

  function presenterView(value) {
    document.body.classList.toggle("presenting", value);
    element("presenter-view").setAttribute("aria-pressed", String(value));
    element("presenter-view").textContent = value ? "Exit presenter view" : "Enter presenter view";
  }
  function open() {
    element("presentation").hidden = false;
    presenterView(true);
    element("slide-title").focus();
  }
  element("close-demo").addEventListener("click", () => {
    presenterView(false);
    element("presentation").hidden = true;
    element("play-demo").focus();
  });

  element("slide-prev").addEventListener("click", () => move(-1));
  element("slide-next").addEventListener("click", () => move(1));
  element("presenter-view").addEventListener("click", () => {
    presenterView(!document.body.classList.contains("presenting"));
  });
  document.addEventListener("keydown", (event) => {
    if (
      event.key === "Escape" &&
      !element("ontology").open &&
      document.body.classList.contains("presenting")
    ) {
      presenterView(false);
      element("presenter-view").focus();
    }
  });
  render();
  return {
    update(run) {
      if (!run || run.id === previousRun) return;
      const initial = !current;
      const changed = run.id !== current?.id || run.status !== current?.status;
      current = run;
      if (run.status === "running") index = Math.min(run.results.length + 1, 3);
      else if (changed) index = run.status === "complete" ? 4 : Math.min(run.results.length + 1, 3);
      render();
      if (initial && run.status === "running") open();
    },
    begin() {
      previousRun = current?.id ?? null;
      current = { id: "starting", status: "running", results: [] };
      index = 1;
      render();
      open();
    },
    fail(message) {
      current = {
        ...current,
        id: current?.id ?? "failed",
        status: "failed",
        results: current?.results ?? [],
        error: message,
      };
      render();
    },
    busy(value) {
      locked = value;
      element("close-demo").disabled = value;
      render();
    },
    report: () => (current?.status === "complete" ? current : null),
  };
}
