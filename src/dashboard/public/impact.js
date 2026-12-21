const element = (id) => document.getElementById(id);

export function setupPreviews() {
  let previews;
  function update(id, target, policies) {
    const box = element(id);
    const preview = policies?.[target];
    const radius = preview?.blastRadius;
    let message;
    if (target === "agent-choice") {
      message =
        "The model chooses a private preview or shared staging. Cerberus checks its choice before any write. Try asking for distribution to all staging channels.";
    } else if (target === "not-allowlisted") {
      message = "Target not approved. Blast radius unknown. This request will be blocked.";
    } else if (radius?.resources) {
      const count = radius.resources.length;
      message =
        `Next request · Blast radius: ${count} potential resource${count === 1 ? "" : "s"} · limit ${radius.limit}. ` +
        (preview.allowed
          ? "Within the limit."
          : "Over the limit. Run to see the policy block it.") +
        " Based on the demo dependency map.";
    } else {
      message = "Blast radius preview unavailable. Submission still requires a policy decision.";
    }
    box.dataset.blocked = String(preview?.allowed === false || target === "not-allowlisted");
    if (box.textContent !== message) box.textContent = message;
  }
  function refresh() {
    const scenario = element("scenario").value;
    const target =
      scenario === "wide"
        ? "shared-staging"
        : scenario === "rejected"
          ? "not-allowlisted"
          : "example-staging";
    update("demo-scope", target, previews?.simulation);
    update("release-scope", element("release-target").value, previews?.release);
  }
  element("scenario").addEventListener("change", refresh);
  element("release-target").addEventListener("change", refresh);
  return (data) => {
    previews = data;
    refresh();
  };
}

export function showImpact(result) {
  const { policy, execution } = result.verification;
  const radius = policy?.blastRadius;
  const count = radius?.resources?.length;
  const blocked = policy?.decision === "denied";
  element("impact").dataset.blocked = String(blocked);
  element("impact-gate").textContent =
    policy?.code === "blast_radius_exceeded"
      ? "Over limit · blocked"
      : blocked
        ? "Blocked"
        : count
          ? "Within limit"
          : "Not assessed";
  element("impact-count").textContent = count
    ? `${count} potential resource${count === 1 ? "" : "s"} · limit ${radius.limit}. Demo dependency map, not observed damage.`
    : "No verified impact estimate. Unknown reach is not zero.";
  element("impact-resources").replaceChildren(
    ...(radius?.resources ?? []).map((name, index) => {
      const item = document.createElement("li");
      item.textContent = index ? name : `Target: ${name}`;
      return item;
    }),
  );
  const direct =
    execution === "succeeded"
      ? result.mode === "local_release"
        ? "One local file verified."
        : "One simulated rollout confirmed."
      : result.timeline.state === "rejected"
        ? "No dispatch through Cerberus."
        : "The rollout was not confirmed successful. Partial changes are possible.";
  element("impact-observed").textContent =
    `Observed: ${direct} Downstream effects were not measured.`;
}
