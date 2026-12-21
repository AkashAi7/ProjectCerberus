import { z } from "zod";
import type { EvidenceCipher } from "../core/crypto.js";
import { EnvelopeSchema, type Envelope } from "../core/crypto.js";
import {
  ActorSchema,
  AgentClaimSchema,
  HashSchema,
  DeploymentRequestSchema,
  DeploymentPreviewSchema,
  DeploymentScopeSchema,
  WitnessedCheckpointSchema,
  type Actor,
  type AgentClaim,
  type DeploymentRequest,
  type DeploymentPreview,
  type DeploymentScope,
  type WitnessedCheckpoint,
} from "../core/schemas.js";
import type { Recorder } from "../recorder/recorder.js";
import {
  SubmissionSchema,
  TimelineSchema,
  type Submission,
  type Timeline,
} from "../recorder/recorder.js";
import type { ProtectedHttpClient } from "./common.js";
import { errorHandler, jsonApp, serviceAuthentication } from "./common.js";

export interface RecorderClient {
  preview(actor: Actor, scope: DeploymentScope): Promise<DeploymentPreview>;
  submit(actor: Actor, request: DeploymentRequest): Promise<Submission>;
  reportClaim(actor: Actor, claim: AgentClaim): Promise<{ eventHash: string; replayed: boolean }>;
  get(actor: Actor, actionId: string): Promise<Timeline>;
  export(actor: Actor, actionId: string): Promise<Envelope>;
  checkpoint(actor: Actor): Promise<WitnessedCheckpoint>;
}

export function recorderApp(recorder: Recorder, token: string, exportCipher: EvidenceCipher) {
  const app = jsonApp();
  app.get("/healthz", async (_request, response) => {
    await recorder.database.query("SELECT 1");
    response.json({ ready: true });
  });
  app.use("/v1", serviceAuthentication(token));
  app.post("/v1/preview", (request, response) => {
    const { actor, scope } = z
      .object({ actor: ActorSchema, scope: DeploymentScopeSchema })
      .strict()
      .parse(request.body);
    response.json(recorder.preview(actor, scope));
  });
  app.post("/v1/actions", async (request, response) => {
    const input = z
      .object({ actor: ActorSchema, request: DeploymentRequestSchema })
      .strict()
      .parse(request.body);
    response.status(202).json(await recorder.submit(input.actor, input.request));
  });
  app.post("/v1/actions/:actionId/status", async (request, response) => {
    const actor = ActorSchema.parse(request.body);
    response.json(await recorder.get(actor, z.uuid().parse(request.params.actionId)));
  });
  app.post("/v1/claims", async (request, response) => {
    const { actor, claim } = z
      .object({ actor: ActorSchema, claim: AgentClaimSchema })
      .strict()
      .parse(request.body);
    response.json(await recorder.reportClaim(actor, claim));
  });
  app.post("/v1/actions/:actionId/export", async (request, response) => {
    const actor = ActorSchema.parse(request.body);
    const actionId = z.uuid().parse(request.params.actionId);
    const bundle = await recorder.exportEvidence(actor, actionId);
    response.json(exportCipher.seal(bundle, "export"));
  });
  app.post("/v1/ledger/checkpoint", async (request, response) => {
    response.json(await recorder.ledgerCheckpoint(ActorSchema.parse(request.body)));
  });
  app.use(errorHandler("recorder-http"));
  return app;
}

export class RemoteRecorder implements RecorderClient {
  constructor(private readonly client: ProtectedHttpClient) {}

  async preview(actor: Actor, scope: DeploymentScope) {
    return DeploymentPreviewSchema.parse(await this.client.post("/v1/preview", { actor, scope }));
  }

  async submit(actor: Actor, request: DeploymentRequest): Promise<Submission> {
    return SubmissionSchema.parse(await this.client.post("/v1/actions", { actor, request }));
  }

  async get(actor: Actor, actionId: string): Promise<Timeline> {
    return TimelineSchema.parse(
      await this.client.post(`/v1/actions/${z.uuid().parse(actionId)}/status`, actor),
    );
  }

  async reportClaim(actor: Actor, claim: AgentClaim) {
    return z
      .object({ eventHash: HashSchema, replayed: z.boolean() })
      .strict()
      .parse(await this.client.post("/v1/claims", { actor, claim }));
  }

  async export(actor: Actor, actionId: string): Promise<Envelope> {
    return EnvelopeSchema.parse(
      await this.client.post(`/v1/actions/${z.uuid().parse(actionId)}/export`, actor),
    );
  }

  async checkpoint(actor: Actor): Promise<WitnessedCheckpoint> {
    return WitnessedCheckpointSchema.parse(await this.client.post("/v1/ledger/checkpoint", actor));
  }
}
