const element = (id) => document.getElementById(id);

export function createTraceView() {
  let current = null;
  let live = false;
  let rendered = "";
  const filter = element("trace-service");
  const viewport = element("trace-log");

  function render(trace, running = false) {
    current = trace;
    live = running;
    const key = `${trace?.traceId}:${trace?.actionId}:${trace?.entries.length}:${filter.value}:${live}`;
    if (rendered === key) return;
    rendered = key;
    element("trace-id").textContent = trace?.traceId ?? "Assigned when an experiment starts";
    element("trace-action").textContent = trace?.actionId ?? "Awaiting a recorded action";
    element("trace-state").textContent = live
      ? "Live diagnostics"
      : trace
        ? "Retained diagnostics"
        : "Awaiting a run";
    const entries = (trace?.entries ?? []).filter(
      (entry) =>
        filter.value === "all" || entry.source === filter.value || entry.target === filter.value,
    );
    element("trace-count").textContent =
      `${entries.length} of ${trace?.entries.length ?? 0} entries`;
    const follow = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 48;
    const rows = entries.map((entry) => {
      const row = document.createElement("li");
      row.className = `trace-entry trace-${entry.status}`;
      row.dataset.source = entry.source;
      row.dataset.target = entry.target ?? "";
      row.dataset.path = entry.http?.path ?? "";
      const time = document.createElement("time");
      time.dateTime = entry.occurredAt;
      time.textContent = new Date(entry.occurredAt).toLocaleTimeString();
      const service = document.createElement("span");
      service.className = "trace-service";
      service.textContent = entry.target ? `${entry.source} > ${entry.target}` : entry.source;
      const operation = document.createElement("code");
      operation.textContent = entry.operation;
      const status = document.createElement("span");
      status.className = "trace-result";
      status.textContent = entry.http
        ? entry.http.status === null
          ? "NETWORK ERROR"
          : `HTTP ${entry.http.status}`
        : { ok: "PASS", error: "FAILED", info: "NOTE" }[entry.status];
      const duration = document.createElement("span");
      duration.className = "trace-duration";
      duration.textContent = entry.durationMs === null ? "-" : `${entry.durationMs} ms`;
      if (entry.http) row.title = `Request ID: ${entry.http.requestId}`;
      row.append(time, service, operation, status, duration);
      return row;
    });
    element("trace-entries").replaceChildren(...rows);
    element("trace-empty").hidden = entries.length > 0;
    element("trace-empty").textContent = trace
      ? "No entries match this service in the selected experiment."
      : "Play the walkthrough or run an experiment to see actual correlated service activity.";
    if (live && follow) viewport.scrollTop = viewport.scrollHeight;
  }

  filter.addEventListener("change", () => render(current, live));
  render(null);
  return { render };
}
