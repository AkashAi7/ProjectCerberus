import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compileCommitment } from "../chain/contract.js";
import { fatal } from "../runtime/lifecycle.js";

async function main(): Promise<void> {
  const artifact = await compileCommitment();
  await mkdir("artifacts", { recursive: true });
  await writeFile(
    join("artifacts", "EvidenceAnchor.json"),
    JSON.stringify(artifact, null, 2),
    "utf8",
  );
  console.log("Compiled EvidenceAnchor with Solidity 0.8.30");
}

void main().catch((error: unknown) => fatal("contract-compiler", error));
