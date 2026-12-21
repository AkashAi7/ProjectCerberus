import { readFile } from "node:fs/promises";
import { z } from "zod";
import { S3Client } from "@aws-sdk/client-s3";
import { EvidenceCipher, LocalSigner, type Signer } from "../core/crypto.js";
import { CerberusError, invariant } from "../core/errors.js";
import { PolicySchema, TargetsSchema, TrustSchema, type Trust } from "../core/schemas.js";
import { KubernetesProvider } from "../executor/kubernetes.js";
import { DevelopmentDatabase, PostgresDatabase, type Database } from "../infra/database.js";
import {
  DevelopmentFileStore,
  S3EvidenceStore,
  type EvidenceStore,
} from "../infra/evidence-store.js";
import { VaultSigner } from "../infra/vault-signer.js";

export function loadEnvironment(): void {
  if (process.env["CERBERUS_ENV_FILE"]) process.loadEnvFile(process.env["CERBERUS_ENV_FILE"]);
}

export function required(name: string): string {
  const value = process.env[name];
  if (!value)
    throw new CerberusError("configuration_required", `Missing required setting: ${name}`, 500);
  return value;
}

export function development(): boolean {
  return process.env["CERBERUS_DEV_MODE"] === "true";
}

export function port(name: string, defaultPort: number): number {
  return z.coerce
    .number()
    .int()
    .min(1)
    .max(65535)
    .parse(process.env[name] ?? defaultPort);
}

export function envCipher(prefix: string): EvidenceCipher {
  const encoded = z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/)
    .parse(required(`${prefix}_ENCRYPTION_KEY`));
  return new EvidenceCipher(required(`${prefix}_ENCRYPTION_KEY_ID`), Buffer.from(encoded, "hex"));
}

export async function trustFile(): Promise<Trust> {
  return TrustSchema.parse(JSON.parse(await readFile(required("CERBERUS_TRUST_FILE"), "utf8")));
}

export async function policyFile() {
  return PolicySchema.parse(JSON.parse(await readFile(required("CERBERUS_POLICY_FILE"), "utf8")));
}

export async function targetFile() {
  return TargetsSchema.parse(JSON.parse(await readFile(required("CERBERUS_TARGETS_FILE"), "utf8")));
}

export async function envSigner(
  role: Trust["keys"][number]["role"],
  trust: Trust,
): Promise<Signer> {
  const prefix = role.toUpperCase();
  const keyId = required(`${prefix}_SIGNING_KEY_ID`);
  const identity = required(`${prefix}_IDENTITY`);
  invariant(
    trust.keys.some((key) => key.keyId === keyId && key.identity === identity && key.role === role),
    "Configured signer is not in the independently managed trust registry",
  );
  const localPath = process.env[`${prefix}_PRIVATE_KEY_FILE`];
  if (localPath !== undefined) {
    invariant(development(), "Exportable signing keys are permitted only in development mode");
    return new LocalSigner(keyId, identity, await readFile(localPath, "utf8"));
  }
  return new VaultSigner(
    keyId,
    identity,
    required("VAULT_URL"),
    required(`${prefix}_VAULT_TOKEN`),
    required(`${prefix}_VAULT_TRANSIT_KEY`),
    z.coerce
      .number()
      .int()
      .positive()
      .parse(required(`${prefix}_VAULT_KEY_VERSION`)),
    trust,
    role,
  );
}

export function envDatabase(name: string): Database {
  const url = required(name);
  if (url.startsWith("pglite:")) {
    invariant(development(), "Embedded PostgreSQL is permitted only in development mode");
    return new DevelopmentDatabase(url.slice("pglite:".length));
  }
  invariant(/^postgres(ql)?:\/\//.test(url), "A PostgreSQL connection URL is required");
  if (!development()) {
    const parsed = new URL(url);
    invariant(
      parsed.searchParams.get("sslmode") === "verify-full",
      "Production PostgreSQL requires certificate-verified TLS",
    );
  }
  return new PostgresDatabase(url);
}

export function envEvidenceStore(): EvidenceStore {
  if (development() && process.env["EVIDENCE_DIRECTORY"]) {
    return new DevelopmentFileStore(required("EVIDENCE_DIRECTORY"));
  }
  return new S3EvidenceStore(
    new S3Client({ region: required("AWS_REGION") }),
    required("EVIDENCE_S3_BUCKET"),
    z.coerce.number().int().min(1).max(36500).parse(required("EVIDENCE_RETENTION_DAYS")),
  );
}

export async function envProvider(tokenSetting: string) {
  const targets = await targetFile();
  const tokenPath = required(tokenSetting);
  const caPath = process.env["KUBERNETES_CA_FILE"];
  return new KubernetesProvider(
    {
      apiUrl: required("KUBERNETES_API_URL"),
      token: () => readFile(tokenPath, "utf8"),
      ...(caPath === undefined ? {} : { ca: await readFile(caPath, "utf8") }),
    },
    targets,
  );
}
