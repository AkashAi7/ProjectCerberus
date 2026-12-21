import {
  LedgerCheckpointSchema,
  LedgerWitnessSchema,
  ObservationSchema,
  RecordedEventSchema,
  type Action,
  type LedgerCheckpoint,
  type LedgerWitness,
  type Observation,
  type Receipt,
  type RecordedEvent,
} from "../core/schemas.js";
import { ObservationRequestSchema, type ObserverClient } from "../observer/observer.js";
import type { LedgerWitnessClient } from "../observer/witness.js";
import type { ProtectedHttpClient } from "./common.js";
import { errorHandler, jsonApp, serviceAuthentication } from "./common.js";

export function observerApp(
  observer: ObserverClient,
  token: string,
  witness: LedgerWitnessClient | null = null,
) {
  const app = jsonApp();
  app.get("/healthz", (_request, response) => response.json({ ready: true }));
  app.use("/v1", serviceAuthentication(token));
  app.post("/v1/observe", async (request, response) => {
    const input = ObservationRequestSchema.parse(request.body);
    response.json(await observer.observe(input.action, input.receipt));
  });
  if (witness !== null) {
    app.post("/v1/ledger/append", async (request, response) => {
      await witness.append(RecordedEventSchema.parse(request.body));
      response.json({ witnessed: true });
    });
    app.post("/v1/ledger/countersign", async (request, response) => {
      response.json(await witness.countersign(LedgerCheckpointSchema.parse(request.body)));
    });
  }
  app.use(errorHandler("observer-http"));
  return app;
}

export class RemoteObserver implements ObserverClient {
  constructor(private readonly client: ProtectedHttpClient) {}

  async observe(action: Action, receipt: Receipt): Promise<Observation> {
    return ObservationSchema.parse(await this.client.post("/v1/observe", { action, receipt }));
  }
}

export class RemoteWitness implements LedgerWitnessClient {
  constructor(private readonly client: ProtectedHttpClient) {}

  async append(recorded: RecordedEvent): Promise<void> {
    await this.client.post("/v1/ledger/append", recorded);
  }

  async countersign(checkpoint: LedgerCheckpoint): Promise<LedgerWitness> {
    return LedgerWitnessSchema.parse(await this.client.post("/v1/ledger/countersign", checkpoint));
  }
}
