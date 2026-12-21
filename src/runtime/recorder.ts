import { logError } from "../core/errors.js";
import { listen, ProtectedHttpClient } from "../http/common.js";
import { RemoteExecutor } from "../http/executor.js";
import { RemoteObserver, RemoteWitness } from "../http/observer.js";
import { recorderApp } from "../http/recorder.js";
import { Recorder } from "../recorder/recorder.js";
import { OutboxWorker } from "../recorder/worker.js";
import {
  development,
  envCipher,
  envDatabase,
  envEvidenceStore,
  envSigner,
  loadEnvironment,
  policyFile,
  port,
  required,
  targetFile,
  trustFile,
} from "./config.js";
import { fatal, pause, serve } from "./lifecycle.js";

async function main(): Promise<void> {
  loadEnvironment();
  const database = envDatabase("RECORDER_DATABASE_URL");
  try {
    const trust = await trustFile();
    const [signer, policy, targets] = await Promise.all([
      envSigner("recorder", trust),
      policyFile(),
      targetFile(),
    ]);
    const observerClient = new ProtectedHttpClient(
      required("OBSERVER_URL"),
      required("RECORDER_OBSERVER_TOKEN"),
      development(),
    );
    const recorder = new Recorder(
      database,
      envCipher("RECORDER"),
      signer,
      policy,
      targets,
      envEvidenceStore(),
      trust.chain,
      new RemoteWitness(observerClient),
    );
    await recorder.initialize();
    const executor = new RemoteExecutor(
      new ProtectedHttpClient(
        required("EXECUTOR_URL"),
        required("RECORDER_EXECUTOR_TOKEN"),
        development(),
      ),
    );
    const observer = new RemoteObserver(observerClient);
    const worker = new OutboxWorker(recorder, executor, observer, trust);
    const server = await listen(
      recorderApp(recorder, required("GATEWAY_RECORDER_TOKEN"), envCipher("EXPORT")),
      port("RECORDER_PORT", 3101),
      process.env["SERVICE_HOST"] ?? "127.0.0.1",
    );
    await serve(
      "recorder",
      server,
      () => Promise.resolve(),
      async (signal) => {
        while (!signal.aborted) {
          try {
            for (let count = 0; count < 16 && !signal.aborted; count++) {
              if (!(await worker.runOnce())) break;
            }
            await recorder.copyEvidence();
            await recorder.createBatch();
            await recorder.witnessLedger();
          } catch (error) {
            logError("recorder-worker", error);
          }
          await pause(250, signal);
        }
      },
    );
  } finally {
    await database.close();
  }
}

void main().catch((error: unknown) => fatal("recorder", error));
