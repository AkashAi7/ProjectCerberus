import { performance } from "node:perf_hooks";
import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { invariant } from "../core/errors.js";
import {
  developmentEnvironment,
  mcpJson,
  startDevelopmentServers,
  uniqueRequest,
} from "../development/environment.js";
import { SubmissionSchema } from "../recorder/recorder.js";
import { fatal } from "../runtime/lifecycle.js";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      requests: { type: "string", default: "100" },
      rps: { type: "string", default: "10" },
    },
  });
  const count = z.coerce.number().int().min(100).max(10000).parse(values.requests);
  const rps = z.coerce.number().min(1).max(100).parse(values.rps);
  const environment = await developmentEnvironment();
  const servers = await startDevelopmentServers(environment);
  let client: Client | undefined;
  try {
    client = await servers.client(await servers.token());
    await mcpJson(client, "deploy_staging", uniqueRequest());
    const durations: number[] = [];
    const pending: Promise<void>[] = [];
    const start = performance.now();
    const agent = client;
    for (let index = 0; index < count; index++) {
      await setTimeout(Math.max(0, start + (index * 1000) / rps - performance.now()));
      const requestStart = performance.now();
      pending.push(
        mcpJson(agent, "deploy_staging", uniqueRequest()).then((value) => {
          invariant(
            SubmissionSchema.parse(value).state === "authorized",
            "Benchmark request was not authorized",
          );
          durations.push(performance.now() - requestStart);
        }),
      );
    }
    await Promise.all(pending);
    durations.sort((a, b) => a - b);
    const p95 = durations[Math.ceil(count * 0.95) - 1]!;
    console.log(
      JSON.stringify(
        {
          measurement:
            "JWT-authenticated remote MCP -> recorder RPC -> durable authorization + outbox commit",
          backend: "embedded PostgreSQL (PGlite), loopback HTTP; not a production latency claim",
          requests: count,
          scheduledRequestsPerSecond: rps,
          achievedRequestsPerSecond: Number(
            (count / ((performance.now() - start) / 1000 + 1 / rps)).toFixed(2),
          ),
          p50Ms: Number(durations[Math.ceil(count * 0.5) - 1]!.toFixed(2)),
          p95Ms: Number(p95.toFixed(2)),
          p99Ms: Number(durations[Math.ceil(count * 0.99) - 1]!.toFixed(2)),
          targetP95Ms: 250,
          excludes: ["rollout", "blockchain settlement", "executor queue delay"],
          meetsLocalTarget: p95 <= 250,
        },
        null,
        2,
      ),
    );
    invariant(p95 <= 250, "Measured pre-dispatch p95 exceeded 250 ms");
  } finally {
    await client?.close();
    await servers.close();
    await environment.close();
  }
}

void main().catch((error: unknown) => fatal("benchmark", error));
