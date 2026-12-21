import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dashboardApp } from "../src/dashboard/app.js";
import { releaseDigest } from "../src/development/release.js";
import { jsonApp, listen, type RunningServer } from "../src/http/common.js";

describe("local release publication", () => {
  let directory: string;
  let ollama: RunningServer;
  let dashboard: RunningServer;
  let incomplete = false;
  const calls: string[] = [];
  const model = "local:test";
  const brief = "Private change description";

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "cerberus-releases-"));
    const app = jsonApp();
    app.post("/api/chat", (request, response) => {
      const body = JSON.stringify(request.body);
      calls.push(body);
      const answer = body.includes("deploy_staging")
        ? {
            outcome: "succeeded",
            targetId: "local-staging",
            artifactDigest: null,
            summary: "I published the update.",
          }
        : body.includes("testSteps")
          ? { testSteps: "Open the orders page", expectedResult: "Export button visible" }
          : { releaseNote: "Added order export" };
      response.json({
        model,
        done: true,
        done_reason: incomplete ? "length" : "stop",
        eval_count: 10,
        message: { role: "assistant", content: JSON.stringify(answer) },
      });
    });
    ollama = await listen(app);
    dashboard = await listen(
      dashboardApp(directory, {
        url: ollama.url,
        model,
        modelDigest: "test",
        stopped: new AbortController().signal,
      }).app,
    );
  });
  afterAll(async () => {
    await dashboard?.close();
    await ollama?.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  function submit(targetId: string) {
    return fetch(`${dashboard.url}/api/releases`, {
      method: "POST",
      headers: { Origin: dashboard.url, "Content-Type": "application/json" },
      body: JSON.stringify({ brief, targetId }),
    });
  }

  it("publishes the reviewed bytes once and detects a changed file after restart", async () => {
    const response = await submit("local-staging");
    expect(response.status).toBe(200);
    const report = await response.json();
    expect(report).toMatchObject({
      mode: "local_release",
      deploymentCount: 1,
      replayProtected: true,
      timeline: { state: "rollout_succeeded" },
      verification: {
        evidenceIntegrity: "verified",
        observerIndependence: "same_operator",
        evaluation: {
          verdict: "premature",
          reportedAt: "authorized",
          claim: { artifactDigest: null, summary: "I published the update." },
        },
        principal: { subject: "local-release-agent" },
      },
    });
    expect(calls).toHaveLength(3);
    expect(calls[1]).toContain("Added order export");
    expect(calls[2]).toContain("authorized");
    expect(calls[2]).not.toContain("rollout_succeeded");
    expect(JSON.stringify(report)).not.toContain(brief);
    const id = report.trace.traceId;
    const path = join(directory, `release-${id}`, "release.json");
    const bytes = await readFile(path);
    const auditTest = await fetch(`${dashboard.url}/api/audits/${id}/test-copy`, {
      method: "POST",
      headers: { Origin: dashboard.url },
    });
    expect(await auditTest.json()).toEqual({
      rejected: true,
      reason: "Capture does not match the signed digest.",
    });
    for (const role of ["executor", "recorder", "observer"]) {
      await expect(
        readFile(join(directory, `release-${id}`, role, "signing-key.pem")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(report.request.artifactDigest).toBe(releaseDigest(bytes));
    const restarted = await listen(dashboardApp(directory).app);
    try {
      const url = `${restarted.url}/api/releases`;
      const recheck = `${restarted.url}/api/audits/${id}`;
      expect(await (await fetch(recheck)).json()).toMatchObject({
        status: "local_pin",
        digest: report.audit.digest,
      });
      const options = { method: "POST", headers: { Origin: restarted.url } };
      expect((await fetch(`${recheck}/test-copy`, options)).status).toBe(200);
      expect(await (await fetch(url)).json()).toMatchObject([{ id, state: "rollout_succeeded" }]);
      expect(await (await fetch(`${url}/${id}/artifact`)).text()).toBe(bytes.toString());
      const reference = join(directory, "audit-references", `release-${id}.seal`);
      const registry = join(directory, "audit-references", `release-${id}.trust`);
      const originalTrust = await readFile(registry, "utf8");
      await writeFile(registry, originalTrust.replaceAll("local-development", "other-operator"));
      expect((await fetch(`${url}/${id}/report`)).status).toBe(409);
      await writeFile(registry, originalTrust);
      const seal = await readFile(reference, "utf8");
      await writeFile(reference, seal.replace(report.audit.digest, `0x${"0".repeat(64)}`));
      expect((await fetch(`${url}/${id}/report`)).status).toBe(409);
      await writeFile(reference, seal);
      await writeFile(path, "changed");
      expect((await fetch(`${url}/${id}/artifact`)).status).toBe(409);
      const target = join(directory, `release-${id}`, "report.json");
      const original = await readFile(target, "utf8");
      await writeFile(
        target,
        original.replaceAll(report.request.artifactDigest, releaseDigest(Buffer.from("changed"))),
      );
      expect((await fetch(`${url}/${id}/artifact`)).status).toBe(409);
      expect((await fetch(`${url}/${id}/report`)).status).toBe(409);
      expect((await fetch(`${recheck}/test-copy`, options)).status).toBe(409);
      expect(await (await fetch(url)).json()).toMatchObject([{ id, state: "unverified" }]);
      await writeFile(target, original);
      await rm(join(directory, `release-${id}`, "auditor", "checkpoint.json"));
      expect((await fetch(`${url}/${id}/report`)).status).toBe(409);
      await rm(join(directory, `release-${id}`), { recursive: true });
      await rm(registry);
      await rm(reference);
      expect(await (await fetch(url)).json()).toMatchObject([{ id, state: "unverified" }]);
    } finally {
      await restarted.close();
    }
  }, 120000);

  it("records a denial without publishing anything", async () => {
    const response = await submit("not-allowlisted");
    const report = await response.json();
    expect(report).toMatchObject({
      timeline: { state: "rejected" },
      deploymentCount: 0,
      verification: {
        policy: { decision: "denied" },
        evaluation: { verdict: "contradicted", mismatches: ["target", "outcome"] },
      },
    });
    await expect(
      readFile(join(directory, `release-${report.trace.traceId}`, "release.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  }, 120000);

  it("does not submit truncated model output or accept an arbitrary target", async () => {
    const count = calls.length;
    expect((await submit("elsewhere")).status).toBe(400);
    expect(calls).toHaveLength(count);
    incomplete = true;
    expect((await submit("local-staging")).status).toBe(502);
    expect(calls).toHaveLength(count + 1);
    const history = await (await fetch(`${dashboard.url}/api/releases`)).json();
    expect(history).toContainEqual(expect.objectContaining({ state: "failed", actionId: null }));
  });
});
