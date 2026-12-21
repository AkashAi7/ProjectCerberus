export class CerberusError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CerberusError";
  }
}

export function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CerberusError("verification_failed", message, 422);
}

export function logError(service: string, error: unknown, actionId?: string): void {
  const storageCode =
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    /^[A-Z0-9]{5}$/.test(error.code)
      ? error.code
      : undefined;
  console.error(
    JSON.stringify({
      level: "error",
      service,
      actionId,
      code: error instanceof CerberusError ? error.code : "internal_error",
      message: error instanceof CerberusError ? error.message : "Unexpected service failure",
      errorType: error instanceof Error ? error.name : typeof error,
      storageCode,
    }),
  );
}
