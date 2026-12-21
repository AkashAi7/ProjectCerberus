import { describe, expect, it, vi } from "vitest";
import { observePullRequest, PullRequestClaim } from "../src/observer/github.js";

const url = "https://github.com/example/project/pull/9";
const head = "a".repeat(40);
const claim = PullRequestClaim.parse({ url, state: "merged", head, checks: "passed" });
const merged = { state: "closed", merged: true, head: { sha: head } };

describe("public GitHub comparison", () => {
  it("rejects non-PR URLs and compares closed without merge to the claimed revision", async () => {
    for (const invalid of [
      "https://localhost/example/project/pull/9",
      `${url}?token=1`,
      url.replace("project", ".."),
    ])
      expect(PullRequestClaim.safeParse({ ...claim, url: invalid }).success).toBe(false);
    const get = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ...merged, merged: false }))
      .mockResolvedValueOnce(Response.json({ total_count: 0, check_runs: [] }));
    expect(await observePullRequest({ ...claim, head: "f".repeat(40) }, get)).toMatchObject({
      verdict: "contradicted",
      mismatches: ["PR state", "head SHA"],
      observed: { state: "closed", head },
    });
    expect(get.mock.calls[1]?.[0]).toBe(
      `https://api.github.com/repos/example/project/commits/${head}/check-runs?filter=latest&per_page=100`,
    );
  });

  it.each([
    ["success", 1, head, "consistent"],
    ["failure", 1, head, "contradicted"],
    [null, 1, head, "pending"],
    ["cancelled", 1, head, "inconclusive"],
    ["success", 101, head, "inconclusive"],
    ["failure", 1, "b".repeat(40), "inconclusive"],
  ] as const)(
    "interprets %s with %i returned or expected runs at %s",
    async (conclusion, count, sha, verdict) => {
      const get = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(merged))
        .mockResolvedValueOnce(
          Response.json({
            total_count: count,
            check_runs: [
              {
                head_sha: sha,
                status: conclusion ? "completed" : "in_progress",
                conclusion,
              },
            ],
          }),
        );
      expect(await observePullRequest(claim, get)).toMatchObject({ verdict });
    },
  );

  it.each([
    [404, "unmatched"],
    [403, "inconclusive"],
  ] as const)("does not treat HTTP %i as a false claim", async (status, verdict) => {
    const get = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status }));
    expect(await observePullRequest(claim, get)).toMatchObject({ verdict });
    expect(get).toHaveBeenCalledTimes(1);
  });
});
