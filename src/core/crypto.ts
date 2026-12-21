import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
import canonicalize from "canonicalize";
import { z } from "zod";
import { CerberusError, invariant } from "./errors.js";
import { JsonSchema, type Trust } from "./schemas.js";

export const ZERO_HASH = `0x${"0".repeat(64)}`;

export function canonical(value: unknown): string {
  const result = canonicalize(JsonSchema.parse(value));
  invariant(result !== undefined, "Canonical encoding requires a JSON value");
  return result;
}

export function hash(domain: string, value: unknown): string {
  return digest(Buffer.from(`cerberus:${domain}:v1\0${canonical(value)}`, "utf8"));
}

export function digest(bytes: Uint8Array): string {
  return `0x${createHash("sha256").update(bytes).digest("hex")}`;
}

export interface Signed<T> {
  payload: T;
  keyId: string;
  algorithm: "Ed25519";
  signature: string;
}

export interface Signer {
  readonly keyId: string;
  readonly identity: string;
  sign<T>(domain: string, payload: T): Promise<Signed<T>>;
}

function signingBytes(domain: string, payload: unknown): Buffer {
  return Buffer.from(`cerberus:signature:${domain}:v1\0${canonical(payload)}`, "utf8");
}

export class LocalSigner implements Signer {
  private readonly privateKey;

  constructor(
    readonly keyId: string,
    readonly identity: string,
    privateKeyPem: string,
  ) {
    this.privateKey = createPrivateKey(privateKeyPem);
    invariant(this.privateKey.asymmetricKeyType === "ed25519", "Ed25519 key required");
  }

  sign<T>(domain: string, payload: T): Promise<Signed<T>> {
    return Promise.resolve({
      payload,
      keyId: this.keyId,
      algorithm: "Ed25519",
      signature: sign(null, signingBytes(domain, payload), this.privateKey).toString("base64url"),
    });
  }
}

export function verifySignature<T>(
  domain: string,
  signed: Signed<T>,
  trust: Trust,
  role: Trust["keys"][number]["role"],
  identity: string,
  timestamp: string,
): void {
  const key = trust.keys.find((candidate) => candidate.keyId === signed.keyId);
  invariant(key !== undefined, `Untrusted signing key: ${signed.keyId}`);
  invariant(key.role === role && key.identity === identity, "Signing identity or role mismatch");
  invariant(
    timestamp >= key.validFrom && (key.validUntil === null || timestamp <= key.validUntil),
    "Signing key was not valid at the signed timestamp",
  );
  invariant(signed.algorithm === "Ed25519", "Unsupported signature algorithm");
  const publicKey = createPublicKey(key.publicKeyPem);
  invariant(publicKey.asymmetricKeyType === "ed25519", "Invalid trusted key algorithm");
  invariant(
    verify(
      null,
      signingBytes(domain, signed.payload),
      publicKey,
      Buffer.from(signed.signature, "base64url"),
    ),
    `Invalid ${domain} signature`,
  );
}

export function generateSigningKey(): { privateKeyPem: string; publicKeyPem: string } {
  const pair = generateKeyPairSync("ed25519");
  return {
    privateKeyPem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

export const EnvelopeSchema = z
  .object({
    schemaVersion: z.literal(1),
    algorithm: z.literal("AES-256-GCM"),
    keyId: z.string().min(1).max(128),
    iv: z.string().regex(/^[A-Za-z0-9_-]{16}$/),
    tag: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
    ciphertext: z
      .string()
      .min(1)
      .max(64 * 1024 * 1024),
  })
  .strict();
export type Envelope = z.infer<typeof EnvelopeSchema>;

export class EvidenceCipher {
  private readonly key: Buffer;

  constructor(
    readonly keyId: string,
    key: Uint8Array,
  ) {
    invariant(key.length === 32, "A 32-byte evidence encryption key is required");
    this.key = Buffer.from(key);
  }

  seal(value: unknown, context: string): Envelope {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(`cerberus:encrypted:v1:${this.keyId}:${context}`, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(canonical(value), "utf8"), cipher.final()]);
    return {
      schemaVersion: 1,
      algorithm: "AES-256-GCM",
      keyId: this.keyId,
      iv: iv.toString("base64url"),
      tag: cipher.getAuthTag().toString("base64url"),
      ciphertext: ciphertext.toString("base64url"),
    };
  }

  open(envelopeValue: unknown, context: string): unknown {
    const envelope = EnvelopeSchema.parse(envelopeValue);
    invariant(envelope.keyId === this.keyId, "Encryption key ID mismatch");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      this.key,
      Buffer.from(envelope.iv, "base64url"),
    );
    decipher.setAAD(Buffer.from(`cerberus:encrypted:v1:${this.keyId}:${context}`, "utf8"));
    decipher.setAuthTag(Buffer.from(envelope.tag, "base64url"));
    let plaintext: string;
    try {
      plaintext = Buffer.concat([
        decipher.update(Buffer.from(envelope.ciphertext, "base64url")),
        decipher.final(),
      ]).toString("utf8");
    } catch (error) {
      throw new CerberusError(
        "decryption_failed",
        "Evidence authentication or decryption failed",
        422,
        { cause: error },
      );
    }
    return JsonSchema.parse(JSON.parse(plaintext));
  }
}
