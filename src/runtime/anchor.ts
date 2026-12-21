import { JsonRpcProvider, Wallet } from "ethers";
import { AnchorPublisher } from "../chain/publisher.js";
import { logError, invariant } from "../core/errors.js";
import { envDatabase, loadEnvironment, required, trustFile } from "./config.js";
import { fatal, pause } from "./lifecycle.js";

async function main(): Promise<void> {
  loadEnvironment();
  const database = envDatabase("ANCHOR_DATABASE_URL");
  const rpc = required("ETHEREUM_RPC_URL");
  invariant(new URL(rpc).protocol === "https:", "Testnet anchoring requires HTTPS RPC");
  const provider = new JsonRpcProvider(rpc);
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const trust = await trustFile();
    const signer = new Wallet(required("ANCHOR_PRIVATE_KEY"), provider);
    const publisher = new AnchorPublisher(database, provider, signer, trust);
    console.log(JSON.stringify({ service: "anchor", ready: true, settlement: "asynchronous" }));
    while (!abort.signal.aborted) {
      try {
        await publisher.publishOnce();
      } catch (error) {
        logError("anchor-worker", error);
      }
      await pause(5000, abort.signal);
    }
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    provider.destroy();
    await database.close();
  }
}

void main().catch((error: unknown) => fatal("anchor", error));
