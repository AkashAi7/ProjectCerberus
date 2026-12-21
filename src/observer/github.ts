import { z } from "zod";
import { logError } from "../core/errors.js";

const sha = z
  .string()
  .regex(/^[a-f0-9]{40}$/i)
  .toLowerCase();
const reference =
  /^https:\/\/github\.com\/([a-z0-9-]{1,39}\/(?!\.{1,2}\/)[a-z0-9_.-]{1,100})\/pull\/([1-9]\d{0,9})\/?$/i;
export const PullRequestClaim = z
  .object({
    url: z.string().trim().regex(reference),
    state: z.enum(["merged", "open", "closed"]),
    head: sha.optional(),
    checks: z.enum(["passed", "failed", "pending"]).optional(),
  })
  .strict();

const pull = z.object({
  state: z.enum(["open", "closed"]),
  merged: z.boolean(),
  head: z.object({ sha }),
});
const runs = z.object({
  total_count: z.int().nonnegative(),
  check_runs: z.array(
    z.object({
      head_sha: sha,
      status: z.string(),
      conclusion: z.string().nullable(),
    }),
  ),
});

function checkState(data: unknown, head: string) {
  const { total_count, check_runs } = runs.parse(data);
  if (
    !total_count ||
    total_count !== check_runs.length ||
    check_runs.some((run) => run.head_sha !== head)
  )
    return "incomplete";
  if (check_runs.some((run) => run.conclusion === "failure" || run.conclusion === "timed_out"))
    return "failed";
  if (check_runs.some((run) => run.status !== "completed")) return "pending";
  return check_runs.every((run) => run.conclusion === "success") ? "passed" : "incomplete";
}

export async function observePullRequest(claim: z.infer<typeof PullRequestClaim>, get = fetch) {
  const [, repo, number] = reference.exec(claim.url)!;
  const base = `https://api.github.com/repos/${repo}`;
  const options = { redirect: "error", signal: AbortSignal.timeout(12000) } as const;
  const snapshot = { claim, source: "unsigned" as const, requestedAt: new Date().toISOString() };
  let pr;
  try {
    const response = await get(`${base}/pulls/${number}`, options);
    if (response.status === 404)
      return {
        ...snapshot,
        verdict: "unmatched",
        reason: "No public record found. The PR may be private or inaccessible.",
      };
    if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
    pr = pull.parse(await response.json());
  } catch (error) {
    logError("github-pr", error);
    return {
      ...snapshot,
      verdict: "inconclusive",
      reason: "GitHub PR data unavailable. Check connectivity or rate limits.",
    };
  }
  const state = pr.merged ? "merged" : pr.state;
  const head = pr.head.sha;
  let checks = "not requested";
  if (claim.checks) {
    try {
      const response = await get(
        `${base}/commits/${head}/check-runs?filter=latest&per_page=100`,
        options,
      );
      if (!response.ok) throw new Error(`GitHub checks HTTP ${response.status}`);
      checks = checkState(await response.json(), head);
    } catch (error) {
      logError("github-checks", error);
      checks = "unavailable";
    }
  }
  const mismatches = [];
  if (claim.state !== state) mismatches.push("PR state");
  if (claim.head && claim.head !== head) mismatches.push("head SHA");
  else if (claim.checks && ["passed", "failed"].includes(checks) && checks !== claim.checks)
    mismatches.push("check runs");
  const verdict = mismatches.length
    ? "contradicted"
    : checks === "pending"
      ? "pending"
      : checks === "unavailable" || checks === "incomplete"
        ? "inconclusive"
        : "consistent";
  return { ...snapshot, observed: { state, head, checks }, verdict, mismatches };
}
