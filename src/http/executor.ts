import { z } from "zod";
import {
  AuthorizationSchema,
  ObservationSchema,
  ReceiptSchema,
  type Authorization,
  type Observation,
} from "../core/schemas.js";
import type { ExecutorClient, ExecutorResult, ProtectedExecutor } from "../executor/executor.js";
import type { Database } from "../infra/database.js";
import type { ProtectedHttpClient } from "./common.js";
import { errorHandler, jsonApp, serviceAuthentication } from "./common.js";

export const ExecutorResultSchema = z
  .object({ receipt: ReceiptSchema, durable: z.boolean() })
  .strict();

export function executorApp(executor: ProtectedExecutor, database: Database, token: string) {
  const app = jsonApp();
  app.get("/healthz", async (_request, response) => {
    await database.query("SELECT 1");
    response.json({ ready: true });
  });
  app.use("/v1", serviceAuthentication(token));
  app.post("/v1/execute", async (request, response) => {
    const authorization = AuthorizationSchema.parse(request.body);
    response.json(await executor.execute(authorization));
  });
  app.post("/v1/reconcile", async (request, response) => {
    const authorization = AuthorizationSchema.parse(request.body);
    response.json(await executor.reconcile(authorization));
  });
  app.post("/v1/resolve", async (request, response) => {
    await executor.resolve(ObservationSchema.parse(request.body));
    response.json({ resolved: true });
  });
  app.use(errorHandler("executor-http"));
  return app;
}

export class RemoteExecutor implements ExecutorClient {
  constructor(private readonly client: ProtectedHttpClient) {}

  async execute(authorization: Authorization): Promise<ExecutorResult> {
    return ExecutorResultSchema.parse(await this.client.post("/v1/execute", authorization));
  }

  async reconcile(authorization: Authorization): Promise<ExecutorResult> {
    return ExecutorResultSchema.parse(await this.client.post("/v1/reconcile", authorization));
  }

  async resolve(observation: Observation): Promise<void> {
    z.object({ resolved: z.literal(true) })
      .strict()
      .parse(await this.client.post("/v1/resolve", observation));
  }
}
