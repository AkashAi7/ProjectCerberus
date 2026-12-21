import { createHash, timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from "express";
import { z } from "zod";
import { CerberusError, invariant, logError } from "../core/errors.js";

export function jsonApp(): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "1mb" }));
  app.use((_request, response, next) => {
    response.setHeader("Cache-Control", "no-store");
    next();
  });
  return app;
}

export function serviceAuthentication(token: string): RequestHandler {
  invariant(token.length >= 32, "Internal service token must contain at least 32 characters");
  const expected = createHash("sha256").update(`Bearer ${token}`).digest();
  return (request, _response, next) => {
    const supplied = createHash("sha256")
      .update(request.header("Authorization") ?? "")
      .digest();
    if (!timingSafeEqual(expected, supplied)) {
      next(
        new CerberusError(
          "service_authentication_required",
          "Protected service authentication failed",
          401,
        ),
      );
      return;
    }
    next();
  };
}

export function errorHandler(service: string): ErrorRequestHandler {
  return (error: unknown, _request, response, _next) => {
    logError(service, error);
    if (response.headersSent) {
      response.end();
      return;
    }
    const validation = error instanceof z.ZodError;
    response.status(error instanceof CerberusError ? error.status : validation ? 400 : 503).json({
      error: {
        code:
          error instanceof CerberusError
            ? error.code
            : validation
              ? "invalid_request"
              : "service_unavailable",
        message:
          error instanceof CerberusError
            ? error.message
            : validation
              ? "Request does not match the versioned schema"
              : "Protected service is unavailable; no successful outcome is implied",
      },
    });
  };
}

export interface RunningServer {
  url: string;
  server: Server;
  close(): Promise<void>;
}

export async function listen(app: Express, port = 0, host = "127.0.0.1"): Promise<RunningServer> {
  const server = await new Promise<Server>((resolve, reject) => {
    const pending = app.listen(port, host);
    pending.once("listening", () => resolve(pending));
    pending.once("error", reject);
  });
  const address = server.address();
  invariant(
    address !== null && typeof address !== "string",
    "Server did not acquire a TCP address",
  );
  return {
    url: `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${address.port}`,
    server,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeIdleConnections();
      }),
  };
}

const ErrorBodySchema = z.object({
  error: z.object({ code: z.string().min(1), message: z.string().min(1) }),
});

export class ProtectedHttpClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    development = false,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    invariant(
      development || new URL(baseUrl).protocol === "https:",
      "Protected RPC requires HTTPS",
    );
  }

  async post(path: string, body: unknown): Promise<unknown> {
    const response = await this.fetcher(new URL(path, this.baseUrl), {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
      redirect: "error",
    });
    const text = await response.text();
    if (text.length > 64 * 1024 * 1024) {
      throw new CerberusError(
        "response_too_large",
        "Protected service response exceeds the limit",
        503,
      );
    }
    const value: unknown = JSON.parse(text);
    if (!response.ok) {
      const error = ErrorBodySchema.parse(value).error;
      throw new CerberusError(error.code, error.message, response.status);
    }
    return value;
  }
}
