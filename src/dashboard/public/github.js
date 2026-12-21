export function setupGitHub(request) {
  const element = (id) => document.getElementById(`pr-${id}`);
  const form = element("form");
  const status = element("status");
  const result = element("result");
  const labels = {
    contradicted: "Claim contradicted",
    consistent: "Matches the current GitHub record",
    pending: "Check runs still pending",
    unmatched: "No matching public evidence",
    inconclusive: "Not enough evidence",
  };
  function describe({ state, head, checks }) {
    return [
      state === "closed" ? "Closed without merge" : state,
      head,
      checks && `Check runs: ${checks}`,
    ]
      .filter(Boolean)
      .join(" · ");
  }
  let revision = 0;
  form.addEventListener("input", () => {
    revision++;
    result.hidden = true;
    status.textContent = "";
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const current = ++revision;
    element("submit").disabled = true;
    result.hidden = true;
    status.textContent = "Reading the public PR from GitHub…";
    try {
      const data = await request("/api/github/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: element("url").value,
          state: element("state").value,
          head: element("head").value || undefined,
          checks: element("checks").value || undefined,
        }),
      });
      if (revision !== current) return;
      status.textContent = [labels[data.verdict], data.mismatches?.join(", "), data.reason]
        .filter(Boolean)
        .join(" · ");
      element("claim").textContent = describe(data.claim);
      element("observed").textContent = data.observed ? describe(data.observed) : "Unavailable";
      element("time").textContent = new Date(data.requestedAt).toLocaleString();
      result.hidden = false;
    } catch (error) {
      if (revision === current) status.textContent = `Unable to check: ${error.message}`;
    } finally {
      element("submit").disabled = false;
    }
  });
}
