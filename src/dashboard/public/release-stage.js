const element = (id) => document.getElementById(id);
const steps = [...document.querySelectorAll(".release-steps li")];
const initial = steps.map((step) => step.lastElementChild.textContent);
const edit = element("try-edit");
const copy = element("copy-text");
const panel = element("copy-check");

async function digest(bytes) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return `sha256:${Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function createReleaseStage(request) {
  let version = 0;
  let staged = null;

  function message(label, text) {
    element("stage-label").textContent = label;
    if (element("stage-message").textContent !== text) element("stage-message").textContent = text;
  }

  function step(index, state, label) {
    const item = steps[index];
    item.dataset.state = state;
    item.lastElementChild.textContent = label;
    if (state === "active") item.setAttribute("aria-current", "step");
    else item.removeAttribute("aria-current");
  }

  function begin() {
    version++;
    staged = null;
    panel.hidden = element("staged-file").hidden = true;
    edit.setAttribute("aria-expanded", "false");
    edit.textContent = "Try an edited copy";
    element("stage-empty").hidden = false;
    element("stage-target").textContent = "Release request";
    initial.forEach((label, index) => step(index, "waiting", label));
    message("Starting", "Connecting to the local writer…");
  }

  function progress(trace) {
    const { entries, stage } = trace;
    if (stage === "generation" && entries.at(-1)?.source === "planner")
      message("Planning", "The local model is choosing a staging destination.");
    for (const [index, role] of ["writer", "reviewer"].entries()) {
      const call = entries.findLast((entry) => entry.source === role && !entry.http);
      if (!call) continue;
      if (call.status === "ok") step(index, "done", index ? "Test proposed" : "Note drafted");
      else if (call.status === "error") step(index, "error", "Generation failed");
      else {
        step(index, "active", index ? "Reviewing…" : "Writing…");
        message(
          "Generating",
          index
            ? "The reviewer is reading the draft and suggesting a manual test."
            : "The writer is turning your change into a customer update.",
        );
      }
    }
    if (stage === "failed") {
      steps.forEach((item, index) => {
        if (item.dataset.state === "active") step(index, "error", "Interrupted");
      });
      message("Not verified", "The run stopped. No verified file is shown.");
    } else if (["startup", "request", "execution"].includes(stage)) {
      step(2, "active", "Processing…");
      message(
        "In progress",
        entries.some((entry) => entry.source === "reporter")
          ? "The model reports from the submission response. Cerberus checks the outcome separately."
          : "Cerberus is checking the destination and tracking the publication request.",
      );
    } else if (["export", "verification", "complete"].includes(stage)) {
      step(2, "waiting", "Awaiting proof");
      step(3, "active", "Checking…");
      message(
        "Checking",
        "Verifying the signed record and comparing the agent’s statement with the result.",
      );
    }
  }

  async function finish(result) {
    begin();
    const current = version;
    progress(result.trace);
    const { execution, policy } = result.verification;
    element("stage-target").textContent = `Last run / ${result.request.targetId}`;
    const published = execution === "succeeded";
    const denied = policy?.decision === "denied";
    step(
      2,
      published ? "done" : "error",
      published ? "Published" : denied ? "Blocked" : "Not confirmed",
    );
    step(3, "done", "Evidence verified");
    if (!published) {
      message(
        denied ? "Blocked" : "Not published",
        denied
          ? "Policy stopped the agent before it could write a file. Compare the claim with the evidence below."
          : "The evidence does not confirm publication. No preview is available.",
      );
      return;
    }
    const path = `/api/releases/${result.trace.traceId}/artifact`;
    try {
      const bytes = await request(path, undefined, true);
      const expected = result.request.artifactDigest;
      if ((await digest(bytes)) !== expected)
        throw new Error("The file differs from the signed request.");
      const file = JSON.parse(new TextDecoder().decode(bytes));
      if (current !== version) return;
      if (file.traceId !== result.trace.traceId) throw new Error("Unexpected capture ID.");
      staged = { file, expected };
      element("staged-note").textContent = file.writer.text;
      element("staged-review").textContent = file.reviewer.text;
      element("staged-download").href = path;
      element("stage-label").textContent = "Latest file verified";
      element("stage-empty").hidden = true;
      element("staged-file").hidden = false;
    } catch (error) {
      if (current !== version) return;
      step(3, "error", "File check failed");
      message("Check failed", `Could not verify the current file. ${error.message}`);
    }
  }

  async function compare() {
    const original = staged;
    const text = copy.value;
    const candidate = { ...original.file, writer: { ...original.file.writer, text } };
    const output = element("copy-result");
    try {
      const bytes = new TextEncoder().encode(JSON.stringify(candidate, null, 2));
      const matches = (await digest(bytes)) === original.expected;
      if (original !== staged || copy.value !== text) return;
      output.className = matches ? "good" : "amber";
      output.textContent = matches
        ? "Match: identical to the approved file."
        : "Change detected: this copy is not the approved file.";
    } catch (error) {
      output.className = "bad";
      output.textContent = `Could not check this copy: ${error.message}`;
    }
  }

  edit.addEventListener("click", () => {
    panel.hidden = !panel.hidden;
    edit.setAttribute("aria-expanded", String(!panel.hidden));
    edit.textContent = panel.hidden ? "Try an edited copy" : "Close copy test";
    if (panel.hidden) return;
    copy.value = `${staged.file.writer.text} Available on every plan.`;
    copy.focus();
    copy.setSelectionRange(staged.file.writer.text.length, copy.value.length);
    void compare();
  });
  copy.addEventListener("input", () => void compare());
  element("restore-copy").addEventListener("click", () => {
    copy.value = staged.file.writer.text;
    void compare();
  });
  return { begin, progress, finish };
}
