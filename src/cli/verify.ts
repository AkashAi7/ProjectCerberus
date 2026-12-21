import { readFile, stat } from "node:fs/promises";
import { parseArgs } from "node:util";
import { JsonRpcProvider } from "ethers";
import { z } from "zod";
import { EvidenceCipher, EnvelopeSchema } from "../core/crypto.js";
import { CerberusError, invariant } from "../core/errors.js";
import { EvmWitness } from "../chain/witness.js";
import { verifyEvidence, verifyLedger } from "../verifier/verify.js";
import { required } from "../runtime/config.js";
import { fatal } from "../runtime/lifecycle.js";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      bundle: { type: "string", multiple: true },
      trust: { type: "string" },
      checkpoint: { type: "string" },
      rpc: { type: "string" },
      "require-finalized": { type: "boolean", default: false },
      "require-independent-observer": { type: "boolean", default: false },
      "require-witness": { type: "boolean", default: false },
      "require-countersignature": { type: "boolean", default: false },
      "allow-development-rpc": { type: "boolean", default: false },
    },
  });
  if (!values.bundle?.length || !values.trust) {
    throw new CerberusError(
      "usage",
      "Usage: npm run verify -- --bundle <encrypted export> [--bundle <export> ...] --trust <trusted public keys> [--checkpoint <signed ledger checkpoint>] [--require-independent-observer] [--require-witness] [--rpc <HTTPS URL> --require-finalized]",
      400,
    );
  }
  invariant(values.bundle.length <= 4096, "Too many evidence exports");
  for (const path of values.bundle) {
    invariant((await stat(path)).size <= 64 * 1024 * 1024, "Evidence export exceeds size limit");
  }
  invariant((await stat(values.trust)).size <= 1024 * 1024, "Trust registry exceeds size limit");
  if (values.checkpoint)
    invariant((await stat(values.checkpoint)).size <= 64 * 1024, "Checkpoint exceeds size limit");
  const trust: unknown = JSON.parse(await readFile(values.trust, "utf8"));
  const key = z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/)
    .parse(required("CERBERUS_EXPORT_KEY"));
  let provider: JsonRpcProvider | undefined;
  try {
    if (values.rpc) {
      const url = new URL(values.rpc);
      invariant(
        url.protocol === "https:" ||
          (values["allow-development-rpc"] &&
            url.protocol === "http:" &&
            ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)),
        "RPC requires HTTPS; only explicitly enabled loopback development RPC is allowed",
      );
      provider = new JsonRpcProvider(values.rpc);
    }
    const results = [];
    for (const path of values.bundle) {
      const envelope = EnvelopeSchema.parse(JSON.parse(await readFile(path, "utf8")));
      const bundle = new EvidenceCipher(envelope.keyId, Buffer.from(key, "hex")).open(
        envelope,
        "export",
      );
      results.push(
        await verifyEvidence(bundle, trust, {
          requireFinalized: values["require-finalized"],
          requireIndependentObserver: values["require-independent-observer"],
          ...(provider ? { chainWitness: new EvmWitness(provider) } : {}),
        }),
      );
    }
    const ledger = values.checkpoint
      ? verifyLedger(results, JSON.parse(await readFile(values.checkpoint, "utf8")), trust, {
          requireWitness: values["require-witness"],
        })
      : null;
    if (values["require-countersignature"] || values["require-witness"])
      invariant(ledger?.witness, "A signed checkpoint and witness countersignature are required");
    console.log(
      JSON.stringify(
        results.length === 1 && ledger === null ? results[0] : { results, ledger },
        null,
        2,
      ),
    );
  } finally {
    provider?.destroy();
  }
}

void main().catch((error: unknown) => fatal("verifier", error));
