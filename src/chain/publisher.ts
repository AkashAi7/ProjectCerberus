import {
  Contract,
  Transaction,
  keccak256,
  type AbstractProvider,
  type Signer as EthereumSigner,
} from "ethers";
import { z } from "zod";
import { CerberusError, invariant, logError } from "../core/errors.js";
import { hash, verifySignature } from "../core/crypto.js";
import { AnchorSchema, BatchSchema, type Anchor, type Trust } from "../core/schemas.js";
import type { Database } from "../infra/database.js";
import { ANCHOR_ABI } from "./contract.js";
import { EvmWitness, checkContract } from "./witness.js";

export class AnchorPublisher {
  constructor(
    private readonly database: Database,
    private readonly provider: AbstractProvider,
    private readonly signer: EthereumSigner,
    private readonly trust: Trust,
  ) {}

  async publishOnce(): Promise<boolean> {
    invariant(this.trust.chain !== null, "Trusted chain configuration is required");
    const chain = this.trust.chain;
    const row = (
      await this.database.query(
        `SELECT * FROM batches WHERE anchor IS NULL OR anchor->>'status' <> 'finalized'
         ORDER BY sequence LIMIT 1`,
      )
    )[0];
    if (!row) return false;
    const batch = BatchSchema.parse(row.payload);
    const header = batch.signed.payload;
    let anchor: Anchor =
      row.anchor === null
        ? {
            chainId: chain.chainId,
            contractAddress: chain.contractAddress,
            transactionHash: null,
            status: "pending",
            blockNumber: null,
            blockHash: null,
          }
        : AnchorSchema.parse(row.anchor);
    if (row.anchor === null) {
      await this.database.query("UPDATE batches SET anchor = $2 WHERE sequence = $1", [
        header.sequence,
        JSON.stringify(anchor),
      ]);
    }
    try {
      verifySignature(
        "batch",
        batch.signed,
        this.trust,
        "recorder",
        header.recorderIdentity,
        header.createdAt,
      );
      invariant(hash("batch", header) === batch.batchHash, "Publisher batch hash mismatch");
      invariant(
        anchor.chainId === chain.chainId &&
          anchor.contractAddress.toLowerCase() === chain.contractAddress.toLowerCase(),
        "Pending anchor belongs to a different trusted chain deployment",
      );
      const checked = await checkContract(this.provider, this.trust);
      const publisher: unknown = await checked.getFunction("publisher").staticCall();
      invariant(
        z.string().parse(publisher).toLowerCase() ===
          (await this.signer.getAddress()).toLowerCase(),
        "Wallet is not the contract's authorized publisher",
      );
      const witness = await new EvmWitness(this.provider).verify(batch, this.trust);
      anchor = {
        chainId: chain.chainId,
        contractAddress: chain.contractAddress,
        transactionHash: anchor.transactionHash,
        status: witness.status === "pending" ? "pending" : witness.status,
        blockNumber: witness.blockNumber,
        blockHash:
          witness.blockNumber === null
            ? null
            : ((await this.provider.getBlock(witness.blockNumber))?.hash ?? null),
      };
      if (witness.status === "included" || witness.status === "finalized") {
        await this.database.query(
          "UPDATE batches SET anchor = $2, anchor_error = NULL WHERE sequence = $1",
          [header.sequence, JSON.stringify(anchor)],
        );
        return true;
      }
      const contract = new Contract(chain.contractAddress, ANCHOR_ABI, this.signer);
      const data = contract.interface.encodeFunctionData("commit", [
        header.sequence,
        header.merkleRoot,
        header.previousBatchHash,
        batch.batchHash,
        header.leafCount,
      ]);
      const prepared = await this.database.transaction(async (connection) => {
        await connection.query("SELECT sequence FROM batches WHERE sequence = $1 FOR UPDATE", [
          header.sequence,
        ]);
        const existing = (
          await connection.query("SELECT * FROM anchor_transactions WHERE batch_sequence = $1", [
            header.sequence,
          ])
        )[0];
        if (existing) {
          return {
            raw: z.string().parse(existing.signed_transaction),
            transactionHash: z.string().parse(existing.transaction_hash),
          };
        }
        const request = await this.signer.populateTransaction({
          to: chain.contractAddress,
          data,
          value: 0n,
          chainId: BigInt(chain.chainId),
        });
        const raw = await this.signer.signTransaction(request);
        const transactionHash = keccak256(raw);
        await connection.query(
          "INSERT INTO anchor_transactions(batch_sequence, signed_transaction, transaction_hash) VALUES ($1, $2, $3)",
          [header.sequence, raw, transactionHash],
        );
        anchor = { ...anchor, transactionHash };
        await connection.query("UPDATE batches SET anchor = $2 WHERE sequence = $1", [
          header.sequence,
          JSON.stringify(anchor),
        ]);
        return { raw, transactionHash };
      });
      const transaction = Transaction.from(prepared.raw);
      invariant(
        transaction.hash === prepared.transactionHash &&
          transaction.chainId === BigInt(chain.chainId) &&
          transaction.to?.toLowerCase() === chain.contractAddress.toLowerCase() &&
          transaction.from?.toLowerCase() === (await this.signer.getAddress()).toLowerCase() &&
          transaction.data === data &&
          transaction.value === 0n,
        "Persisted anchor transaction does not match the exact batch",
      );
      const mined = await this.provider.getTransactionReceipt(prepared.transactionHash);
      if (mined?.status === 0) {
        throw new CerberusError(
          "anchor_transaction_reverted",
          "Anchor transaction reverted; operator resolution is required",
          503,
        );
      }
      const known = await this.provider.getTransaction(prepared.transactionHash);
      if (known === null) await this.provider.broadcastTransaction(prepared.raw);
      anchor = { ...anchor, status: "submitted", transactionHash: prepared.transactionHash };
      await this.database.query(
        "UPDATE batches SET anchor = $2, anchor_error = NULL WHERE sequence = $1",
        [header.sequence, JSON.stringify(anchor)],
      );
      return true;
    } catch (error) {
      logError("anchor-publisher", error);
      const code = error instanceof CerberusError ? error.code : "blockchain_unavailable";
      await this.database.query("UPDATE batches SET anchor_error = $2 WHERE sequence = $1", [
        header.sequence,
        code,
      ]);
      throw error;
    }
  }
}
