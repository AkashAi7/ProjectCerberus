import { Contract, type AbstractProvider } from "ethers";
import { z } from "zod";
import { digest, ZERO_HASH } from "../core/crypto.js";
import { CerberusError, invariant, logError } from "../core/errors.js";
import { HashSchema, type Batch, type Trust } from "../core/schemas.js";
import type { ChainVerification, ChainWitness } from "../verifier/verify.js";
import { ANCHOR_ABI } from "./contract.js";

const CommitmentSchema = z.tuple([HashSchema, HashSchema, HashSchema, z.bigint(), z.bigint()]);

export async function checkContract(provider: AbstractProvider, trust: Trust): Promise<Contract> {
  invariant(trust.chain !== null, "A separately trusted chain deployment is required");
  const network = await provider.getNetwork();
  invariant(network.chainId === BigInt(trust.chain.chainId), "RPC is connected to the wrong chain");
  const code = await provider.getCode(trust.chain.contractAddress);
  invariant(
    code !== "0x" && digest(Buffer.from(code.slice(2), "hex")) === trust.chain.runtimeCodeHash,
    "Trusted immutable contract bytecode does not match",
  );
  return new Contract(trust.chain.contractAddress, ANCHOR_ABI, provider);
}

export class EvmWitness implements ChainWitness {
  constructor(private readonly provider: AbstractProvider) {}

  async verify(batch: Batch, trust: Trust): Promise<ChainVerification> {
    const contract = await checkContract(this.provider, trust);
    invariant(trust.chain !== null, "Missing trusted chain");
    const header = batch.signed.payload;
    const value: unknown = await contract.getFunction("commitments").staticCall(header.sequence);
    const commitment = CommitmentSchema.parse(Array.from(z.array(z.unknown()).parse(value)));
    if (commitment[0] === ZERO_HASH) return { status: "pending", blockNumber: null };
    invariant(commitment[0] === header.merkleRoot, "On-chain root differs from exported evidence");
    invariant(commitment[1] === header.previousBatchHash, "On-chain previous batch link differs");
    invariant(commitment[2] === batch.batchHash, "On-chain batch hash differs");
    invariant(commitment[3] === BigInt(header.leafCount), "On-chain leaf count differs");
    const blockNumber = Number(commitment[4]);
    invariant(
      Number.isSafeInteger(blockNumber) && blockNumber >= trust.chain.deploymentBlock,
      "Invalid commitment block",
    );
    if (header.sequence > 1) {
      const previousValue: unknown = await contract
        .getFunction("commitments")
        .staticCall(header.sequence - 1);
      const previous = CommitmentSchema.parse(
        Array.from(z.array(z.unknown()).parse(previousValue)),
      );
      invariant(
        previous[2] === header.previousBatchHash,
        "Previous chain commitment is missing or inconsistent",
      );
    }
    const latest = await this.provider.getBlock("latest");
    invariant(latest !== null, "Latest chain block is unavailable");
    let finalized;
    try {
      finalized = await this.provider.getBlock("finalized");
    } catch (error) {
      logError(
        "chain-finality",
        new CerberusError(
          "finality_unavailable",
          "RPC does not provide reliable finalized-block evidence",
          503,
          { cause: error },
        ),
      );
      return { status: "included", blockNumber };
    }
    if (
      finalized === null ||
      finalized.number < blockNumber ||
      latest.number - blockNumber + 1 < trust.chain.minimumConfirmations
    ) {
      return { status: "included", blockNumber };
    }
    const finalizedValue: unknown = await contract
      .getFunction("commitments")
      .staticCall(header.sequence, {
        blockTag: finalized.number,
      });
    const finalizedCommitment = CommitmentSchema.parse(
      Array.from(z.array(z.unknown()).parse(finalizedValue)),
    );
    invariant(
      finalizedCommitment[0] === commitment[0] && finalizedCommitment[2] === commitment[2],
      "Commitment is absent from finalized chain state",
    );
    return { status: "finalized", blockNumber };
  }
}
