import { z } from "zod";
import type { Signed, Signer } from "../core/crypto.js";
import { canonical, verifySignature } from "../core/crypto.js";
import { CerberusError, invariant } from "../core/errors.js";
import type { Trust } from "../core/schemas.js";

const VaultResponseSchema = z.object({ data: z.object({ signature: z.string() }) });

export class VaultSigner implements Signer {
  constructor(
    readonly keyId: string,
    readonly identity: string,
    private readonly url: string,
    private readonly token: string,
    private readonly transitKey: string,
    private readonly keyVersion: number,
    private readonly trust: Trust,
    private readonly role: Trust["keys"][number]["role"],
  ) {
    invariant(new URL(url).protocol === "https:", "Vault requires HTTPS");
    invariant(/^[a-zA-Z0-9_-]+$/.test(transitKey), "Invalid Vault transit key name");
  }

  async sign<T>(domain: string, payload: T): Promise<Signed<T>> {
    const response = await fetch(new URL(`/v1/transit/sign/${this.transitKey}`, this.url), {
      method: "POST",
      headers: { "X-Vault-Token": this.token, "Content-Type": "application/json" },
      body: JSON.stringify({
        input: Buffer.from(
          `cerberus:signature:${domain}:v1\0${canonical(payload)}`,
          "utf8",
        ).toString("base64"),
        key_version: this.keyVersion,
        prehashed: false,
      }),
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    if (!response.ok) {
      throw new CerberusError("signing_unavailable", "Remote signing service is unavailable", 503);
    }
    const parsed = VaultResponseSchema.parse(await response.json());
    const prefix = `vault:v${this.keyVersion}:`;
    invariant(parsed.data.signature.startsWith(prefix), "Unexpected Vault signing-key version");
    const signed: Signed<T> = {
      payload,
      keyId: this.keyId,
      algorithm: "Ed25519",
      signature: Buffer.from(parsed.data.signature.slice(prefix.length), "base64").toString(
        "base64url",
      ),
    };
    verifySignature(domain, signed, this.trust, this.role, this.identity, new Date().toISOString());
    return signed;
  }
}
