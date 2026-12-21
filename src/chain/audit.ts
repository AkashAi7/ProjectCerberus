import { BrowserProvider, Contract, ContractFactory, type Signer } from "ethers";
import { hash, ZERO_HASH } from "../core/crypto.js";
import { invariant } from "../core/errors.js";
import { HashSchema } from "../core/schemas.js";
import { ANCHOR_ABI, compileCommitment } from "./contract.js";

export function captureKey(id: string) {
  return hash("audit-id", id);
}

export async function readAudit(contract: Contract, id: string) {
  return HashSchema.parse(await contract.getFunction("audits").staticCall(captureKey(id)));
}

export async function commitAudit(contract: Contract, signer: Signer, id: string, digest: string) {
  invariant((await readAudit(contract, id)) === ZERO_HASH, "Capture already committed");
  const tx = await contract.connect(signer).getFunction("commitAudit").send(captureKey(id), digest);
  const receipt = await tx.wait(1, 120000);
  invariant(receipt?.status === 1, "Audit transaction not confirmed");
  invariant((await readAudit(contract, id)) === digest, "Audit commitment readback failed");
  return {
    transactionHash: receipt.hash,
    blockNumber: receipt.blockNumber,
    contractAddress: await contract.getAddress(),
  };
}

export async function startAuditChain() {
  const { network } = await import("hardhat");
  const connection = await network.connect("local");
  const provider = new BrowserProvider(connection.provider, undefined, { cacheTimeout: -1 });
  const close = async () => {
    provider.destroy();
    await connection.close();
  };
  try {
    invariant(
      (await provider.getNetwork()).chainId === 31337n,
      "Expected the simulated local chain",
    );
    const signer = await provider.getSigner();
    const { bytecode } = await compileCommitment();
    const factory = new ContractFactory(["constructor(address publisher)"], bytecode, signer);
    const deployment = await factory.deploy(signer.address);
    await deployment.waitForDeployment();
    const contract = new Contract(await deployment.getAddress(), ANCHOR_ABI, provider);
    return {
      commit: (id: string, digest: string) => commitAudit(contract, signer, id, digest),
      read: (id: string) => readAudit(contract, id),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export type AuditChain = Awaited<ReturnType<typeof startAuditChain>>;
