import { digest } from "./crypto.js";
import { invariant } from "./errors.js";
import { HashSchema, type Proof } from "./schemas.js";

function bytes(value: string): Buffer {
  return Buffer.from(HashSchema.parse(value).slice(2), "hex");
}

function leaf(value: string): string {
  return digest(Buffer.concat([Buffer.from([0]), bytes(value)]));
}

function parent(left: string, right: string): string {
  return digest(Buffer.concat([Buffer.from([1]), bytes(left), bytes(right)]));
}

export function buildMerkle(eventHashes: readonly string[]): { root: string; proofs: Proof[] } {
  invariant(eventHashes.length > 0 && eventHashes.length <= 4096, "Invalid Merkle batch size");
  const levels: string[][] = [eventHashes.map(leaf)];
  while (levels[levels.length - 1]!.length > 1) {
    const current = levels[levels.length - 1]!;
    const next: string[] = [];
    for (let index = 0; index < current.length; index += 2) {
      next.push(parent(current[index]!, current[index + 1] ?? current[index]!));
    }
    levels.push(next);
  }
  const proofs = eventHashes.map((eventHash, leafIndex) => {
    let position = leafIndex;
    const siblings: string[] = [];
    for (const level of levels.slice(0, -1)) {
      siblings.push(level[position ^ 1] ?? level[position]!);
      position = Math.floor(position / 2);
    }
    return { eventHash, leafIndex, siblings };
  });
  return { root: levels[levels.length - 1]![0]!, proofs };
}

export function verifyProof(root: string, leafCount: number, proof: Proof): void {
  invariant(
    Number.isSafeInteger(leafCount) &&
      leafCount > 0 &&
      leafCount <= 4096 &&
      proof.leafIndex >= 0 &&
      proof.leafIndex < leafCount,
    "Invalid Merkle leaf position",
  );
  let node = leaf(proof.eventHash);
  let position = proof.leafIndex;
  let width = leafCount;
  let depth = 0;
  while (width > 1) {
    const sibling = proof.siblings[depth++];
    invariant(sibling !== undefined, "Truncated Merkle proof");
    if ((position ^ 1) >= width) invariant(sibling === node, "Invalid duplicated Merkle leaf");
    node = position % 2 === 0 ? parent(node, sibling) : parent(sibling, node);
    position = Math.floor(position / 2);
    width = Math.ceil(width / 2);
  }
  invariant(depth === proof.siblings.length, "Overlong Merkle proof");
  invariant(node === root, "Merkle inclusion proof does not match the committed root");
}
