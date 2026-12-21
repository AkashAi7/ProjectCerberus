import { describe, expect, it } from "vitest";
import { jsonApp, listen, ProtectedHttpClient } from "../src/http/common.js";
import { ScenarioTrace } from "../src/development/trace.js";

describe("local service diagnostics", () => {
  it("propagates correlation without retaining credentials, bodies or query strings", async () => {
    const app = jsonApp();
    const trace = new ScenarioTrace();
    let receivedTrace: string | undefined;
    let receivedRequest: string | undefined;
    app.post("/operation", (request, response) => {
      receivedTrace = request.header("X-Cerberus-Trace-Id");
      receivedRequest = request.header("X-Cerberus-Request-Id");
      response.status(403).json({ error: { code: "denied", message: "Operation denied" } });
    });
    const server = await listen(app);
    try {
      const client = new ProtectedHttpClient(
        server.url,
        "secret-token-not-for-the-log",
        true,
        trace.fetch("gateway", "recorder"),
      );
      await expect(
        client.post("/operation?secret=private-query", { secret: "private-body" }),
      ).rejects.toMatchObject({ code: "denied" });
      expect(receivedTrace).toBe(trace.data.traceId);
      expect(trace.data.entries).toEqual([
        expect.objectContaining({
          source: "gateway",
          target: "recorder",
          status: "error",
          durationMs: expect.any(Number),
          http: {
            method: "POST",
            path: "/operation",
            status: 403,
            requestId: receivedRequest,
          },
        }),
      ]);
      expect(JSON.stringify(trace.data)).not.toMatch(/secret-token|private-query|private-body/);
    } finally {
      await server.close();
    }
  });

  it("records transport failure and still rejects the operation", async () => {
    const trace = new ScenarioTrace();
    const abort = new AbortController();
    abort.abort();
    await expect(
      trace.fetch("recorder", "executor")("http://127.0.0.1:1/v1/execute", {
        method: "POST",
        signal: abort.signal,
      }),
    ).rejects.toBeInstanceOf(Error);
    expect(trace.data.entries).toEqual([
      expect.objectContaining({
        status: "error",
        http: expect.objectContaining({ path: "/v1/execute", status: null }),
      }),
    ]);
  });
});
