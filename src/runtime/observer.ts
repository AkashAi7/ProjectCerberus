import { listen } from "../http/common.js";
import { observerApp } from "../http/observer.js";
import { IndependentObserver } from "../observer/observer.js";
import { FileWitnessStore, LedgerWitnessService } from "../observer/witness.js";
import {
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
  const trust = await trustFile();
  const [signer, targets, provider] = await Promise.all([
    envSigner("observer", trust),
    targetFile(),
    envProvider("KUBERNETES_OBSERVER_TOKEN_FILE"),
  ]);
  const observer = new IndependentObserver(provider, signer, trust, targets);
  const witness = new LedgerWitnessService(
    signer,
    trust,
    await FileWitnessStore.open(required("WITNESS_STORE_FILE")),
  );
  const server = await listen(
    observerApp(observer, required("RECORDER_OBSERVER_TOKEN"), witness),
    port("OBSERVER_PORT", 3103),
    process.env["SERVICE_HOST"] ?? "127.0.0.1",
  );
  await serve("observer", server, () => Promise.resolve());
}

void main().catch((error: unknown) => fatal("observer", error));
