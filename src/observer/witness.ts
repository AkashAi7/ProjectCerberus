import { appendFile, readFile } from "node:fs/promises";
import { z } from "zod";
import { hash, verifySignature, ZERO_HASH, type Signer } from "../core/crypto.js";
import { CerberusError, invariant } from "../core/errors.js";
import { principalLedgerKey } from "../core/ledger.js";
import {
  ActionSchema,
  HashSchema,
  LedgerCheckpointSchema,
  LedgerEntrySchema,
  LedgerWitnessSchema,
  RecordedEventSchema,
  type LedgerCheckpoint,
  type LedgerWitness,
  type RecordedEvent,
  type Trust,
} from "../core/schemas.js";

export interface LedgerHead {
  index: number;
  headHash: string;
}

export interface WitnessStore {
  head(principalKey: string): Promise<LedgerHead>;
  entry(principalKey: string, index: number): Promise<string | undefined>;
  append(principalKey: string, index: number, entryHash: string): Promise<void>;
}

export class MemoryWitnessStore implements WitnessStore {
  private readonly ledgers = new Map<string, string[]>();

  head(principalKey: string): Promise<LedgerHead> {
    const entries = this.ledgers.get(principalKey) ?? [];
    return Promise.resolve({ index: entries.length, headHash: entries.at(-1) ?? ZERO_HASH });
  }

  entry(principalKey: string, index: number): Promise<string | undefined> {
    return Promise.resolve(this.ledgers.get(principalKey)?.[index - 1]);
  }

  append(principalKey: string, index: number, entryHash: string): Promise<void> {
    const entries = this.ledgers.get(principalKey) ?? [];
    invariant(index === entries.length + 1, "Witness store entries must be contiguous");
    entries.push(entryHash);
    this.ledgers.set(principalKey, entries);
    return Promise.resolve();
  }

  clear(): void {
    this.ledgers.clear();
  }
}

const WitnessLineSchema = z
  .object({ principal: HashSchema, index: z.number().int().positive(), entryHash: HashSchema })
  .strict();

/** Append-only JSON-lines store so a restarted witness keeps refusing conflicting history. */
export class FileWitnessStore implements WitnessStore {
  private constructor(
    private readonly path: string,
    private readonly memory: MemoryWitnessStore,
  ) {}

  static async open(path: string): Promise<FileWitnessStore> {
    const memory = new MemoryWitnessStore();
    let text = "";
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      const entry = WitnessLineSchema.parse(JSON.parse(line));
      await memory.append(entry.principal, entry.index, entry.entryHash);
    }
    return new FileWitnessStore(path, memory);
  }

  head(principalKey: string): Promise<LedgerHead> {
    return this.memory.head(principalKey);
  }

  entry(principalKey: string, index: number): Promise<string | undefined> {
    return this.memory.entry(principalKey, index);
  }

  async append(principalKey: string, index: number, entryHash: string): Promise<void> {
    const current = await this.memory.head(principalKey);
    invariant(index === current.index + 1, "Witness store entries must be contiguous");
    await appendFile(
      this.path,
      `${JSON.stringify({ principal: principalKey, index, entryHash })}\n`,
      "utf8",
    );
    await this.memory.append(principalKey, index, entryHash);
  }
}

export interface LedgerWitnessClient {
  append(recorded: RecordedEvent): Promise<void>;
  countersign(checkpoint: LedgerCheckpoint): Promise<LedgerWitness>;
}

/**
 * Keeps its own copy of every principal's ledger, built only from recorder-signed request
 * events. It refuses a second entry at an index it has already seen, so the recorder cannot
 * show different auditors different histories once both are witnessed.
 */
export class LedgerWitnessService implements LedgerWitnessClient {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly signer: Signer,
    private readonly trust: Trust,
    private readonly store: WitnessStore,
  ) {
    invariant(
      trust.keys.some(
        (key) =>
          key.role === "observer" && key.keyId === signer.keyId && key.identity === signer.identity,
      ),
      "Witness signer is not registered as an observer key",
    );
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work, work);
    this.tail = run.catch(() => undefined);
    return run;
  }

  append(recordedValue: RecordedEvent): Promise<void> {
    const { event, eventHash } = RecordedEventSchema.parse(recordedValue);
    const payload = event.payload;
    verifySignature(
      "event",
      event,
      this.trust,
      "recorder",
      payload.recorderIdentity,
      payload.occurredAt,
    );
    invariant(hash("event", event) === eventHash, "Event hash mismatch");
    invariant(
      payload.type === "requested" && payload.sequence === 1,
      "Only request events enter the ledger",
    );
    const { ledger } = z
      .object({ action: ActionSchema, ledger: LedgerEntrySchema })
      .strict()
      .parse(payload.data);
    const key = principalLedgerKey(payload.principal);
    return this.serial(async () => {
      const seen = await this.store.entry(key, ledger.index);
      if (seen !== undefined) {
        if (seen === eventHash) return;
        throw new CerberusError(
          "ledger_equivocation",
          `Recorder signed a conflicting ledger entry ${ledger.index}`,
          409,
        );
      }
      const head = await this.store.head(key);
      if (ledger.index !== head.index + 1) {
        throw new CerberusError(
          "ledger_gap",
          `Ledger entry ${head.index + 1} has not been witnessed`,
          409,
        );
      }
      if (ledger.previousEntryHash !== head.headHash) {
        throw new CerberusError(
          "ledger_equivocation",
          `Ledger entry ${ledger.index} does not extend the witnessed head`,
          409,
        );
      }
      await this.store.append(key, ledger.index, eventHash);
    });
  }

  async countersign(checkpointValue: LedgerCheckpoint): Promise<LedgerWitness> {
    const checkpoint = LedgerCheckpointSchema.parse(checkpointValue);
    const payload = checkpoint.payload;
    verifySignature(
      "ledger-checkpoint",
      checkpoint,
      this.trust,
      "recorder",
      payload.recorderIdentity,
      payload.issuedAt,
    );
    const head = await this.serial(() =>
      this.store.head(principalLedgerKey({ tenantId: payload.tenantId, subject: payload.subject })),
    );
    if (head.index !== payload.index || head.headHash !== payload.headHash) {
      throw new CerberusError(
        "ledger_not_witnessed",
        `Witness head is entry ${head.index}; the recorder checkpoint claims entry ${payload.index}`,
        409,
      );
    }
    return LedgerWitnessSchema.parse(
      await this.signer.sign("ledger-witness", {
        schemaVersion: 1,
        checkpointHash: hash("ledger-checkpoint", checkpoint),
        tenantId: payload.tenantId,
        subject: payload.subject,
        index: payload.index,
        headHash: payload.headHash,
        witnessIdentity: this.signer.identity,
        witnessedAt: new Date().toISOString(),
      }),
    );
  }
}
