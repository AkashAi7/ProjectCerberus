import { JwtAuthenticator } from "../gateway/auth.js";
import { gatewayApp } from "../gateway/mcp.js";
import { listen, ProtectedHttpClient } from "../http/common.js";
import { RemoteRecorder } from "../http/recorder.js";
import { development, loadEnvironment, port, required } from "./config.js";
import { fatal, serve } from "./lifecycle.js";

async function main(): Promise<void> {
  loadEnvironment();
  const authenticator = new JwtAuthenticator(
    required("JWT_ISSUER"),
    required("JWT_AUDIENCE"),
    required("JWT_JWKS_URL"),
    development(),
  );
  const recorder = new RemoteRecorder(
    new ProtectedHttpClient(
      required("RECORDER_URL"),
      required("GATEWAY_RECORDER_TOKEN"),
      development(),
    ),
  );
  const host = process.env["SERVICE_HOST"] ?? "127.0.0.1";
  const app = gatewayApp(authenticator, recorder, {
    host,
    allowedHosts: required("GATEWAY_ALLOWED_HOSTS").split(","),
    allowedOrigins: (process.env["GATEWAY_ALLOWED_ORIGINS"] ?? "").split(",").filter(Boolean),
  });
  const server = await listen(app, port("GATEWAY_PORT", 3100), host);
  await serve("gateway", server, () => Promise.resolve());
}

void main().catch((error: unknown) => fatal("gateway", error));
