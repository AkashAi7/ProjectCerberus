import { mkdir, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { S3Client } from "@aws-sdk/client-s3";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { canonical, digest, type Envelope } from "../core/crypto.js";
import { CerberusError, invariant } from "../core/errors.js";
import { HashSchema } from "../core/schemas.js";

export interface EvidenceStore {
  put(eventHash: string, envelope: Envelope): Promise<void>;
}

function isCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export class DevelopmentFileStore implements EvidenceStore {
  constructor(private readonly directory: string) {}

  async put(eventHash: string, envelope: Envelope): Promise<void> {
    HashSchema.parse(eventHash);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const path = join(this.directory, `${eventHash.slice(2)}.json`);
    const body = canonical(envelope);
    let file;
    try {
      file = await open(path, "wx", 0o600);
    } catch (error) {
      if (!isCode(error, "EEXIST")) throw error;
      invariant((await readFile(path, "utf8")) === body, "Existing immutable evidence differs");
      return;
    }
    try {
      await file.writeFile(body, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
  }
}

export class S3EvidenceStore implements EvidenceStore {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
    private readonly retentionDays: number,
  ) {
    invariant(retentionDays >= 1 && retentionDays <= 36500, "Invalid immutable retention period");
  }

  async put(eventHash: string, envelope: Envelope): Promise<void> {
    HashSchema.parse(eventHash);
    const key = `evidence/v1/${eventHash.slice(2)}.json`;
    const body = canonical(envelope);
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentType: "application/json",
          IfNoneMatch: "*",
          ChecksumSHA256: Buffer.from(digest(Buffer.from(body)).slice(2), "hex").toString("base64"),
          ObjectLockMode: "COMPLIANCE",
          ObjectLockRetainUntilDate: new Date(Date.now() + this.retentionDays * 86400_000),
        }),
      );
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "PreconditionFailed") {
        throw new CerberusError(
          "evidence_copy_failed",
          "Immutable evidence storage rejected the write",
          503,
          { cause: error },
        );
      }
      const existing = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      invariant((await existing.Body?.transformToString()) === body, "Immutable object differs");
    }
  }
}
