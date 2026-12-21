import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import { CerberusError, invariant } from "../core/errors.js";
import { ActorSchema, type Actor } from "../core/schemas.js";

export interface Authenticator {
  authenticate(authorizationHeader: string | undefined): Promise<Actor>;
}

export class JwtAuthenticator implements Authenticator {
  private readonly jwks;

  constructor(
    private readonly issuer: string,
    private readonly audience: string,
    jwksUrl: string,
    development = false,
  ) {
    invariant(development || new URL(jwksUrl).protocol === "https:", "JWKS requires HTTPS");
    invariant(development || new URL(issuer).protocol === "https:", "JWT issuer requires HTTPS");
    this.jwks = createRemoteJWKSet(new URL(jwksUrl), {
      timeoutDuration: 5000,
      cooldownDuration: 30000,
    });
  }

  async authenticate(header: string | undefined): Promise<Actor> {
    if (!header?.startsWith("Bearer ") || header.length > 16384) {
      throw new CerberusError("authentication_required", "A signed bearer token is required", 401);
    }
    try {
      const { payload } = await jwtVerify(header.slice(7), this.jwks, {
        issuer: this.issuer,
        audience: this.audience,
        algorithms: ["EdDSA", "RS256", "ES256"],
        requiredClaims: ["sub", "tid", "exp", "iat"],
        maxTokenAge: "1h",
        clockTolerance: 5,
      });
      const claims = z
        .object({
          sub: z.string().min(1).max(256),
          tid: z.string().min(1).max(256),
          scope: z.string().max(8192).default(""),
          azp: z.string().max(256).optional(),
        })
        .parse(payload);
      return ActorSchema.parse({
        principal: {
          tenantId: claims.tid,
          subject: claims.sub,
          delegationRef: claims.azp ? `${this.issuer}#${claims.azp}` : null,
        },
        scopes: [...new Set(claims.scope.split(" ").filter(Boolean))].sort(),
      });
    } catch (error) {
      throw new CerberusError("invalid_token", "Bearer token verification failed", 401, {
        cause: error,
      });
    }
  }
}
