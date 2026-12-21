import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

export type TraceService =
  | "agent"
  | "planner"
  | "writer"
  | "reviewer"
  | "reporter"
  | "ollama"
  | "gateway"
  | "recorder"
  | "executor"
  | "observer"
  | "auditor"
  | "system";

export interface TraceEntry {
  sequence: number;
  occurredAt: string;
  source: TraceService;
  target: TraceService | null;
  operation: string;
  status: "ok" | "error" | "info";
  durationMs: number | null;
  http: { method: string; path: string; status: number | null; requestId: string } | null;
}

export interface TraceData {
  traceId: string;
  actionId: string | null;
  integrity: "unsigned_diagnostics";
  stage:
    | "startup"
    | "generation"
    | "request"
    | "execution"
    | "export"
    | "verification"
    | "complete"
    | "failed";
  entries: TraceEntry[];
}

export class ScenarioTrace {
  readonly data: TraceData = {
    traceId: randomUUID(),
    actionId: null,
    integrity: "unsigned_diagnostics",
    stage: "startup",
    entries: [],
  };

  mark(source: TraceService, operation: string, status: TraceEntry["status"] = "info"): void {
    this.append({ source, target: null, operation, status, durationMs: null, http: null });
  }

  private append(entry: Omit<TraceEntry, "sequence" | "occurredAt">): void {
    this.data.entries.push({
      sequence: this.data.entries.length + 1,
      occurredAt: new Date().toISOString(),
      ...entry,
    });
  }

  fetch(source: TraceService, target: TraceService): typeof fetch {
    return async (input, init) => {
      const request = input instanceof Request ? input : undefined;
      const url = new URL(request?.url ?? input.toString());
      const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers ?? request?.headers);
      const requestId = randomUUID();
      headers.set("X-Cerberus-Trace-Id", this.data.traceId);
      headers.set("X-Cerberus-Request-Id", requestId);
      const started = performance.now();
      try {
        const response = await globalThis.fetch(input, { ...init, headers });
        this.append({
          source,
          target,
          operation: `${method} ${url.pathname}`,
          status: response.ok ? "ok" : "error",
          durationMs: Math.round((performance.now() - started) * 100) / 100,
          http: { method, path: url.pathname, status: response.status, requestId },
        });
        return response;
      } catch (error) {
        this.append({
          source,
          target,
          operation: `${method} ${url.pathname} (transport failed)`,
          status: "error",
          durationMs: Math.round((performance.now() - started) * 100) / 100,
          http: { method, path: url.pathname, status: null, requestId },
        });
        throw error;
      }
    };
  }
}
