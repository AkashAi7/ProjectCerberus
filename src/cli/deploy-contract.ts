import { ContractFactory, JsonRpcProvider, Wallet } from "ethers";
import { compileCommitment } from "../chain/contract.js";
import { digest } from "../core/crypto.js";
import { invariant } from "../core/errors.js";
import { loadEnvironment, required } from "../runtime/config.js";
import { fatal } from "../runtime/lifecycle.js";

async function main(): Promise<void> {
  loadEnvironment();
  invariant(
    process.env["CONFIRM_TESTNET_DEPLOYMENT"] === "true",
    "Set CONFIRM_TESTNET_DEPLOYMENT=true only after reviewing the target chain and publisher wallet",
  );
  const chainId = Number(required("ETHEREUM_CHAIN_ID"));
  invariant(
    [11155111, 84532, 421614].includes(chainId),
    "Only Sepolia, Base Sepolia, and Arbitrum Sepolia are enabled for this MVP",
  );
  const rpc = required("ETHEREUM_RPC_URL");
  invariant(new URL(rpc).protocol === "https:", "Testnet RPC requires HTTPS");
  const provider = new JsonRpcProvider(rpc);
  try {
    invariant(
      (await provider.getNetwork()).chainId === BigInt(chainId),
      "RPC chain does not match the selected testnet",
    );
    const signer = new Wallet(required("ANCHOR_PRIVATE_KEY"), provider);
    const artifact = await compileCommitment();
    const factory = new ContractFactory(JSON.stringify(artifact.abi), artifact.bytecode, signer);
    const contract = await factory.deploy(await signer.getAddress());
    await contract.waitForDeployment();
    const receipt = await contract.deploymentTransaction()?.wait();
    invariant(
      receipt !== null && receipt !== undefined && receipt.status === 1,
      "Deployment is not confirmed",
    );
    const address = await contract.getAddress();
    console.log(
      JSON.stringify(
        {
          chainId,
          contractAddress: address,
          deploymentBlock: receipt.blockNumber,
          runtimeCodeHash: digest(Buffer.from((await provider.getCode(address)).slice(2), "hex")),
          minimumConfirmations: 12,
        },
        null,
        2,
      ),
    );
  } finally {
    provider.destroy();
  }
}

void main().catch((error: unknown) => fatal("contract-deployment", error));
