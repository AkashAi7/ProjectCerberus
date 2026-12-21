import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { z } from "zod";
import { CerberusError, logError } from "../core/errors.js";
import { canonical } from "../core/crypto.js";
import {
  AgentClaimSchema,
  DeploymentRequestSchema,
  DeploymentScopeSchema,
  type Actor,
} from "../core/schemas.js";
import type { RecorderClient } from "../http/recorder.js";
import { errorHandler } from "../http/common.js";
import type { Authenticator } from "./auth.js";
import { statelessTransport } from "./transport.js";

function toolResult(value: unknown, isError = false) {
  return { content: [{ type: "text" as const, text: canonical(value) }], isError };
}

async function tool(work: () => Promise<unknown>) {
  try {
    return toolResult(await work());
  } catch (error) {
    logError("gateway-tool", error);
    return toolResult(
      {
        error: {
          code: error instanceof CerberusError ? error.code : "protected_service_unavailable",
          message:
            error instanceof CerberusError
              ? error.message
              : "Protected operation failed; do not infer deployment success",
        },
      },
      true,
    );
  }
}

function mcpServer(recorder: RecorderClient, actor: Actor): McpServer {
  const server = new McpServer({ name: "cerberus-protected-deployment", version: "0.1.0" });
  server.registerTool(
    "preview_deployment",
    {
      description:
        "Check target permissions and configured blast radius without deploying. This is a preview, not an authorization or proof of actual impact.",
      inputSchema: DeploymentScopeSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (input) => tool(() => recorder.preview(actor, input)),
  );
  server.registerTool(
    "deploy_staging",
    {
      description:
        "Authorize and enqueue an immutable artifact for an allowlisted staging target. An authorized response is not rollout success; poll get_deployment. Reuse the same idempotency key only for the exact same parameters.",
      inputSchema: DeploymentRequestSchema,
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (input) => {
      try {
        const result = await recorder.submit(actor, DeploymentRequestSchema.parse(input));
        return toolResult(result, result.state === "rejected");
      } catch (error) {
        return tool(() => Promise.reject(error));
      }
    },
  );
  server.registerTool(
    "report_deployment_claim",
    {
      description:
        "Record one statement about this action. Use pending before confirmation, null for unreported target or digest. A statement cannot replace a previous one or change the outcome.",
      inputSchema: AgentClaimSchema,
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input) => tool(() => recorder.reportClaim(actor, input)),
  );
  server.registerTool(
    "get_deployment",
    {
      description:
        "Read the authoritative action state and evidence timeline, including pending evidence and manual-resolution flags. Requires evidence:read.",
      inputSchema: z.object({ actionId: z.uuid() }).strict(),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (input) => tool(() => recorder.get(actor, input.actionId)),
  );
  server.registerTool(
    "export_evidence",
    {
      description:
        "Export encrypted independently verifiable evidence. Use the separate auditor key and trusted public keys with the verifier CLI; exported metadata alone does not prove chain finality.",
      inputSchema: z.object({ actionId: z.uuid() }).strict(),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (input) => tool(() => recorder.export(actor, input.actionId)),
  );
  server.registerTool(
    "ledger_checkpoint",
    {
      description:
        "Return the recorder-signed head of this principal's action ledger and available witness countersignature. Auditors check completeness up to this head and verify operator separation against trusted keys. Requires evidence:read.",
      inputSchema: z.object({}).strict(),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    () => tool(() => recorder.checkpoint(actor)),
  );
  return server;
}

export function gatewayApp(
  authenticator: Authenticator,
  recorder: RecorderClient,
  options: { host?: string; allowedHosts?: string[]; allowedOrigins?: string[] } = {},
) {
  const app = createMcpExpressApp({
    host: options.host ?? "127.0.0.1",
    ...(options.allowedHosts === undefined ? {} : { allowedHosts: options.allowedHosts }),
  });
  app.disable("x-powered-by");
  app.get("/healthz", (_request, response) => response.json({ ready: true }));
  app.post("/mcp", async (request, response) => {
    const origin = request.header("Origin");
    if (origin !== undefined && !(options.allowedOrigins ?? []).includes(origin)) {
      throw new CerberusError("origin_not_allowed", "MCP request origin is not allowlisted", 403);
    }
    response.setHeader("Cache-Control", "no-store");
    const actor = await authenticator.authenticate(request.header("Authorization"));
    const server = mcpServer(recorder, actor);
    const transport = new StreamableHTTPServerTransport({
      enableJsonResponse: true,
    });
    response.on("close", () => {
      void Promise.all([transport.close(), server.close()]).catch((error: unknown) =>
        logError("gateway-transport-close", error),
      );
    });
    await server.connect(statelessTransport(transport));
    await transport.handleRequest(request, response, request.body);
  });
  app.get("/mcp", (_request, response) =>
    response.status(405).json({ error: "Use stateless Streamable HTTP POST" }),
  );
  app.delete("/mcp", (_request, response) =>
    response.status(405).json({ error: "There is no mutable MCP session" }),
  );
  app.use(errorHandler("gateway-http"));
  return app;
}
