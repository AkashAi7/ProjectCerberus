import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import type { z } from "zod";

export type Row = Record<string, unknown>;
export interface Connection {
  query(sql: string, parameters?: readonly unknown[]): Promise<Row[]>;
  exec(sql: string): Promise<void>;
}
export interface Database extends Connection {
  transaction<T>(work: (connection: Connection) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function column<T>(row: Row, name: string, schema: z.ZodType<T>): T {
  return schema.parse(row[name]);
}

export class PostgresDatabase implements Database {
  private readonly pool: pg.Pool;

  constructor(url: string) {
    this.pool = new pg.Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 5000 });
  }

  async query(sql: string, parameters: readonly unknown[] = []): Promise<Row[]> {
    return (await this.pool.query<Row>(sql, [...parameters])).rows;
  }

  async exec(sql: string): Promise<void> {
    await this.pool.query(sql);
  }

  async transaction<T>(work: (connection: Connection) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work({
        query: async (sql, parameters = []) => (await client.query<Row>(sql, [...parameters])).rows,
        exec: async (sql) => {
          await client.query(sql);
        },
      });
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "Transaction and rollback failed");
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export class DevelopmentDatabase implements Database {
  private readonly database: PGlite;

  constructor(path?: string) {
    this.database = path === undefined ? new PGlite() : new PGlite(path);
  }

  async query(sql: string, parameters: readonly unknown[] = []): Promise<Row[]> {
    return (await this.database.query<Row>(sql, [...parameters])).rows;
  }

  async exec(sql: string): Promise<void> {
    await this.database.exec(sql);
  }

  transaction<T>(work: (connection: Connection) => Promise<T>): Promise<T> {
    return this.database.transaction((transaction) =>
      work({
        query: async (sql, parameters = []) =>
          (await transaction.query<Row>(sql, [...parameters])).rows,
        exec: async (sql) => {
          await transaction.exec(sql);
        },
      }),
    );
  }

  async close(): Promise<void> {
    await this.database.close();
  }
}

export const recorderSchema = `
CREATE TABLE IF NOT EXISTS cerberus_schema (component TEXT PRIMARY KEY, version INTEGER NOT NULL);
INSERT INTO cerberus_schema VALUES ('recorder', 1) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS actions (
  action_id UUID PRIMARY KEY,
  idempotency_hash TEXT NOT NULL UNIQUE,
  request_hash TEXT NOT NULL,
  action_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  payload JSONB NOT NULL,
  authorization_envelope JSONB,
  last_sequence INTEGER NOT NULL DEFAULT 0,
  last_event_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS batches (
  sequence BIGINT PRIMARY KEY,
  batch_hash TEXT NOT NULL UNIQUE,
  previous_batch_hash TEXT NOT NULL,
  payload JSONB NOT NULL,
  leaf_hashes JSONB NOT NULL,
  anchor JSONB,
  anchor_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS events (
  position BIGSERIAL NOT NULL UNIQUE,
  event_hash TEXT PRIMARY KEY,
  stream_id UUID NOT NULL REFERENCES actions(action_id),
  sequence INTEGER NOT NULL,
  encrypted_payload JSONB NOT NULL,
  batch_sequence BIGINT REFERENCES batches(sequence),
  copied_at TIMESTAMPTZ,
  UNIQUE(stream_id, sequence)
);
CREATE TABLE IF NOT EXISTS outbox (
  action_id UUID PRIMARY KEY REFERENCES actions(action_id),
  kind TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_owner UUID,
  lease_until TIMESTAMPTZ,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS outbox_ready ON outbox(state, next_attempt_at);
CREATE TABLE IF NOT EXISTS batch_lock (id INTEGER PRIMARY KEY CHECK (id = 1));
INSERT INTO batch_lock VALUES (1) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS anchor_transactions (
  batch_sequence BIGINT PRIMARY KEY REFERENCES batches(sequence),
  signed_transaction TEXT NOT NULL,
  transaction_hash TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS principal_ledgers (
  principal_hash TEXT PRIMARY KEY,
  last_index BIGINT NOT NULL,
  head_hash TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ledger_witness_outbox (
  position BIGSERIAL PRIMARY KEY,
  event_hash TEXT NOT NULL UNIQUE REFERENCES events(event_hash),
  witnessed_at TIMESTAMPTZ
);
`;

export const executorSchema = `
CREATE TABLE IF NOT EXISTS cerberus_schema (component TEXT PRIMARY KEY, version INTEGER NOT NULL);
INSERT INTO cerberus_schema VALUES ('executor', 1) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS journal (
  action_id UUID PRIMARY KEY,
  action_hash TEXT NOT NULL,
  target_id TEXT NOT NULL,
  state TEXT NOT NULL,
  authorization_envelope JSONB NOT NULL,
  receipt JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS target_locks (
  target_id TEXT PRIMARY KEY,
  action_id UUID NOT NULL UNIQUE REFERENCES journal(action_id)
);
`;

export async function initializeDatabase(
  database: Database,
  component: "recorder" | "executor",
): Promise<void> {
  await database.exec(component === "recorder" ? recorderSchema : executorSchema);
  const rows = await database.query("SELECT version FROM cerberus_schema WHERE component = $1", [
    component,
  ]);
  if (rows[0]?.version !== 1) throw new Error(`Unsupported ${component} database schema version`);
}
