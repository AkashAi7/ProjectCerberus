import { showOntology } from "./ontology.js";

const element = (id) => document.getElementById(id);
const history = element("history");
const preview = element("release-preview");
const report = element("saved-report");
const ontology = element("saved-ontology");
const info = element("history-info");
const error = element("history-error");
const example = "Users can download a CSV file of their orders from the Orders page.";
const states = {
  rollout_succeeded: "Published",
  rollout_failed: "Publication failed",
  rejected: "Blocked by policy",
  failed: "Run failed",
  unverified: "Audit not verified",
  outcome_unknown: "Outcome unknown",
};

export function createReleases(request, publish) {
  let ready = false;
  let runs = [];
  let lastTrace;
  let revision = 0;

  function busy(locked) {
    element("publish").disabled = locked || !ready;
    element("brief").disabled = locked || !ready;
    element("release-target").disabled = locked || !ready;
    element("example").disabled = locked || !ready;
  }

  function update(status) {
    if (status.local?.ready && !ready && !element("brief").value && !status.running)
      element("brief").value = example;
    ready = Boolean(status.local?.ready);
    element("model-state").textContent = ready ? `Ollama / ${status.local.model}` : "Model offline";
    element("model-help").hidden = ready;
    element("model-help").textContent = status.local
      ? "The local model stopped. Run npm run shutdown, then npm start. The Demo works without a model."
      : "This is the model-free demo. To publish a real file, stop the demo with Ctrl+C and run npm start with Ollama installed.";
    const trace = status.active?.trace.traceId ?? null;
    if (!status.running && trace !== lastTrace) {
      lastTrace = trace;
      void load(true);
    }
  }

  async function load(refresh) {
    const current = ++revision;
    preview.hidden = report.hidden = ontology.hidden = error.hidden = true;
    info.textContent = "Loading retained run…";
    try {
      if (refresh) {
        history.disabled = true;
        const records = await request("/api/releases");
        if (revision !== current) return;
        runs = records;
        history.replaceChildren(
          ...runs.map((run) => {
            const option = document.createElement("option");
            option.value = run.id;
            option.textContent = `${new Date(run.startedAt).toLocaleString()} · ${states[run.state] ?? run.state}`;
            return option;
          }),
        );
        history.disabled = runs.length === 0;
      }
      const run = runs.find((item) => item.id === history.value);
      if (!run) {
        info.textContent = "No agent runs yet. Your reports will remain here after a restart.";
        return;
      }
      if (run.state === "unverified") throw new Error(run.reason);
      const integrity =
        run.integrity === "local_verified"
          ? "Signed evidence and local chain rechecked"
          : run.integrity === "local_pin"
            ? "Signed evidence and local reference rechecked; chain not verified"
            : "Unsigned diagnostics only";
      info.textContent = `${run.model} · ${integrity}.`;
      info.title = run.actionId ?? run.id;
      const path = `/api/releases/${run.id}`;
      report.href = `${path}/report`;
      report.hidden = false;
      ontology.hidden = false;
      ontology.disabled = false;
      if (run.state !== "rollout_succeeded") return;
      const artifact = await request(`${path}/artifact`);
      if (revision !== current) return;
      element("note").textContent = artifact.writer.text;
      element("review").textContent = artifact.reviewer.text;
      preview.hidden = false;
    } catch (failure) {
      if (revision !== current) return;
      info.textContent = "";
      error.textContent = `Could not load this archive entry: ${failure.message}`;
      error.hidden = false;
    }
  }

  ontology.addEventListener("click", async () => {
    const current = revision;
    ontology.disabled = true;
    try {
      const saved = await request(report.href);
      if (current !== revision) return;
      if (saved.trace.traceId !== history.value) throw new Error("Unexpected capture ID.");
      ontology.disabled = false;
      ontology.focus();
      showOntology(saved, true);
    } catch (failure) {
      if (current !== revision) return;
      error.textContent = `Could not load this ontology: ${failure.message}`;
      error.hidden = false;
    } finally {
      if (current === revision) ontology.disabled = false;
    }
  });

  element("example").addEventListener("click", () => {
    const brief = element("brief");
    brief.value = example;
    brief.setCustomValidity("");
    brief.focus();
  });
  history.addEventListener("change", () => void load(false));
  element("brief").addEventListener("input", () => element("brief").setCustomValidity(""));
  element("release-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const brief = element("brief").value.trim();
    if (brief && ready) publish({ brief, targetId: element("release-target").value });
    else if (!brief) {
      element("brief").setCustomValidity("Describe a change before publishing.");
      element("brief").reportValidity();
    }
  });
  return { busy, update };
}
