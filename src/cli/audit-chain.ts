import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { JsonRpcProvider, Wallet } from "ethers";
import { z } from "zod";
import { captureKey, commitAudit, readAudit } from "../chain/audit.js";
import { checkContract } from "../chain/witness.js";
import { ZERO_HASH } from "../core/crypto.js";
import { invariant } from "../core/errors.js";
import { AuditArchive } from "../development/audit.js";
import { loadEnvironment, required, trustFile } from "../runtime/config.js";
import { fatal } from "../runtime/lifecycle.js";

async function main() {
  loadEnvironment();
  const { values } = parseArgs({
    options: {
      archive: { type: "string" },
      references: { type: "string" },
      run: { type: "string" },
      id: { type: "string" },
      publish: { type: "boolean" },
    },
  });
  const id = z.uuid().parse(values.id);
  const archive = new AuditArchive(
    resolve(z.string().min(1).parse(values.archive)),
    undefined,
    values.references ?? process.env.CERBERUS_AUDIT_REFERENCES,
  );
  const { audit } = await archive.check(resolve(z.string().min(1).parse(values.run)), id);
  const trust = await trustFile();
  invariant(
    trust.chain && [11155111, 84532, 421614].includes(trust.chain.chainId),
    "Trusted testnet deployment required",
  );
  const rpc = required("ETHEREUM_RPC_URL");
  invariant(new URL(rpc).protocol === "https:", "Testnet RPC requires HTTPS");
  const provider = new JsonRpcProvider(rpc);
  try {
    const contract = await checkContract(provider, trust);
    const value = await readAudit(contract, id);
    let receipt;
    if (value === ZERO_HASH && values.publish) {
      invariant(
        process.env["CONFIRM_TESTNET_PUBLICATION"] === "true",
        "Explicit testnet publication approval required",
      );
      const signer = new Wallet(required("ANCHOR_PRIVATE_KEY"), provider);
      invariant(
        (await contract.getFunction("publisher").staticCall()) === signer.address,
        "Wrong audit publisher",
      );
      receipt = await commitAudit(contract, signer, id, audit.digest);
    } else {
      invariant(value !== ZERO_HASH, "No commitment for this capture");
      invariant(value === audit.digest, "Capture differs from testnet commitment");
    }
    console.log(
      JSON.stringify({
        chainId: trust.chain.chainId,
        contractAddress: trust.chain.contractAddress,
        capture: captureKey(id),
        digest: audit.digest,
        status: "included",
        receipt,
      }),
    );
  } finally {
    provider.destroy();
  }
}

void main().catch((error: unknown) => fatal("audit-chain", error));
