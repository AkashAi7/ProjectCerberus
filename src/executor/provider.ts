import { CerberusError } from "../core/errors.js";
import type { Action, Operation, Observation } from "../core/schemas.js";

export interface ProviderObservation {
  status: Observation["payload"]["status"];
  operation: Operation | null;
  code: string | null;
}

export interface DeploymentProvider {
  dispatch(action: Action): Promise<Operation>;
  reconcile(action: Action): Promise<Operation | null>;
  observe(action: Action, operation: Operation): Promise<ProviderObservation>;
}

export class ProviderRejected extends CerberusError {
  constructor(code: string, message: string) {
    super(code, message, 422);
    this.name = "ProviderRejected";
  }
}

export class ProviderUncertain extends CerberusError {
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(code, message, 503, options);
    this.name = "ProviderUncertain";
  }
}
