import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { CerberusError, invariant } from "../core/errors.js";

export const ANCHOR_ABI = [
  "function publisher() view returns (address)",
  "function audits(bytes32 capture) view returns (bytes32)",
  "function commitAudit(bytes32 capture, bytes32 digest)",
  "event AuditCommitted(bytes32 indexed capture, bytes32 digest)",
  "function latestSequence() view returns (uint64)",
  "function latestBatchHash() view returns (bytes32)",
  "function commitments(uint64) view returns (bytes32 root, bytes32 previousBatchHash, bytes32 batchHash, uint32 leafCount, uint64 blockNumber)",
  "function commit(uint64 sequence, bytes32 root, bytes32 previousBatchHash, bytes32 batchHash, uint32 leafCount)",
  "event BatchCommitted(uint64 indexed sequence, bytes32 root, bytes32 previousBatchHash, bytes32 batchHash, uint32 leafCount)",
];

const CompiledContractSchema = z.object({
  abi: z.array(z.json()),
  evm: z.object({
    bytecode: z.object({ object: z.string() }),
    deployedBytecode: z.object({ object: z.string() }),
  }),
});

export async function compileCommitment() {
  const require = createRequire(import.meta.url);
  const compiler: unknown = require("solc");
  invariant(typeof compiler === "object" && compiler !== null, "Solidity compiler is unavailable");
  const compile: unknown = Reflect.get(compiler, "compile");
  invariant(typeof compile === "function", "Solidity compiler has no compile function");
  const source = await readFile(resolve("contracts", "EvidenceAnchor.sol"), "utf8");
  const input = JSON.stringify({
    language: "Solidity",
    sources: { "EvidenceAnchor.sol": { content: source } },
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "cancun",
      outputSelection: {
        "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] },
      },
    },
  });
  const output = z
    .object({
      errors: z.array(z.object({ severity: z.string(), formattedMessage: z.string() })).optional(),
      contracts: z.record(z.string(), z.record(z.string(), CompiledContractSchema)).optional(),
    })
    .parse(JSON.parse(z.string().parse(compile(input))));
  const failures = output.errors?.filter((error) => error.severity === "error") ?? [];
  if (failures.length > 0) {
    throw new CerberusError(
      "contract_compile_failed",
      failures.map((error) => error.formattedMessage).join("\n"),
      500,
    );
  }
  const artifact = output.contracts?.["EvidenceAnchor.sol"]?.["EvidenceAnchor"];
  invariant(artifact !== undefined, "Compiler did not produce the commitment contract");
  return {
    contractName: "EvidenceAnchor",
    compilerVersion: "0.8.30",
    abi: artifact.abi,
    bytecode: `0x${artifact.evm.bytecode.object}`,
    deployedBytecode: `0x${artifact.evm.deployedBytecode.object}`,
  };
}
