import { request as httpsRequest } from "node:https";
import { z } from "zod";
import { hash } from "../core/crypto.js";
import { invariant } from "../core/errors.js";
import { requireTarget } from "../core/policy.js";
import type { Action, Operation, Target } from "../core/schemas.js";
import {
  ProviderRejected,
  ProviderUncertain,
  type DeploymentProvider,
  type ProviderObservation,
} from "./provider.js";

const annotationAction = "cerberus.dev/action-id";
const annotationHash = "cerberus.dev/action-hash";
const DeploymentSchema = z
  .object({
    metadata: z
      .object({
        uid: z.string().min(1),
        generation: z.number().int().positive().safe(),
        resourceVersion: z.string().min(1),
        annotations: z.record(z.string(), z.string()).default({}),
      })
      .passthrough(),
    spec: z
      .object({
        replicas: z.number().int().nonnegative().default(1),
        paused: z.boolean().default(false),
        template: z
          .object({
            metadata: z
              .object({ annotations: z.record(z.string(), z.string()).default({}) })
              .passthrough()
              .optional(),
            spec: z
              .object({
                containers: z.array(
                  z.object({ name: z.string(), image: z.string() }).passthrough(),
                ),
              })
              .passthrough(),
          })
          .passthrough(),
      })
      .passthrough(),
    status: z
      .object({
        observedGeneration: z.number().int().nonnegative().default(0),
        replicas: z.number().int().nonnegative().default(0),
        updatedReplicas: z.number().int().nonnegative().default(0),
        availableReplicas: z.number().int().nonnegative().default(0),
        unavailableReplicas: z.number().int().nonnegative().default(0),
        conditions: z
          .array(z.object({ type: z.string(), status: z.string(), reason: z.string().optional() }))
          .default([]),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
type Deployment = z.infer<typeof DeploymentSchema>;

export interface KubernetesOptions {
  apiUrl: string;
  token: () => Promise<string>;
  ca?: string;
  timeoutMs?: number;
  transport?: {
    request(
      method: "GET" | "PUT",
      target: Target,
      body?: unknown,
    ): Promise<{ status: number; body: unknown }>;
  };
}

export class KubernetesProvider implements DeploymentProvider {
  constructor(
    private readonly options: KubernetesOptions,
    private readonly targets: readonly Target[],
  ) {
    invariant(new URL(options.apiUrl).protocol === "https:", "Kubernetes API requires HTTPS");
  }

  private async request(
    method: "GET" | "PUT",
    target: Target,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> {
    if (this.options.transport) return this.options.transport.request(method, target, body);
    const token = (await this.options.token()).trim();
    invariant(
      token.length > 0 && !/[\r\n]/.test(token),
      "Invalid Kubernetes service-account token",
    );
    const url = new URL(
      `/apis/apps/v1/namespaces/${target.namespace}/deployments/${target.deployment}`,
      this.options.apiUrl,
    );
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const request = httpsRequest(
        url,
        {
          method,
          ...(this.options.ca === undefined ? {} : { ca: this.options.ca }),
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            ...(encoded === undefined
              ? {}
              : {
                  "Content-Type": "application/json",
                  "Content-Length": Buffer.byteLength(encoded),
                }),
          },
          timeout: this.options.timeoutMs ?? 15000,
        },
        (response) => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > 1024 * 1024) {
              request.destroy(new Error("Provider response exceeded size limit"));
            } else {
              chunks.push(chunk);
            }
          });
          response.on("error", reject);
          response.on("end", () => {
            try {
              const text = Buffer.concat(chunks).toString("utf8");
              resolve({ status: response.statusCode ?? 0, body: text ? JSON.parse(text) : null });
            } catch (error) {
              reject(
                new ProviderUncertain(
                  "invalid_provider_response",
                  "Provider response is not valid JSON",
                  { cause: error },
                ),
              );
            }
          });
        },
      );
      request.on("timeout", () => request.destroy(new Error("Provider request timed out")));
      request.on("error", (error) =>
        reject(
          new ProviderUncertain(
            "provider_transport_uncertain",
            "Provider request did not produce a reliable response",
            { cause: error },
          ),
        ),
      );
      request.end(encoded);
    });
  }

  private async read(target: Target): Promise<Deployment> {
    const response = await this.request("GET", target);
    if (response.status !== 200) {
      throw new ProviderUncertain(
        "provider_read_failed",
        "Deployment could not be independently read",
      );
    }
    return DeploymentSchema.parse(response.body);
  }

  private matches(deployment: Deployment, action: Action, target: Target): boolean {
    return (
      deployment.metadata.annotations[annotationAction] === action.actionId &&
      deployment.metadata.annotations[annotationHash] === hash("action", action) &&
      deployment.spec.template.metadata?.annotations[annotationAction] === action.actionId &&
      deployment.spec.template.spec.containers.some(
        (container) =>
          container.name === target.container &&
          container.image === `${target.repository}@${action.request.artifactDigest}`,
      )
    );
  }

  private operation(deployment: Deployment, action: Action): Operation {
    return {
      operationId: `k8s:${deployment.metadata.uid}:${deployment.metadata.generation}`,
      resourceUid: deployment.metadata.uid,
      generation: deployment.metadata.generation,
      artifactDigest: action.request.artifactDigest,
    };
  }

  async dispatch(action: Action): Promise<Operation> {
    const target = requireTarget(this.targets, action.request.targetId);
    const deployment = await this.read(target);
    if (this.matches(deployment, action, target)) return this.operation(deployment, action);
    if (
      deployment.spec.paused ||
      deployment.spec.replicas === 0 ||
      !deployment.spec.template.spec.containers.some(
        (container) => container.name === target.container,
      )
    ) {
      throw new ProviderRejected(
        "unsafe_deployment_configuration",
        "Deployment is paused, scaled to zero, or missing the allowlisted container",
      );
    }
    const annotations = {
      [annotationAction]: action.actionId,
      [annotationHash]: hash("action", action),
    };
    const writable = { ...deployment };
    delete writable.status;
    const next = {
      ...writable,
      metadata: {
        ...deployment.metadata,
        annotations: { ...deployment.metadata.annotations, ...annotations },
      },
      spec: {
        ...deployment.spec,
        template: {
          ...deployment.spec.template,
          metadata: {
            ...deployment.spec.template.metadata,
            annotations: { ...deployment.spec.template.metadata?.annotations, ...annotations },
          },
          spec: {
            ...deployment.spec.template.spec,
            containers: deployment.spec.template.spec.containers.map((container) =>
              container.name === target.container
                ? { ...container, image: `${target.repository}@${action.request.artifactDigest}` }
                : container,
            ),
          },
        },
      },
    };
    const response = await this.request("PUT", target, next);
    if ([400, 401, 403, 404, 409, 422].includes(response.status)) {
      throw new ProviderRejected(
        "provider_rejected_update",
        "Kubernetes rejected the version-checked deployment update",
      );
    }
    if (![200, 201].includes(response.status)) {
      throw new ProviderUncertain(
        "provider_update_uncertain",
        "Deployment update has an uncertain outcome",
      );
    }
    const updated = DeploymentSchema.parse(response.body);
    if (!this.matches(updated, action, target)) {
      throw new ProviderUncertain(
        "provider_action_mismatch",
        "Provider accepted an update but the returned action binding differs",
      );
    }
    return this.operation(updated, action);
  }

  async reconcile(action: Action): Promise<Operation | null> {
    const target = requireTarget(this.targets, action.request.targetId);
    const deployment = await this.read(target);
    return this.matches(deployment, action, target) ? this.operation(deployment, action) : null;
  }

  async observe(action: Action, operation: Operation): Promise<ProviderObservation> {
    const target = requireTarget(this.targets, action.request.targetId);
    const deployment = await this.read(target);
    if (
      !this.matches(deployment, action, target) ||
      deployment.metadata.uid !== operation.resourceUid ||
      deployment.metadata.generation !== operation.generation
    ) {
      return {
        status: "outcome_unknown",
        operation: null,
        code: "deployment_changed_or_superseded",
      };
    }
    const status = deployment.status;
    if (
      status &&
      status.observedGeneration >= operation.generation &&
      status.conditions.some(
        (condition) =>
          (condition.type === "Progressing" &&
            condition.status === "False" &&
            condition.reason === "ProgressDeadlineExceeded") ||
          (condition.type === "ReplicaFailure" && condition.status === "True"),
      )
    ) {
      return { status: "rollout_failed", operation, code: "rollout_controller_failed" };
    }
    const complete =
      !deployment.spec.paused &&
      deployment.spec.replicas > 0 &&
      status !== undefined &&
      status.observedGeneration >= operation.generation &&
      status.updatedReplicas === deployment.spec.replicas &&
      status.replicas === deployment.spec.replicas &&
      status.availableReplicas >= deployment.spec.replicas &&
      status.unavailableReplicas === 0 &&
      status.conditions.some(
        (condition) => condition.type === "Available" && condition.status === "True",
      );
    return { status: complete ? "rollout_succeeded" : "provider_accepted", operation, code: null };
  }
}
