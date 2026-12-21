import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { Router } from "express";
import { z } from "zod";
import { CerberusError, logError } from "../core/errors.js";
import type { AuditArchive } from "../development/audit.js";
import { DigestSchema, StateSchema } from "../core/schemas.js";
import { releaseDigest } from "../development/release.js";

const Report = z.object({
  agent: z.object({ model: z.string() }),
  trace: z.object({
    traceId: z.uuid(),
    actionId: z.uuid().nullable(),
    stage: z.enum(["complete", "failed"]),
    entries: z.array(z.object({ occurredAt: z.iso.datetime() })).min(1),
  }),
  timeline: z.object({ state: StateSchema }).optional(),
  request: z.object({ artifactDigest: DigestSchema }).optional(),
});

async function readReport(root: string, id: string, archive: AuditArchive, pinned: boolean) {
  if (pinned) {
    const { report, audit } = await archive.check(root, id);
    const saved = z.record(z.string(), z.json()).parse(JSON.parse(report));
    return { data: Report.parse(saved), body: { ...saved, audit }, audit };
  }
  let raw: string;
  try {
    raw = await readFile(join(root, "report.json"), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  const saved = z
    .object({
      agent: z.object({ model: z.string(), modelDigest: z.string() }),
      trace: z
        .object({ traceId: z.literal(id), stage: z.literal("failed"), entries: z.array(z.json()) })
        .passthrough(),
    })
    .safeParse(JSON.parse(raw));
  if (!saved.success)
    throw new CerberusError(
      "unsealed_report",
      "No audit reference. This report predates sealing or its reference is missing.",
      409,
    );
  return { data: Report.parse(saved.data), body: saved.data, audit: null };
}

export function releaseHistory(directory: string, archive: AuditArchive) {
  const router = Router();
  router.get("/", async (_request, response) => {
    const history = [];
    const pinned = new Set(await archive.releaseIds());
    const ids = new Set(pinned);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith("release-")) continue;
      const id = entry.name.slice("release-".length);
      if (z.uuid().safeParse(id).success) ids.add(id);
    }
    const roots = await Promise.all(
      [...ids].map(async (id) => {
        const root = join(directory, `release-${id}`);
        const info = await stat(root, { throwIfNoEntry: false });
        return { id, root, startedAt: (info?.birthtime ?? new Date()).toISOString() };
      }),
    );
    for (const { id, root, startedAt } of roots
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, 20)) {
      try {
        const saved = await readReport(root, id, archive, pinned.has(id));
        if (!saved) continue;
        const report = saved.data;
        history.push({
          id,
          actionId: report.trace.actionId,
          startedAt: report.trace.entries[0]!.occurredAt,
          model: report.agent.model,
          state: report.timeline?.state ?? report.trace.stage,
          integrity: saved.audit?.status ?? "diagnostics",
        });
      } catch (error) {
        logError("release-history", error, id);
        history.push({
          id,
          startedAt,
          state: "unverified",
          reason:
            error instanceof CerberusError ? error.message : "Missing or invalid saved capture.",
        });
      }
    }
    response.json(history.sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 20));
  });
  router.get("/:id/:item", async (request, response) => {
    const id = z.uuid().parse(request.params.id);
    const item = z.enum(["report", "artifact"]).parse(request.params.item);
    const root = join(directory, `release-${id}`);
    const saved = await readReport(root, id, archive, (await archive.releaseIds()).includes(id));
    if (!saved) throw new CerberusError("missing_report", "No retained report for this run.", 404);
    const report = saved.data;
    if (item === "report") {
      response.attachment(`cerberus-${id}.json`).json(saved.body);
      return;
    }
    if (report.timeline?.state !== "rollout_succeeded")
      throw new CerberusError("not_published", "This run has no confirmed release.", 404);
    const bytes = await readFile(join(root, "release.json"));
    if (releaseDigest(bytes) !== report.request?.artifactDigest)
      throw new CerberusError(
        "release_modified",
        "File no longer matches the retained report.",
        409,
      );
    response.type("text/plain").send(bytes);
  });
  return router;
}
