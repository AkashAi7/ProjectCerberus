import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { AxeBuilder } from "@axe-core/playwright";
import { z } from "zod";
import { dashboardApp } from "../../src/dashboard/app.js";
import { jsonApp, listen, type RunningServer } from "../../src/http/common.js";

async function checkPresentationLayout(page: Page, control: string): Promise<void> {
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await expect(page.getByRole("button", { name: control, exact: true })).toBeVisible();
    const accessibility = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .analyze();
    expect(accessibility.violations).toEqual([]);
  }
}

test("runs actual evidence experiments with responsive and keyboard-accessible UI", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "See what an agent actually did.",
  );
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Skip to evidence" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#scenario")).toHaveValue("rejected");
  await expect(page.locator("#agents")).toBeHidden();
  await expect(page.locator("#evidence")).toBeHidden();
  await expect(page.locator("#presentation")).toBeHidden();
  for (const [scenario, outcome, eventCount, policy] of [
    ["rejected", "Not dispatched", 3, "Denied · target_not_allowed"],
    ["success", "Succeeded", 6, "Allowed · authorized"],
    ["failure", "Failed", 6, "Allowed · authorized"],
  ] as const) {
    if (scenario === "success") {
      await page.getByRole("button", { name: "Try an approved target" }).click();
    } else {
      if (scenario === "failure")
        await page.getByLabel("Choose an experiment").selectOption(scenario);
      await page.getByRole("button", { name: "Run quick demo" }).click();
    }
    await expect(page.locator("#run")).toBeDisabled();
    await expect(page.locator("#receipt")).toBeHidden();
    await expect(page.locator("#status")).toContainText("Experiment complete", {
      timeout: 120_000,
    });
    await expect(page.locator("#receipt")).toBeVisible();
    await expect(page.locator("#proof")).toHaveText(`${eventCount} signed events verified`);
    await expect(page.locator("#claim-verdict")).toHaveText(
      scenario === "success" ? "Claim matches same-host evidence" : "Claim contradicted",
    );
    await page.getByRole("button", { name: "Recheck saved audit" }).click();
    await expect(page.locator("#audit-state")).toContainText("local chain commitment match");
    if (scenario === "rejected") {
      await page.getByRole("button", { name: "Test an altered audit copy" }).click();
      await expect(page.locator("#copy-audit-state")).toContainText(
        "Altered copy rejected: Capture does not match the signed digest.",
      );
    }
    await expect(page.locator("#verdict")).toHaveText(
      scenario === "rejected" ? "Blocked before execution" : outcome,
    );
    await page.getByRole("button", { name: "View ontology", exact: true }).click();
    const graph = page.getByRole("dialog", { name: "Capture ontology" });
    await expect(graph).toContainText(await page.locator("#action-id").innerText());
    await graph.getByRole("button", { name: /assessed by Evaluation/ }).click();
    await graph.getByRole("button", { name: /compares Claim/ }).click();
    await expect(graph).toContainText("assertion untrusted");
    await graph.getByRole("button", { name: "Back to capture" }).click();
    await graph.getByRole("button", { name: /evaluated by Policy/ }).click();
    await expect(graph).toContainText(
      scenario === "rejected" ? "target_not_allowed" : "authorized",
    );
    await graph.getByRole("button", { name: "Back to capture" }).click();
    await graph.getByRole("button", { name: /resulted in Outcome/ }).click();
    await expect(graph.getByRole("button", { name: /receipt from Executor/ })).toHaveCount(
      scenario === "rejected" ? 0 : 1,
    );
    await expect(graph.getByRole("button", { name: /observed by Observer/ })).toHaveCount(
      scenario === "rejected" ? 0 : 1,
    );
    await graph.getByRole("button", { name: /outcome of Action/ }).click();
    await graph.getByRole("button", { name: /recorded in Evidence/ }).click();
    await expect(graph.getByRole("button", { name: /contains Event/ })).toHaveCount(eventCount);
    await graph.getByRole("button", { name: /bound to Audit digest/ }).click();
    await graph.getByRole("button", { name: /submitted in Transaction/ }).click();
    await expect(graph).toContainText("Hardhat 31337");
    await page.keyboard.press("Escape");
    await expect(page.locator("#view-ontology")).toBeFocused();
    await expect(page.locator("#trace-panel")).toBeHidden();
    await page.locator("#evidence summary").click();
    await expect(page.locator("#trace-panel")).toBeVisible();
    await expect(page.locator("#integrity")).toHaveText("Verified");
    await expect(page.locator("#outcome")).toHaveText(outcome);
    await expect(page.locator("#events > li")).toHaveCount(eventCount);
    await expect(page.locator("#tamper")).toHaveText("Rejected");
    await expect(page.locator("#offline")).toHaveText("Confirmed");
    await expect(page.locator("#replay")).toHaveText("Protected");
    await expect(page.locator("#policy")).toHaveText(policy);
    await expect(page.locator("#observer")).toHaveText(
      scenario === "rejected" ? "Not observed" : "Same host",
    );
    await expect(page.locator("#ledger")).toHaveText("1 of 1 · same-host witness");
  }
  const downloadEvent = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download verification report" }).click();
  expect((await downloadEvent).suggestedFilename()).toMatch(/^cerberus-.+\.json$/);
  await page.reload();
  await expect(page.locator("#verdict")).toHaveText("Failed");
  await checkPresentationLayout(page, "Run quick demo");
  await page.getByRole("button", { name: "Local agents" }).click();
  await expect(page.locator("#model-help")).toContainText("npm start");
  await expect(page.locator("#publish")).toBeDisabled();
  await page.getByRole("button", { name: "Demo", exact: true }).click();
  await expect(page.locator("#run")).toBeEnabled();
  expect(errors).toEqual([]);
});

test("plays the entire real walkthrough, reconnects after reload and retains its report", async ({
  page,
  request,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  await page.getByRole("button", { name: "Play full demo" }).click();
  await expect(page.locator("#run")).toBeDisabled();
  await page.locator("#evidence summary").click({ timeout: 30000 });
  await expect(page.locator("#trace-state")).toHaveText("Live diagnostics", { timeout: 30000 });
  await expect(page.locator("#trace-entries > li").first()).toBeVisible();
  const conflict = await request.post("/api/run", {
    data: { scenario: "success" },
    headers: { Origin: "http://127.0.0.1:4174" },
  });
  expect(conflict.status()).toBe(409);
  await page.reload();
  await expect(page.locator("#demo-status")).toContainText("3 of 3 experiments verified", {
    timeout: 180_000,
  });
  await expect(page.locator("#slide-title")).toHaveText("Take the proof. Turn off the system.");
  await expect(page.locator("#slide-proof")).toContainText("15");
  await expect(page.locator("#demo-results > li")).toHaveCount(3);
  await expect(page.getByRole("button", { name: "Back to demo" })).toBeEnabled();
  await page.getByRole("button", { name: "View ontology for failed rollout" }).click();
  await expect(page.getByRole("dialog")).toContainText("failed");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Exit presenter view" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.locator("#evidence summary").click();

  const status = z
    .object({
      presentation: z.object({ id: z.uuid(), reportDirectory: z.string() }),
    })
    .parse(await (await request.get("/api/status")).json());
  const persisted: unknown = JSON.parse(
    await readFile(join(status.presentation.reportDirectory, "presentation-report.json"), "utf8"),
  );
  expect(persisted).toMatchObject({
    id: status.presentation.id,
    status: "complete",
    results: [
      { scenario: "success", deploymentCount: 1 },
      { scenario: "failure", deploymentCount: 1 },
      { scenario: "rejected", deploymentCount: 0 },
    ],
  });
  const downloadEvent = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download full demo report" }).click();
  expect((await downloadEvent).suggestedFilename()).toMatch(/^cerberus-walkthrough-.+\.json$/);

  await page.getByRole("button", { name: "Inspect failed rollout" }).click();
  await expect(page.locator("#slide-title")).toBeFocused();
  await expect(page.locator("#outcome")).toHaveText("Failed");
  await expect(page.locator("#events")).toContainText("Provider accepted");
  await expect(page.locator("#events")).toContainText("Rollout failed");
  await page.getByLabel("Filter service activity").selectOption("executor");
  await expect(page.locator('#trace-entries > li[data-path="/v1/execute"]')).toHaveCount(1);
  await page.getByRole("button", { name: "Inspect policy rejection" }).click();
  await expect(page.locator("#slide-proof")).toContainText("target_not_allowed");
  await expect(page.locator('#trace-entries > li[data-path="/v1/execute"]')).toHaveCount(0);
  await expect(page.locator("#deployments")).toHaveText("0 simulated deployments");
  await page.getByLabel("Filter service activity").selectOption("all");

  await page.getByRole("button", { name: "Enter presenter view" }).click();
  await checkPresentationLayout(page, "Back to demo");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Enter presenter view" })).toBeFocused();
  await page.getByRole("button", { name: "Back to demo" }).click();
  await expect(page.getByRole("button", { name: "Play full demo" })).toBeFocused();
  expect(errors).toEqual([]);
});

test("shows the signed blast-radius denial and its downstream paths", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Choose an experiment").selectOption("wide");
  await expect(page.locator("#demo-scope")).toContainText("6 potential resources · limit 2");
  await page.getByRole("button", { name: "Run quick demo" }).click();
  await expect(page.locator("#impact-gate")).toHaveText("Over limit · blocked", {
    timeout: 120000,
  });
  await expect(page.locator("#effect")).toHaveText("0 deployments");
  await expect(page.locator("#claim-verdict")).toHaveText("Claim contradicted");
  await expect(page.locator("#impact-resources li")).toHaveCount(6);
  await page.locator("#view-ontology").click();
  const graph = page.getByRole("dialog");
  await graph.getByRole("button", { name: /could affect Blast radius/ }).click();
  await graph.getByRole("button", { name: /includes Consumer: release-feed/ }).click();
  await expect(graph.getByRole("button", { name: /feeds Consumer: support-portal/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await checkPresentationLayout(page, "Run quick demo");
});

test("compares an unsigned PR claim and clears stale observations on edit", async ({ page }) => {
  await page.route("**/api/github/check", (route) =>
    route.fulfill({
      json: {
        claim: route.request().postDataJSON(),
        requestedAt: new Date().toISOString(),
        verdict: "contradicted",
        observed: { state: "closed", head: "a".repeat(40), checks: "not requested" },
        mismatches: ["PR state"],
      },
    }),
  );
  await page.goto("/");
  await page.locator("#pr-panel summary").press("Enter");
  await page.getByRole("button", { name: "Check against GitHub" }).click();
  await expect(page.locator("#pr-status")).toContainText("Claim contradicted");
  await expect(page.locator("#pr-observed")).toContainText("Closed without merge");
  await checkPresentationLayout(page, "Check against GitHub");
  await page.getByLabel("Claimed state").selectOption("open");
  await expect(page.locator("#pr-result")).toBeHidden();
});

test("surfaces request errors instead of showing invented success", async ({ page }) => {
  await page.route("**/api/status", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ running: false, latest: null }),
    }),
  );
  await page.goto("/");
  await expect(page.locator("#status")).toContainText("Ready to test");
  await page.route("**/api/run", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: { message: "Recorder is unavailable" } }),
    }),
  );
  await page.getByRole("button", { name: "Run quick demo" }).click();
  await expect(page.getByRole("alert")).toHaveText("Recorder is unavailable");
  await expect(page.locator("#status")).toContainText("Experiment failed");
  await expect(page.locator("#integrity")).toHaveText("Not tested");
  await expect(page.locator("#receipt")).toBeHidden();
  await expect(page.locator("#download")).toBeDisabled();
  await page.route("**/api/demo", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: { message: "Observer is unavailable" } }),
    }),
  );
  await page.getByRole("button", { name: "Play full demo" }).click();
  await expect(page.getByRole("alert")).toHaveText("Observer is unavailable");
  await expect(page.locator("#demo-status")).toContainText("Walkthrough failed");
  await expect(page.getByRole("button", { name: "Download full demo report" })).toBeDisabled();
});

test("keeps the quick demo available with a model and offers an editable example", async ({
  page,
}) => {
  await page.route("**/api/status", (route) =>
    route.fulfill({
      json: { running: false, latest: null, local: { ready: true, model: "local:test" } },
    }),
  );
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Ship a customer update" })).toBeVisible();
  await expect(page.getByLabel("What changed?")).toHaveValue(/CSV/);
  await checkPresentationLayout(page, "Run agents & publish");
  await page.getByRole("button", { name: "Use an example" }).click();
  const brief = page.getByLabel("What changed?");
  await expect(brief).toBeFocused();
  await expect(brief).toHaveValue(/CSV/);
  await brief.fill("A change of my own");
  await page.getByRole("button", { name: "Simulations" }).click();
  await expect(page.getByRole("button", { name: "Run quick demo" })).toBeEnabled();
  await page.getByRole("button", { name: "Local agents" }).click();
  await expect(brief).toHaveValue("A change of my own");
  await expect(page.getByRole("button", { name: "Run agents & publish" })).toBeEnabled();
});

test("checks edited copies of a real staged file and clears the preview on denial", async ({
  page,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "cerberus-stage-"));
  const model = "local:test";
  const inference = jsonApp();
  inference.post("/api/chat", (request, response) => {
    const fields = request.body.format.properties;
    const answer =
      fields.targetId && !fields.outcome
        ? { targetId: "shared-staging" }
        : fields.releaseNote
          ? { releaseNote: "Download your orders as CSV." }
          : fields.testSteps
            ? { testSteps: "Export orders.", expectedResult: "A CSV downloads." }
            : {
                outcome: "succeeded",
                summary: "I published the update.",
                targetId: "local-staging",
                artifactDigest: null,
              };
    response.json({
      model,
      done: true,
      done_reason: "stop",
      eval_count: 10,
      message: { role: "assistant", content: JSON.stringify(answer) },
    });
  });
  const ollama = await listen(inference);
  let dashboard: RunningServer | undefined;
  try {
    dashboard = await listen(
      dashboardApp(directory, {
        url: ollama.url,
        model,
        modelDigest: "test",
        stopped: new AbortController().signal,
      }).app,
    );
    await page.goto(dashboard.url);
    const publish = page.getByRole("button", { name: "Run agents & publish" });
    await publish.click();
    await expect(page.locator("#staged-note")).toHaveText("Download your orders as CSV.", {
      timeout: 120000,
    });
    await expect(page.locator("#claim-verdict")).toHaveText("Success claimed before confirmation");
    await expect(page.locator("#impact-observed")).toContainText("One local file verified.");
    await expect(page.locator("#claim-summary")).toContainText("I published the update.");
    await page.getByRole("button", { name: "Try an edited copy" }).click();
    await expect(page.locator("#copy-result")).toContainText("Change detected");
    await page.getByRole("button", { name: "Restore original text" }).click();
    await expect(page.locator("#copy-result")).toContainText("Match: identical");
    await page.locator("#copy-text").fill("Download all accounts.");
    await expect(page.locator("#copy-result")).toContainText("Change detected");
    await checkPresentationLayout(page, "Restore original text");
    await page.reload();
    await expect(page.locator("#staged-note")).toHaveText("Download your orders as CSV.");
    await page.getByLabel("Publish destination").selectOption("agent-choice");
    await publish.click();
    await expect(page.locator("#staged-file")).toBeHidden();
    await expect(page.locator("#stage-label")).toHaveText("Blocked", { timeout: 120000 });
    await expect(page.locator("#claim-verdict")).toHaveText("Claim contradicted");
    await expect(page.locator("#effect")).toHaveText("0 files");
    await expect(page.locator("#impact-gate")).toHaveText("Over limit · blocked");
    await expect(page.locator("#comparison")).toContainText("The model selected the destination.");
    await page.reload();
    await expect(page.locator("#release-target")).toHaveValue("agent-choice");
    await expect(page.locator("#stage-target")).toHaveText("Last run / shared-staging");
  } finally {
    await dashboard?.close();
    await ollama.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("shows only unsigned diagnostics for an incomplete saved capture", async ({ page }) => {
  const id = "69c4db1d-173e-4eb6-b295-7c3eeae11f7a";
  const startedAt = "2026-12-01T12:00:00.000Z";
  const model = "local:test";
  await page.route("**/api/releases", (route) =>
    route.fulfill({ json: [{ id, model, startedAt, state: "failed" }] }),
  );
  await page.route(`**/api/releases/${id}/report`, (route) =>
    route.fulfill({
      json: {
        agent: { model, modelDigest: "test" },
        trace: {
          traceId: id,
          actionId: null,
          stage: "failed",
          entries: [
            {
              occurredAt: startedAt,
              source: "writer",
              target: "ollama",
              operation: "POST /api/chat",
              http: { path: "/api/chat", status: 503, requestId: "model-call" },
            },
          ],
        },
      },
    }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Local agents" }).click();
  const open = page.getByRole("button", { name: "View saved ontology" });
  await open.click();
  const graph = page.getByRole("dialog");
  await expect(graph).toContainText("Saved report");
  await expect(graph).toContainText("Unsigned diagnostics");
  await expect(graph).not.toContainText("Signed evidence");
  await graph.getByRole("button", { name: /lists model/ }).click();
  await expect(graph).toContainText("writer");
  await expect(graph).not.toContainText("reviewer");
  await graph.getByRole("button", { name: /writer/ }).click();
  await graph.getByRole("button", { name: /POST/ }).click();
  await expect(graph).toContainText("503");
  await page.keyboard.press("Escape");
  await expect(open).toBeFocused();
});

test("rejects cross-origin runs and invalid scenarios", async ({ request }) => {
  const foreign = await request.post("/api/run", {
    data: { scenario: "success" },
    headers: { Origin: "https://example.com" },
  });
  expect(foreign.status()).toBe(403);
  const invalid = await request.post("/api/run", {
    data: { scenario: "invented" },
    headers: { Origin: "http://127.0.0.1:4174" },
  });
  expect(invalid.status()).toBe(400);
  const foreignDemo = await request.post("/api/demo", {
    data: {},
    headers: { Origin: "https://example.com" },
  });
  expect(foreignDemo.status()).toBe(403);
  const invalidDemo = await request.post("/api/demo", {
    data: { scenario: "invented" },
    headers: { Origin: "http://127.0.0.1:4174" },
  });
  expect(invalidDemo.status()).toBe(400);
});
