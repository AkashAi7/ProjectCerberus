import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { logError } from "../core/errors.js";
import type { Action, Operation } from "../core/schemas.js";
import type { ProviderObservation } from "../executor/provider.js";

// The probe receives only the path, not the expected answer or the executor's in-memory data.
const probe = `
const bytes = require('node:fs').readFileSync(process.argv[1]);
process.stdout.write('sha256:' + require('node:crypto').createHash('sha256').update(bytes).digest('hex'));
`;

export class FileObserver {
  private readonly path: string;

  constructor(directory: string) {
    this.path = resolve(directory, "release.json");
  }

  async observe(action: Action, operation: Operation): Promise<ProviderObservation> {
    let observed;
    try {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ["--permission", `--allow-fs-read=${this.path}`, "-e", probe, this.path],
        { env: {}, timeout: 10000, windowsHide: true },
      );
      observed = stdout;
    } catch (error) {
      logError("release-probe", error, action.actionId);
      return { status: "outcome_unknown", operation, code: "release_readback_unavailable" };
    }
    const matches =
      action.request.targetId === "local-staging" &&
      operation.operationId === `local:${action.actionId}` &&
      operation.resourceUid === action.request.idempotencyKey &&
      operation.generation === 1 &&
      operation.artifactDigest === action.request.artifactDigest &&
      observed === action.request.artifactDigest;
    return matches
      ? { status: "rollout_succeeded", operation, code: null }
      : { status: "rollout_failed", operation, code: "release_readback_failed" };
  }
}
