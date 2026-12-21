import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import express from "express";
import { z } from "zod";
import { CerberusError } from "../core/errors.js";
import type { AuditChain } from "../chain/audit.js";
import { AuditArchive } from "../development/audit.js";
import {
  runScenario,
  ScenarioSchema,
  walkthrough,
  type Scenario,
  type ScenarioResult,
} from "../development/scenario.js";
import { ScenarioTrace, type TraceData } from "../development/trace.js";
import { developmentPreviews } from "../development/environment.js";
import { errorHandler, jsonApp } from "../http/common.js";
import { ReleaseInput, type LocalModel, type ReleaseJob } from "../development/release.js";
import { releaseHistory } from "./releases.js";
import { observePullRequest, PullRequestClaim } from "../observer/github.js";

interface PresentationRun {
  id: string;
  mode: "local_simulation";
  status: "running" | "complete" | "failed";
  startedAt: string;
  durationMs: number | null;
  results: ScenarioResult[];
  error: string | null;
  reportDirectory: string;
}

export function dashboardApp(
  directory = resolve(".cerberus"),
  runtime?: LocalModel,
  chain?: AuditChain,
  references?: string,
) {
  const app = jsonApp();
  const archive = new AuditArchive(directory, chain, references);
  const previews = { simulation: developmentPreviews(false), release: developmentPreviews(true) };
  let running = false;
  let latest: ScenarioResult | null = null;
  let active: { scenario: Scenario | "release"; trace: TraceData } | null = null;
  let presentation: PresentationRun | null = null;

  async function execute(
    job: Scenario | ReleaseJob,
    directoryRoot: string,
  ): Promise<ScenarioResult> {
    const trace = new ScenarioTrace();
    const scenario = typeof job === "string" ? job : "release";
    const runDirectory =
      scenario === "release"
        ? resolve(directoryRoot, `release-${trace.data.traceId}`)
        : directoryRoot;
    active = { scenario, trace: trace.data };
    try {
      latest = await runScenario(job, runDirectory, trace, archive);
      return latest;
    } catch (error) {
      if (trace.data.stage === "complete")
        throw new CerberusError(
          "archive_failed",
          "Action processed but the audit could not be saved. Check evidence before retrying.",
          503,
          { cause: error },
        );
      trace.data.stage = "failed";
      trace.mark("system", "Experiment failed; inspect the dashboard server error", "error");
      if (typeof job !== "string") {
        await mkdir(runDirectory, { recursive: true, mode: 0o700 });
        await writeFile(
          resolve(runDirectory, "report.json"),
          JSON.stringify(
            {
              agent: { model: job.runtime.model, modelDigest: job.runtime.modelDigest },
              mode: "local_release",
              trace: trace.data,
            },
            null,
            2,
          ),
          { flag: "wx", mode: 0o600 },
        );
      }
      throw error;
    }
  }
  app.use((request, response, next) => {
    const host = request.headers.host;
    if (!host || !/^127\.0\.0\.1:\d+$/.test(host)) {
      next(
        new CerberusError("invalid_host", "Dashboard is restricted to its loopback address", 403),
      );
      return;
    }
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    );
    response.setHeader("X-Content-Type-Options", "nosniff");
    if (request.path.startsWith("/api/")) response.setHeader("Cache-Control", "no-store");
    if (request.method === "POST" && request.headers.origin !== `http://${host}`) {
      next(new CerberusError("invalid_origin", "Use the local dashboard to start a scenario", 403));
      return;
    }
    next();
  });
  app.get("/healthz", (_request, response) => response.json({ ready: true }));
  app.post("/api/github/check", async (request, response) => {
    const claim = PullRequestClaim.safeParse(request.body);
    if (!claim.success)
      throw new CerberusError(
        "invalid_pr_claim",
        "Enter a public GitHub pull request URL and, if supplied, a full 40-character head SHA.",
      );
    response.json(await observePullRequest(claim.data));
  });
  app.get("/api/status", (_request, response) =>
    response.json({
      running,
      latest,
      active,
      presentation,
      previews,
      local: runtime ? { model: runtime.model, ready: !runtime.stopped.aborted } : null,
    }),
  );
  app.post("/api/releases", async (request, response) => {
    const input = ReleaseInput.parse(request.body);
    if (!runtime || runtime.stopped.aborted)
      throw new CerberusError(
        "model_offline",
        "Start Cerberus with npm start to use local agents.",
        503,
      );
    if (running) throw new CerberusError("run_in_progress", "A scenario is already running", 409);
    running = true;
    try {
      response.json(await execute({ ...input, runtime }, directory));
    } finally {
      running = false;
    }
  });
  app.use("/api/releases", releaseHistory(directory, archive));
  async function captureRoot(id: string) {
    const result = [latest, ...(presentation?.results ?? [])].find(
      (item) => item?.trace.traceId === id,
    );
    if (result?.exportDirectory) return dirname(result.exportDirectory);
    if ((await archive.releaseIds()).includes(id)) return resolve(directory, `release-${id}`);
    throw new CerberusError("missing_capture", "No active or registered release capture.", 404);
  }
  app.get("/api/audits/:id", async (request, response) => {
    const id = z.uuid().parse(request.params.id);
    const { audit } = await archive.check(await captureRoot(id), id);
    response.json(audit);
  });
  app.post("/api/audits/:id/test-copy", async (request, response) => {
    const id = z.uuid().parse(request.params.id);
    response.json(await archive.testCopy(await captureRoot(id), id));
  });
  app.post("/api/run", async (request, response) => {
    const { scenario } = z.object({ scenario: ScenarioSchema }).strict().parse(request.body);
    if (running) throw new CerberusError("run_in_progress", "A scenario is already running", 409);
    running = true;
    try {
      response.json(await execute(scenario, resolve(directory, `dashboard-${randomUUID()}`)));
    } finally {
      running = false;
    }
  });
  app.post("/api/demo", async (request, response) => {
    z.object({}).strict().parse(request.body);
    if (running) throw new CerberusError("run_in_progress", "A scenario is already running", 409);
    running = true;
    const started = performance.now();
    const id = randomUUID();
    const run: PresentationRun = {
      id,
      mode: "local_simulation",
      status: "running",
      startedAt: new Date().toISOString(),
      durationMs: null,
      results: [],
      error: null,
      reportDirectory: resolve(directory, `presentation-${id}`),
    };
    presentation = run;
    try {
      await mkdir(run.reportDirectory, { recursive: true, mode: 0o700 });
      for (const [index, scenario] of walkthrough.entries()) {
        run.results.push(
          await execute(scenario, resolve(run.reportDirectory, `${index + 1}-${scenario}`)),
        );
      }
      run.durationMs = Math.round(performance.now() - started);
      await writeFile(
        resolve(run.reportDirectory, "presentation-report.json"),
        JSON.stringify({ ...run, status: "complete" }, null, 2),
        { flag: "wx" },
      );
      run.status = "complete";
      response.json(run);
    } catch (error) {
      run.status = "failed";
      run.durationMs = Math.round(performance.now() - started);
      run.error =
        error instanceof CerberusError
          ? error.message
          : "Walkthrough failed; inspect the dashboard server error. Completed exports are retained.";
      throw error;
    } finally {
      running = false;
    }
  });
  app.use(express.static(resolve("src", "dashboard", "public")));
  app.use(errorHandler("dashboard"));
  return { app, isRunning: () => running };
}
