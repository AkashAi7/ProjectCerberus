import { appendFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import { type AuditChain, captureKey } from "../chain/audit.js";
import {
  canonical,
  digest,
  EvidenceCipher,
  hash,
  verifySignature,
  ZERO_HASH,
  type Signer,
} from "../core/crypto.js";
import { CerberusError, invariant, logError } from "../core/errors.js";
import {
  ActionSchema,
  DeploymentRequestSchema,
  EvidenceBundleSchema,
  HashSchema,
  LedgerCheckpointSchema,
  TimestampSchema,
  TrustSchema,
  type DeploymentRequest,
  type EvidenceBundle,
  type Trust,
} from "../core/schemas.js";
import { TimelineSchema } from "../recorder/recorder.js";
import { verifyEvidence, verifyLedger, type VerificationResult } from "../verifier/verify.js";

const Receipt = z
  .object({
    transactionHash: HashSchema,
    blockNumber: z.number().int().positive(),
    contractAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
  })
  .strict();
const Seal = LedgerCheckpointSchema.extend({
  payload: z
    .object({
      id: z.uuid(),
      registration: HashSchema,
      digest: HashSchema,
      receipt: Receipt.nullable(),
      issuedAt: TimestampSchema,
    })
    .strict(),
});
const Registration = z
  .object({
    id: z.uuid(),
    release: z.boolean(),
    previous: HashSchema,
    trust: HashSchema,
    request: HashSchema,
  })
  .strict();

export function checkAction(
  id: string,
  report: unknown,
  bundle: EvidenceBundle,
  verification: VerificationResult,
) {
  const { request, timeline } = z
    .object({ request: DeploymentRequestSchema, timeline: TimelineSchema })
    .parse(report);
  const { action } = z.object({ action: ActionSchema }).parse(bundle.events[0]!.event.payload.data);
  invariant(
    request.idempotencyKey === id &&
      canonical(action.request) === canonical(request) &&
      timeline.actionId === verification.actionId &&
      timeline.actionHash === hash("action", action) &&
      timeline.state === verification.state &&
      timeline.events.length === bundle.events.length &&
      timeline.events.every((entry, i) => {
        const { event, eventHash } = bundle.events[i]!;
        return (
          entry.eventHash === eventHash &&
          entry.type === event.payload.type &&
          entry.occurredAt === event.payload.occurredAt &&
          entry.sequence === event.payload.sequence
        );
      }),
    "Reported action does not match the signed evidence",
  );
}

export function auditDigest(
  id: string,
  report: string,
  encrypted: string,
  checkpoint: string,
  trust: string,
  copies: string[],
) {
  return hash("audit-capture", { id, report, encrypted, checkpoint, trust, copies });
}

export async function copyDigests(root: string, hashes: string[]) {
  return Promise.all(
    hashes.map(async (eventHash) =>
      digest(
        await readFile(
          join(root, "immutable-evidence", `${HashSchema.parse(eventHash).slice(2)}.json`),
        ),
      ),
    ),
  );
}

export class AuditArchive {
  private readonly pins: string;
  private readonly live = new Map<string, z.infer<typeof Seal>>();

  constructor(
    directory: string,
    private readonly chain?: AuditChain,
    references = join(directory, "audit-references"),
  ) {
    this.pins = references;
  }

  private path(root: string, id: string) {
    const prefix = basename(root) === `release-${id}` ? "release-" : "";
    return join(this.pins, `${prefix}${z.uuid().parse(id)}`);
  }

  private async registrations() {
    const entries = new Map<string, z.infer<typeof Registration>>();
    let head = ZERO_HASH;
    let lines;
    try {
      lines = await readFile(join(this.pins, "registrations.jsonl"), "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        return { entries, head };
      throw error;
    }
    invariant(lines.endsWith("\n"), "Incomplete audit registration");
    for (const line of lines.slice(0, -1).split("\n")) {
      const entry = Registration.parse(JSON.parse(line));
      invariant(
        entry.previous === head && !entries.has(entry.id),
        "Broken audit registration sequence",
      );
      entries.set(entry.id, entry);
      head = hash("audit-registration", entry);
    }
    return { entries, head };
  }

  async register(root: string, request: DeploymentRequest, trust: Trust) {
    const id = request.idempotencyKey;
    await mkdir(this.pins, { recursive: true, mode: 0o700 });
    const { entries, head } = await this.registrations();
    invariant(!entries.has(id), "Capture already registered");
    const registration = Registration.parse({
      id,
      release: basename(root) === `release-${id}`,
      previous: head,
      request: hash("audit-request", request),
      trust: hash("audit-trust", trust),
    });
    await writeFile(`${this.path(root, id)}.trust`, canonical(trust), { flag: "wx", mode: 0o600 });
    await appendFile(join(this.pins, "registrations.jsonl"), `${canonical(registration)}\n`, {
      mode: 0o600,
      flush: true,
    });
    return hash("audit-registration", registration);
  }

  async releaseIds() {
    await mkdir(this.pins, { recursive: true, mode: 0o700 });
    const { entries } = await this.registrations();
    const ids = new Set(
      [...entries.values()].filter((entry) => entry.release).map((entry) => entry.id),
    );
    for (const id of (await readdir(this.pins))
      .filter(
        (name) =>
          name.startsWith("release-") && (name.endsWith(".trust") || name.endsWith(".seal")),
      )
      .map((name) => z.uuid().parse(name.slice(8, name.lastIndexOf(".")))))
      ids.add(id);
    return [...ids];
  }

  async seal(root: string, id: string, digest: string, signer: Signer, registration: string) {
    let receipt = null;
    if (this.chain) {
      try {
        receipt = await this.chain.commit(id, digest);
      } catch (error) {
        logError("audit-chain", error, id);
      }
    }
    const pin = Seal.parse(
      await signer.sign("audit-seal", {
        id,
        registration,
        digest,
        receipt,
        issuedAt: new Date().toISOString(),
      }),
    );
    await writeFile(`${this.path(root, id)}.seal`, canonical(pin), { flag: "wx", mode: 0o600 });
    this.live.set(id, pin);
    return {
      digest,
      receipt,
      key: captureKey(id),
      status: receipt ? "local_included" : "unavailable",
    };
  }

  async testCopy(root: string, id: string) {
    const { report } = await this.check(root, id);
    const copy = z.record(z.string(), z.json()).parse(JSON.parse(report));
    copy.verification = { execution: "fabricated" };
    try {
      await this.verifyCapture(root, id, JSON.stringify(copy));
    } catch (error) {
      if (error instanceof CerberusError && error.code === "audit_digest_mismatch")
        return { rejected: true, reason: error.message };
      throw error;
    }
    throw new CerberusError("self_test_failed", "The altered report was not rejected.", 500);
  }

  async check(root: string, id: string) {
    try {
      return await this.verifyCapture(root, id);
    } catch (cause) {
      logError("audit-check", cause, id);
      throw new CerberusError(
        "audit_unverified",
        cause instanceof CerberusError &&
          ["verification_failed", "audit_digest_mismatch"].includes(cause.code)
          ? `Audit verification failed: ${cause.message}`
          : "Cannot verify this capture. Check the saved report, evidence, signed seal, trust registration and chain availability.",
        409,
        { cause },
      );
    }
  }

  private async verifyCapture(root: string, id: string, copy?: string) {
    const path = this.path(root, id);
    const registry = TrustSchema.parse(JSON.parse(await readFile(`${path}.trust`, "utf8")));
    const pin = Seal.parse(JSON.parse(await readFile(`${path}.seal`, "utf8")));
    verifySignature(
      "audit-seal",
      pin,
      registry,
      "recorder",
      "cerberus-recorder",
      pin.payload.issuedAt,
    );
    invariant(pin.payload.id === id, "Different capture in audit seal");
    const registration = (await this.registrations()).entries.get(id);
    invariant(
      registration &&
        hash("audit-registration", registration) === pin.payload.registration &&
        registration.trust === hash("audit-trust", registry) &&
        registration.release === (basename(root) === `release-${id}`),
      "Audit registration does not match the signed seal",
    );
    const original = this.live.get(id);
    invariant(!original || canonical(original) === canonical(pin), "Changed audit reference");
    const auditor = join(root, "auditor");
    const [report, encrypted, checkpoint, trust, key] = await Promise.all([
      copy ?? readFile(join(root, "report.json"), "utf8"),
      readFile(join(auditor, "evidence.enc.json"), "utf8"),
      readFile(join(auditor, "checkpoint.json"), "utf8"),
      readFile(join(auditor, "trust.json"), "utf8"),
      readFile(join(auditor, "export-key.txt"), "utf8"),
    ]);
    const cipher = new EvidenceCipher(
      "auditor-export-v1",
      Buffer.from(
        z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .parse(key),
        "hex",
      ),
    );
    const bundle = EvidenceBundleSchema.parse(cipher.open(JSON.parse(encrypted), "export"));
    const copies = await copyDigests(
      root,
      bundle.events.map((event) => event.eventHash),
    );
    const computed = auditDigest(id, report, encrypted, checkpoint, trust, copies);
    if (computed !== pin.payload.digest)
      throw new CerberusError(
        "audit_digest_mismatch",
        "Capture does not match the signed digest.",
        409,
      );
    invariant(
      canonical(TrustSchema.parse(JSON.parse(trust))) === canonical(registry),
      "Capture trust does not match registration",
    );
    const verification = await verifyEvidence(bundle, registry);
    const ledger = verifyLedger([verification], JSON.parse(checkpoint), registry);
    invariant(ledger.witness, "Missing signed ledger countersignature");
    const parsed: unknown = JSON.parse(report);
    checkAction(id, parsed, bundle, verification);
    const { request } = z.object({ request: DeploymentRequestSchema }).parse(parsed);
    invariant(
      hash("audit-request", request) === registration.request,
      "Request differs from registration",
    );
    const saved = z
      .object({
        trace: z.object({ traceId: z.literal(id), actionId: z.literal(verification.actionId) }),
        verification: z.json(),
        ledger: z.json(),
      })
      .parse(parsed);
    invariant(
      canonical(saved.verification) === canonical(verification) &&
        canonical(saved.ledger) === canonical(ledger),
      "Saved evaluation differs from verified evidence",
    );
    let status = "local_pin";
    if (this.chain) {
      const value = await this.chain.read(id);
      if (value !== ZERO_HASH || original?.payload.receipt) {
        invariant(value === computed, "Chain commitment mismatch");
        status = "local_verified";
      }
    }
    return {
      report,
      audit: { digest: computed, receipt: pin.payload.receipt, key: captureKey(id), status },
    };
  }
}
