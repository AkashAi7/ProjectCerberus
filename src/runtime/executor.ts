import { ProtectedExecutor } from "../executor/executor.js";
import { listen } from "../http/common.js";
import { executorApp } from "../http/executor.js";
import {
  envCipher,
  envDatabase,
  envProvider,
  envSigner,
  loadEnvironment,
  port,
  required,
  targetFile,
  trustFile,
} from "./config.js";
import { fatal, serve } from "./lifecycle.js";

async function main(): Promise<void> {
  loadEnvironment();
  const database = envDatabase("EXECUTOR_DATABASE_URL");
  try {
    const trust = await trustFile();
    const [signer, targets, provider] = await Promise.all([
      envSigner("executor", trust),
      targetFile(),
      envProvider("KUBERNETES_WRITE_TOKEN_FILE"),
    ]);
    const executor = new ProtectedExecutor(
      database,
      envCipher("EXECUTOR"),
      signer,
      trust,
      targets,
      provider,
    );
    await executor.initialize();
    const app = executorApp(executor, database, required("RECORDER_EXECUTOR_TOKEN"));
    const server = await listen(
      app,
      port("EXECUTOR_PORT", 3102),
      process.env["SERVICE_HOST"] ?? "127.0.0.1",
    );
    await serve("executor", server, () => Promise.resolve());
  } finally {
    await database.close();
  }
}

void main().catch((error: unknown) => fatal("executor", error));
