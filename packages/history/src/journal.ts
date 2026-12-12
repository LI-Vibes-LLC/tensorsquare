import Database from 'better-sqlite3';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, sign, verify as verifySig } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, newId, sha256hex, SquareError } from '@tensorsquare/contracts';
import type { CheckpointObject, CustodyAdapter, CustodyKind, CustodyReceipt, SegmentObject, ShippedEvent } from './custody.js';
import type { HistoryKeys } from './keys.js';
import { bitcoinAttestations, checkBitcoinBlock, detachedFile, parseDetached, stampDigest, upgradeTimestamp, type FetchLike } from './ots.js';

// The local journal: append-only, hash-chained events in history.db, a file of its own. Payloads
// are stored once each, encrypted, under a keyed digest. Events are sealed into signed segments (every 10 s or 500
// events) and the segments are copied to custody (the spool the owner's PC witnesses). External effects wait until
// their event is in custody; the owner's own agent traffic may run ahead of it by at most 30 s or 2,000 events
//. Each hour the head is timestamped publicly (OpenTimestamps). After 30 days, history is condensed into a
// summary for TensorBank and removed here (the owner).

export interface JournalLimits {
  sealEverySec: number;
  sealMaxEvents: number;
  lagSec: number;
  lagEvents: number;
  retentionDays: number;
  /** How often the head is timestamped publicly (when it moved). */
  stampEverySec: number;
  /**
   * The most payload bytes one segment carries (QC60-1): shipping holds a segment whole, as base64, so a segment of
   * large payloads is cut short (at least one event) rather than outgrow the worker's memory.
   */
  sealMaxBytes?: number;
}

export const DEFAULT_LIMITS: JournalLimits = { sealEverySec: 10, sealMaxEvents: 500, lagSec: 30, lagEvents: 2000, retentionDays: 30, stampEverySec: 3600, sealMaxBytes: 16 * 1024 * 1024 };

export interface TimestampOptions {
  /** Off in tests and fixtures; on for a real Square. */
  enabled: boolean;
  calendars?: string[];
  /** A Bitcoin block explorer API used by Verify to check anchored proofs (mempool.space's by default). */
  explorer?: string;
  fetch?: FetchLike;
}

export interface EventInput {
  /** What happened, as `object.verb` (message.submitted, mediation.released, request.claimed, …). */
  type: string;
  /** The principal it is attributed to. */
  actor: string;
  /** The delegation chain, outermost first (owner → agent → sub-agent → tool). Always ends with the actor. */
  chain: string[];
  /** The object it is about (thread, message, request, principal). */
  subject?: string | null;
  /** Whether it is an external effect: those are only admitted once in custody. */
  external?: boolean;
  /** Details, stored encrypted. JSON values only. */
  payload?: unknown;
}

export interface AppendedEvent {
  seq: number;
  id: string;
  ts: string;
  hash: string;
}

export interface EventView extends ShippedEvent {
  payload: unknown;
  segment_id: string | null;
  shipped: boolean;
}

export interface StampView {
  id: number;
  head_seq: number;
  head_hash: string;
  created_at: string;
  status: 'pending' | 'anchored';
  bitcoin_height: number | null;
  ots_bytes: number;
}

export interface JournalStatus {
  head_seq: number;
  head_hash: string;
  unsealed: number;
  unshipped: number;
  oldest_unshipped_age_sec: number | null;
  lag_exceeded: boolean;
  custody: { kind: CustodyKind; label: string };
  last_checkpoint_day: string | null;
  pruned_through_seq: number;
  retention_days: number;
  timestamps: { enabled: boolean; last: StampView | null; pending: number };
}

export type VerifyProblemKind =
  | 'seq_gap'
  | 'chain_break'
  | 'hash_mismatch'
  | 'timestamp_mismatch'
  | 'payload_missing'
  | 'payload_mismatch'
  | 'segment_mismatch'
  | 'signature_invalid'
  | 'custody_missing'
  | 'custody_mismatch'
  | 'local_missing'
  | 'checkpoint_mismatch'
  | 'anchor_invalid'
  | 'stamp_mismatch'
  /** More problems than are listed (QC62-1): the report can't be ok, whatever the listed ones turn out to be. */
  | 'too_many_problems';

export interface VerifyProblem {
  kind: VerifyProblemKind;
  seq?: number;
  segment?: string;
  detail: string;
}

export interface VerifyReport {
  ok: boolean;
  checked_events: number;
  checked_segments: number;
  custody_segments: number;
  checkpoints: number;
  /** False when a check couldn't be made (a block explorer unreachable): the result is then not a full verification. */
  complete: boolean;
  /** Public timestamps: checked against history, carrying a Bitcoin attestation, and attestations confirmed (or not) against their block. */
  stamps: { checked: number; anchored: number; blocks_checked: number; blocks_unavailable: number };
  /** Events not yet in custody: changes to them are not detectable (the bounded-lag window). */
  unshipped_events: number;
  problems: VerifyProblem[];
  custody: { kind: CustodyKind; label: string };
  verified_at: string;
}

/** The condensed record of history that has reached the end of its retention (handed to TensorBank). */
export interface HistorySummary {
  id: string;
  instance_id: string;
  from_ts: string;
  to_ts: string;
  first_seq: number;
  last_seq: number;
  first_prev_hash: string;
  last_hash: string;
  segments: string[];
  events: number;
  by_type: Record<string, number>;
  by_actor: Record<string, number>;
  by_day: Record<string, number>;
  external_effects: number;
  subjects: number;
  verified: boolean;
  created_at: string;
}

export interface RetentionSink {
  /** Takes the summary for safekeeping (TensorBank); resolves once it is durable (synced to disk) there. */
  deliver(summary: HistorySummary): Promise<{ ref: string }>;
}

interface EventRow {
  seq: number;
  id: string;
  ts: string;
  ts_ms: number;
  type: string;
  actor: string;
  chain: string;
  subject: string | null;
  external: number;
  payload_digest: string | null;
  prev_hash: string;
  hash: string;
  segment_id: string | null;
}

interface SegmentRow {
  id: string;
  first_seq: number;
  last_seq: number;
  first_prev_hash: string;
  last_hash: string;
  count: number;
  sealed_at: string;
  key_id: string;
  signature: string;
  shipped_at: string | null;
  receipt: string | null;
}

interface PayloadRow {
  digest: string;
  nonce: Buffer;
  ciphertext: Buffer;
  tag: Buffer;
}

interface AnchorRow {
  through_seq: number;
  last_hash: string;
  last_ts: string;
  summary_id: string;
  summary_ref: string;
  created_at: string;
  key_id: string;
  signature: string;
  /**
   * M1-24: 2 for an anchor chained to the one before it (from_seq: the first event it covers; prev_anchor: the digest of
   * the previous anchor's signed statement, 'none' for the first). 1 (from_seq and prev_anchor null) for one made before.
   */
  v?: number | null;
  from_seq?: number | null;
  prev_anchor?: string | null;
  /** QC-ab4-14: v3, the retention (days) in force when it was made, signed with it; null before. */
  retention_days?: number | null;
}

interface StampRow {
  id: number;
  head_seq: number;
  head_hash: string;
  text: string;
  ots: Buffer;
  status: 'pending' | 'anchored';
  bitcoin_height: number | null;
  created_at: string;
  upgraded_at: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  ts TEXT NOT NULL,
  ts_ms INTEGER NOT NULL,
  type TEXT NOT NULL,
  actor TEXT NOT NULL,
  chain TEXT NOT NULL,
  subject TEXT,
  external INTEGER NOT NULL,
  payload_digest TEXT,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL,
  segment_id TEXT
);
CREATE INDEX IF NOT EXISTS events_segment ON events(segment_id);
CREATE INDEX IF NOT EXISTS events_subject ON events(subject, seq);
CREATE INDEX IF NOT EXISTS events_actor ON events(actor, seq);
CREATE INDEX IF NOT EXISTS events_type ON events(type, seq);
CREATE TABLE IF NOT EXISTS payloads (digest TEXT PRIMARY KEY, nonce BLOB NOT NULL, ciphertext BLOB NOT NULL, tag BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS segments (
  id TEXT PRIMARY KEY,
  first_seq INTEGER NOT NULL,
  last_seq INTEGER NOT NULL,
  first_prev_hash TEXT NOT NULL,
  last_hash TEXT NOT NULL,
  count INTEGER NOT NULL,
  sealed_at TEXT NOT NULL,
  key_id TEXT NOT NULL,
  signature TEXT NOT NULL,
  shipped_at TEXT,
  receipt TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS segments_first ON segments(first_seq);
-- A checkpoint is recorded here (signed) before it is shipped, so a retry after a crash ships the same bytes.
CREATE TABLE IF NOT EXISTS checkpoints (day TEXT PRIMARY KEY, head_seq INTEGER NOT NULL, head_hash TEXT NOT NULL, created_at TEXT NOT NULL, key_id TEXT NOT NULL, signature TEXT NOT NULL, receipt TEXT);
-- Where retention removed history up to, signed by the instance key.
CREATE TABLE IF NOT EXISTS anchors (
  through_seq INTEGER PRIMARY KEY,
  last_hash TEXT NOT NULL,
  last_ts TEXT NOT NULL,
  summary_id TEXT NOT NULL,
  summary_ref TEXT NOT NULL,
  created_at TEXT NOT NULL,
  key_id TEXT NOT NULL,
  signature TEXT NOT NULL
);
-- Custody objects retention has summarised but custody hasn't confirmed removing yet (retried until it has).
CREATE TABLE IF NOT EXISTS custody_expiry (kind TEXT NOT NULL, ref TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (kind, ref));
-- Public timestamps of the head (OpenTimestamps): the checkpoint text stamped and its detached .ots proof.
CREATE TABLE IF NOT EXISTS timestamps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  head_seq INTEGER NOT NULL,
  head_hash TEXT NOT NULL,
  text TEXT NOT NULL,
  ots BLOB NOT NULL,
  status TEXT NOT NULL,
  bitcoin_height INTEGER,
  created_at TEXT NOT NULL,
  upgraded_at TEXT
);

-- Events never change, except being placed in their segment once. Only what retention has summarised may be removed.
CREATE TRIGGER IF NOT EXISTS events_immutable BEFORE UPDATE ON events
WHEN NOT (OLD.segment_id IS NULL AND NEW.segment_id IS NOT NULL AND NEW.seq = OLD.seq AND NEW.id = OLD.id AND NEW.ts = OLD.ts
  AND NEW.ts_ms = OLD.ts_ms AND NEW.type = OLD.type AND NEW.actor = OLD.actor AND NEW.chain = OLD.chain AND NEW.subject IS OLD.subject
  AND NEW.external = OLD.external AND NEW.payload_digest IS OLD.payload_digest AND NEW.prev_hash = OLD.prev_hash AND NEW.hash = OLD.hash)
BEGIN SELECT RAISE(ABORT, 'history events are immutable'); END;
CREATE TRIGGER IF NOT EXISTS events_append_only BEFORE DELETE ON events
WHEN OLD.seq > (SELECT COALESCE(MAX(through_seq), 0) FROM anchors)
BEGIN SELECT RAISE(ABORT, 'history events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS segments_immutable BEFORE UPDATE ON segments
WHEN NOT (OLD.shipped_at IS NULL AND NEW.shipped_at IS NOT NULL AND NEW.id = OLD.id AND NEW.first_seq = OLD.first_seq AND NEW.last_seq = OLD.last_seq
  AND NEW.first_prev_hash = OLD.first_prev_hash AND NEW.last_hash = OLD.last_hash AND NEW.count = OLD.count AND NEW.sealed_at = OLD.sealed_at
  AND NEW.key_id = OLD.key_id AND NEW.signature = OLD.signature)
BEGIN SELECT RAISE(ABORT, 'sealed segments are immutable'); END;
CREATE TRIGGER IF NOT EXISTS segments_append_only BEFORE DELETE ON segments
WHEN OLD.last_seq > (SELECT COALESCE(MAX(through_seq), 0) FROM anchors)
BEGIN SELECT RAISE(ABORT, 'sealed segments are append-only'); END;
CREATE TRIGGER IF NOT EXISTS anchors_immutable BEFORE UPDATE ON anchors BEGIN SELECT RAISE(ABORT, 'anchors are immutable'); END;
CREATE TRIGGER IF NOT EXISTS anchors_permanent BEFORE DELETE ON anchors BEGIN SELECT RAISE(ABORT, 'anchors are permanent'); END;
`;

// A 64 KB message can be six times that as JSON (\u escapes), and an event may carry it more than once (an edit beside
// its original): sized for that, with room for the rest of the event (QC14-4).
const MAX_PAYLOAD_BYTES = 1024 * 1024;
const TYPE_PATTERN = /^[a-z][a-z_]{1,30}\.[a-z][a-z_]{1,30}$/;

export function genesisHash(instanceId: string): string {
  return sha256hex(`tensorsquare-history-genesis:${instanceId}`);
}

function eventHash(e: Omit<ShippedEvent, 'hash'>): string {
  return sha256hex(
    canonicalJson({
      v: 1,
      seq: e.seq,
      id: e.id,
      ts: e.ts,
      type: e.type,
      actor: e.actor,
      chain: e.chain,
      subject: e.subject,
      external: e.external,
      payload_digest: e.payload_digest,
      prev_hash: e.prev_hash,
    }),
  );
}

/** What a segment's signature covers: exactly these fields (a row carries more, such as its shipping receipt). */
function segmentStatement(instanceId: string, s: Pick<SegmentRow, 'id' | 'first_seq' | 'last_seq' | 'first_prev_hash' | 'last_hash' | 'count' | 'sealed_at' | 'key_id'>): string {
  return canonicalJson({
    v: 1,
    kind: 'segment',
    instance_id: instanceId,
    id: s.id,
    first_seq: s.first_seq,
    last_seq: s.last_seq,
    first_prev_hash: s.first_prev_hash,
    last_hash: s.last_hash,
    count: s.count,
    sealed_at: s.sealed_at,
    key_id: s.key_id,
  });
}

function checkpointStatement(c: Omit<CheckpointObject, 'signature'>): string {
  return canonicalJson({
    v: 1,
    kind: 'checkpoint',
    instance_id: c.instance_id,
    day: c.day,
    head_seq: c.head_seq,
    head_hash: c.head_hash,
    created_at: c.created_at,
    key_id: c.key_id,
  });
}

function anchorStatement(instanceId: string, a: Omit<AnchorRow, 'signature'>): string {
  // QC-ab4-14: a v3 anchor also signs the retention in force when it was made, so raising the retention later never makes
  // history condensed under the old one look condensed too early.
  if (a.v === 3) {
    return canonicalJson({
      v: 3,
      kind: 'retention_anchor',
      instance_id: instanceId,
      from_seq: a.from_seq ?? null,
      prev_anchor: a.prev_anchor ?? null,
      through_seq: a.through_seq,
      last_hash: a.last_hash,
      last_ts: a.last_ts,
      summary_id: a.summary_id,
      summary_ref: a.summary_ref,
      created_at: a.created_at,
      key_id: a.key_id,
      retention_days: a.retention_days ?? null,
    });
  }
  // M1-24: a v2 anchor signs its place in the chain of anchors too.
  if (a.v === 2) {
    return canonicalJson({
      v: 2,
      kind: 'retention_anchor',
      instance_id: instanceId,
      from_seq: a.from_seq ?? null,
      prev_anchor: a.prev_anchor ?? null,
      through_seq: a.through_seq,
      last_hash: a.last_hash,
      last_ts: a.last_ts,
      summary_id: a.summary_id,
      summary_ref: a.summary_ref,
      created_at: a.created_at,
      key_id: a.key_id,
    });
  }
  return canonicalJson({
    v: 1,
    kind: 'retention_anchor',
    instance_id: instanceId,
    through_seq: a.through_seq,
    last_hash: a.last_hash,
    last_ts: a.last_ts,
    summary_id: a.summary_id,
    summary_ref: a.summary_ref,
    created_at: a.created_at,
    key_id: a.key_id,
  });
}

/** What the next anchor names as the one before it (M1-24): the digest of this one's signed statement. */
/** A stored custody receipt, or 'unreadable' when it isn't one (QC-ab4-5: Verify names it rather than throwing). */
function receiptOf(text: string): CustodyReceipt | 'unreadable' {
  try {
    const r = JSON.parse(text) as unknown;
    return r && typeof r === 'object' && typeof (r as { digest?: unknown }).digest === 'string' ? (r as CustodyReceipt) : 'unreadable';
  } catch {
    return 'unreadable';
  }
}

/**
 * The retention an anchor was made under, in days (QC-ab4-14): a v3 anchor's own (signed); for an older one, which didn't
 * record it, the retention now but never more than 30 days (the default every Square ran with until anchors recorded
 * it), so raising the retention never invalidates history condensed before.
 */
function anchorRetentionDays(a: AnchorRow, currentDays: number): number {
  if (a.v === 3 && Number.isInteger(a.retention_days) && (a.retention_days as number) >= 1) return a.retention_days as number;
  return Math.min(currentDays, 30);
}

function anchorDigest(instanceId: string, a: AnchorRow): string {
  const { signature: _s, ...body } = a;
  return sha256hex(anchorStatement(instanceId, body));
}

/** The text a public timestamp stamps: anyone holding it and its .ots proof can check it with `ots verify`. */
/** The most segments one retention summary covers (QC5-11). */
export const MAX_SEGMENTS_PER_SUMMARY = 200;

export function stampText(instanceId: string, headSeq: number, headHash: string, at: string): string {
  return `TensorSquare history checkpoint\ninstance: ${instanceId}\nsequence: ${headSeq}\nhead: ${headHash}\ntime: ${at}\n`;
}

function toShipped(r: EventRow): ShippedEvent {
  return {
    seq: r.seq,
    id: r.id,
    ts: r.ts,
    type: r.type,
    actor: r.actor,
    chain: JSON.parse(r.chain) as string[],
    subject: r.subject,
    external: r.external === 1,
    payload_digest: r.payload_digest,
    prev_hash: r.prev_hash,
    hash: r.hash,
  };
}

function dayOf(iso: string): string {
  return iso.slice(0, 10);
}

export interface JournalOptions {
  file: string;
  instanceId: string;
  keys: HistoryKeys;
  custody: CustodyAdapter;
  limits?: Partial<JournalLimits>;
  timestamps?: TimestampOptions;
  /** Milliseconds since the epoch; tests move it. */
  clock?: () => number;
  /** The database file must already exist (a container after its first start, A2): it is never created. */
  mustExist?: boolean;
}

export class Journal {
  readonly db: Database.Database;
  readonly instanceId: string;
  readonly limits: JournalLimits;
  readonly custody: CustodyAdapter;
  readonly timestamps: TimestampOptions;
  readonly #keys: HistoryKeys;
  readonly #clock: () => number;

  constructor(opts: JournalOptions) {
    if (opts.file !== ':memory:' && !opts.mustExist) fs.mkdirSync(path.dirname(opts.file), { recursive: true });
    // In a container after its first start (A2): opened, never created (QC-a2-rc2-3).
    this.db = new Database(opts.file, { fileMustExist: !!opts.mustExist });
    this.db.pragma('journal_mode = WAL');
    // An admitted event survives a power cut: history is the one file that pays for a full sync on every commit.
    this.db.pragma('synchronous = FULL');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('secure_delete = ON');
    this.#migrate();
    this.instanceId = opts.instanceId;
    this.#keys = opts.keys;
    this.custody = opts.custody;
    this.limits = { ...DEFAULT_LIMITS, ...opts.limits };
    this.timestamps = opts.timestamps ?? { enabled: false };
    this.#clock = opts.clock ?? Date.now;
    const existing = this.db.prepare("SELECT v FROM meta WHERE k = 'instance_id'").get() as { v: string } | undefined;
    if (!existing) this.db.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('instance_id', ?)").run(opts.instanceId);
    else if (existing.v !== opts.instanceId) throw new Error('history.db belongs to another instance');
  }

  close(): void {
    this.db.close();
  }

  /**
   * history.db's schema, versioned in meta('schema_version'). Version 1 is the first deployed schema; any later change
   * is a new numbered step here (never an edit to SCHEMA), so an existing history.db is upgraded in place.
   */
  #migrate(): void {
    const STEPS: ((db: Database.Database) => void)[] = [
      (db) => db.exec(SCHEMA),
      // 2 (QC4-11): the summary retention is about to hand over, kept until its anchor commits, so a retry after a crash
      // hands over the very same summary (same id, same range) instead of a second one.
      (db) => db.exec('CREATE TABLE retention_intents (first_seq INTEGER PRIMARY KEY, last_seq INTEGER NOT NULL, summary TEXT NOT NULL, created_at TEXT NOT NULL)'),
      // 3 (M1-24): retention anchors chained to each other (v2): the first event each covers and the previous one's
      // digest, signed with it. Anchors made before stay v1 and are checked as before.
      (db) => db.exec('ALTER TABLE anchors ADD COLUMN v INTEGER NOT NULL DEFAULT 1; ALTER TABLE anchors ADD COLUMN from_seq INTEGER; ALTER TABLE anchors ADD COLUMN prev_anchor TEXT;'),
      // 4 (QC-ab4-14): v3 anchors carry the retention in force when they were made, signed with them.
      (db) => db.exec('ALTER TABLE anchors ADD COLUMN retention_days INTEGER;'),
    ];
    this.db
      .transaction(() => {
        this.db.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
        const have = Number((this.db.prepare("SELECT v FROM meta WHERE k = 'schema_version'").get() as { v: string } | undefined)?.v ?? '0');
        if (have > STEPS.length) throw new Error(`history.db is from a newer version (schema ${have}); this build knows ${STEPS.length}`);
        for (let v = have + 1; v <= STEPS.length; v++) {
          STEPS[v - 1]!(this.db);
          this.db.prepare("INSERT INTO meta (k, v) VALUES ('schema_version', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(String(v));
        }
      })
      .immediate();
  }

  #now(): string {
    return new Date(this.#clock()).toISOString();
  }

  // Payloads

  #digest(canonical: string): string {
    return createHmac('sha256', this.#keys.macKey).update(canonical).digest('hex');
  }

  #storePayload(payload: unknown): string {
    const canonical = canonicalJson(payload);
    if (Buffer.byteLength(canonical) > MAX_PAYLOAD_BYTES) throw new SquareError('PAYLOAD_TOO_LARGE', 'That is too large to record.');
    const digest = this.#digest(canonical);
    if (this.db.prepare('SELECT 1 FROM payloads WHERE digest = ?').get(digest)) return digest;
    const nonce = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.#keys.payloadKey, nonce);
    c.setAAD(Buffer.from(digest));
    const ciphertext = Buffer.concat([c.update(canonical, 'utf8'), c.final()]);
    this.db.prepare('INSERT OR IGNORE INTO payloads (digest, nonce, ciphertext, tag) VALUES (?, ?, ?, ?)').run(digest, nonce, ciphertext, c.getAuthTag());
    return digest;
  }

  #openPayload(row: PayloadRow): { ok: true; value: unknown } | { ok: false } {
    try {
      const d = createDecipheriv('aes-256-gcm', this.#keys.payloadKey, row.nonce);
      d.setAAD(Buffer.from(row.digest));
      d.setAuthTag(row.tag);
      const canonical = Buffer.concat([d.update(row.ciphertext), d.final()]).toString('utf8');
      if (this.#digest(canonical) !== row.digest) return { ok: false };
      return { ok: true, value: JSON.parse(canonical) };
    } catch {
      return { ok: false };
    }
  }

  readPayload(digest: string | null): unknown {
    if (!digest) return null;
    const row = this.db.prepare('SELECT * FROM payloads WHERE digest = ?').get(digest) as PayloadRow | undefined;
    if (!row) return null;
    const p = this.#openPayload(row);
    return p.ok ? p.value : null;
  }

  // Appending

  /** Appends one event, durably, in its own transaction. Concurrent writers (the worker) are serialised by SQLite. */
  append(input: EventInput): AppendedEvent {
    if (!TYPE_PATTERN.test(input.type)) throw new Error(`Invalid event type ${input.type}`);
    if (input.chain.length === 0 || input.chain[input.chain.length - 1] !== input.actor) throw new Error('The delegation chain must end with the actor');
    const run = this.db.transaction((): AppendedEvent => {
      const head = this.#head();
      const ms = this.#clock();
      const e: Omit<ShippedEvent, 'hash'> = {
        seq: head.seq + 1,
        id: newId('event'),
        ts: new Date(ms).toISOString(),
        type: input.type,
        actor: input.actor,
        chain: input.chain,
        subject: input.subject ?? null,
        external: input.external === true,
        payload_digest: input.payload === undefined ? null : this.#storePayload(input.payload),
        prev_hash: head.hash,
      };
      const hash = eventHash(e);
      this.db
        .prepare(
          'INSERT INTO events (seq, id, ts, ts_ms, type, actor, chain, subject, external, payload_digest, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(e.seq, e.id, e.ts, ms, e.type, e.actor, JSON.stringify(e.chain), e.subject, e.external ? 1 : 0, e.payload_digest, e.prev_hash, hash);
      return { seq: e.seq, id: e.id, ts: e.ts, hash };
    });
    return run.immediate();
  }

  #head(): { seq: number; hash: string } {
    const last = this.db.prepare('SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1').get() as { seq: number; hash: string } | undefined;
    if (last) return last;
    const anchor = this.#anchor();
    return anchor ? { seq: anchor.through_seq, hash: anchor.last_hash } : { seq: 0, hash: genesisHash(this.instanceId) };
  }

  #anchor(): AnchorRow | undefined {
    return this.db.prepare('SELECT * FROM anchors ORDER BY through_seq DESC LIMIT 1').get() as AnchorRow | undefined;
  }

  #lag(): { count: number; oldestMs: number | null } {
    const r = this.db
      .prepare('SELECT COUNT(*) AS n, MIN(e.ts_ms) AS oldest FROM events e LEFT JOIN segments s ON s.id = e.segment_id WHERE s.shipped_at IS NULL')
      .get() as { n: number; oldest: number | null };
    return { count: r.n, oldestMs: r.oldest };
  }

  /** Whether covered traffic may go ahead: history not yet in custody stays within 30 s and 2,000 events. */
  lagExceeded(): boolean {
    const lag = this.#lag();
    if (lag.count >= this.limits.lagEvents) return true;
    return lag.oldestMs !== null && this.#clock() - lag.oldestMs > this.limits.lagSec * 1000;
  }

  assertLagWithinBounds(): void {
    if (this.lagExceeded()) {
      throw new SquareError('CUSTODY_LAG', 'History is waiting to reach custody, so new messages are paused for a moment. Try again shortly.', { retryAfterSec: 5 });
    }
  }

  /**
   * Appends an external effect and returns only once its segment is in custody. If custody can't be
   * reached, the event stays recorded locally and the effect must not happen: the caller gets CUSTODY_LAG.
   */
  async admitExternal(input: EventInput): Promise<AppendedEvent & { receipt: CustodyReceipt }> {
    const ev = this.append({ ...input, external: true });
    this.sealDue(true);
    try {
      await this.shipPending();
    } catch {
      throw new SquareError('CUSTODY_LAG', "History couldn't reach custody, so this wasn't done. Try again shortly.", { retryAfterSec: 10 });
    }
    const seg = this.db
      .prepare('SELECT s.receipt FROM events e JOIN segments s ON s.id = e.segment_id WHERE e.seq = ? AND s.shipped_at IS NOT NULL')
      .get(ev.seq) as { receipt: string } | undefined;
    if (!seg) throw new SquareError('CUSTODY_LAG', "History couldn't reach custody, so this wasn't done. Try again shortly.", { retryAfterSec: 10 });
    return { ...ev, receipt: JSON.parse(seg.receipt) as CustodyReceipt };
  }

  // Sealing and shipping

  /**
   * Seals unsealed events into signed segments of up to 500 when the oldest has waited 10 s or 500 are waiting
   * (or at once, with force). Returns the new segment ids.
   */
  sealDue(force = false): string[] {
    const run = this.db.transaction((): string[] => {
      const made: string[] = [];
      for (;;) {
        const waiting = this.db.prepare('SELECT * FROM events WHERE segment_id IS NULL ORDER BY seq LIMIT ?').all(this.limits.sealMaxEvents) as EventRow[];
        if (waiting.length === 0) break;
        // Within the byte bound too (QC60-1): the events whose payloads (each counted once, as shipped) fit, at least one.
        const maxBytes = this.limits.sealMaxBytes ?? DEFAULT_LIMITS.sealMaxBytes!;
        const sizeOf = this.db.prepare('SELECT length(ciphertext) AS n FROM payloads WHERE digest = ?');
        const counted = new Set<string>();
        let bytes = 0;
        let rows = waiting;
        for (let i = 0; i < waiting.length; i++) {
          const d = waiting[i]!.payload_digest;
          if (d && !counted.has(d)) {
            counted.add(d);
            bytes += ((sizeOf.get(d) as { n: number } | undefined)?.n ?? 0) * 2;
          }
          if (i > 0 && bytes > maxBytes) {
            rows = waiting.slice(0, i);
            break;
          }
        }
        const cut = rows.length < waiting.length;
        const due = force || cut || rows.length >= this.limits.sealMaxEvents || this.#clock() - rows[0]!.ts_ms >= this.limits.sealEverySec * 1000;
        if (!due) break;
        const first = rows[0]!;
        const last = rows[rows.length - 1]!;
        const seg = {
          id: newId('segment'),
          first_seq: first.seq,
          last_seq: last.seq,
          first_prev_hash: first.prev_hash,
          last_hash: last.hash,
          count: rows.length,
          sealed_at: this.#now(),
          key_id: this.#keys.keyId,
        };
        const signature = sign(null, Buffer.from(segmentStatement(this.instanceId, seg)), this.#keys.signingKey).toString('base64');
        this.db
          .prepare('INSERT INTO segments (id, first_seq, last_seq, first_prev_hash, last_hash, count, sealed_at, key_id, signature) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(seg.id, seg.first_seq, seg.last_seq, seg.first_prev_hash, seg.last_hash, seg.count, seg.sealed_at, seg.key_id, signature);
        this.db.prepare('UPDATE events SET segment_id = ? WHERE seq BETWEEN ? AND ? AND segment_id IS NULL').run(seg.id, seg.first_seq, seg.last_seq);
        made.push(seg.id);
        if (!cut && rows.length < this.limits.sealMaxEvents) break;
      }
      return made;
    });
    return run.immediate();
  }

  #segmentObject(s: SegmentRow): SegmentObject {
    const events = (this.db.prepare('SELECT * FROM events WHERE segment_id = ? ORDER BY seq').all(s.id) as EventRow[]).map(toShipped);
    const digests = [...new Set(events.map((e) => e.payload_digest).filter((d): d is string => d !== null))];
    const payloads = digests.map((d) => {
      const p = this.db.prepare('SELECT * FROM payloads WHERE digest = ?').get(d) as PayloadRow | undefined;
      if (!p) throw new Error(`payload ${d.slice(0, 12)} is missing`);
      return { digest: d, nonce: p.nonce.toString('base64'), ciphertext: p.ciphertext.toString('base64'), tag: p.tag.toString('base64') };
    });
    return {
      v: 1,
      instance_id: this.instanceId,
      segment: {
        id: s.id,
        first_seq: s.first_seq,
        last_seq: s.last_seq,
        first_prev_hash: s.first_prev_hash,
        last_hash: s.last_hash,
        count: s.count,
        sealed_at: s.sealed_at,
        key_id: s.key_id,
        signature: s.signature,
      },
      events,
      payloads,
    };
  }

  /** Copies every sealed, unshipped segment to custody, oldest first. Returns how many were shipped. */
  async shipPending(): Promise<number> {
    const pending = this.db.prepare('SELECT * FROM segments WHERE shipped_at IS NULL ORDER BY first_seq').all() as SegmentRow[];
    let n = 0;
    for (const s of pending) {
      const receipt = await this.custody.putSegment(this.#segmentObject(s));
      this.db.prepare('UPDATE segments SET shipped_at = ?, receipt = ? WHERE id = ? AND shipped_at IS NULL').run(this.#now(), JSON.stringify(receipt), s.id);
      n++;
    }
    return n;
  }

  /**
   * Writes today's signed checkpoint (the head) to custody, once a day. It is recorded here first and shipped after, so
   * a crash in between is retried with exactly the same bytes (custody's write-once file then matches).
   */
  async checkpoint(): Promise<CheckpointObject | null> {
    type Row = { day: string; head_seq: number; head_hash: string; created_at: string; key_id: string; signature: string; receipt: string | null };
    const ship = async (r: Row): Promise<CheckpointObject> => {
      const cp: CheckpointObject = { v: 1, instance_id: this.instanceId, day: r.day, head_seq: r.head_seq, head_hash: r.head_hash, created_at: r.created_at, key_id: r.key_id, signature: r.signature };
      const receipt = await this.custody.putCheckpoint(cp);
      this.db.prepare('UPDATE checkpoints SET receipt = ? WHERE day = ? AND receipt IS NULL').run(JSON.stringify(receipt), r.day);
      return cp;
    };
    // Earlier days' checkpoints still waiting (a crash, custody down at midnight) go first, with their recorded bytes.
    const day = dayOf(this.#now());
    for (const old of this.db.prepare('SELECT * FROM checkpoints WHERE receipt IS NULL AND day < ? ORDER BY day').all(day) as Row[]) await ship(old);
    let row = this.db.prepare('SELECT * FROM checkpoints WHERE day = ?').get(day) as Row | undefined;
    if (row?.receipt) return null;
    if (!row) {
      const head = this.#head();
      const body: Omit<CheckpointObject, 'signature'> = { v: 1, instance_id: this.instanceId, day, head_seq: head.seq, head_hash: head.hash, created_at: this.#now(), key_id: this.#keys.keyId };
      const signature = sign(null, Buffer.from(checkpointStatement(body)), this.#keys.signingKey).toString('base64');
      this.db.prepare('INSERT OR IGNORE INTO checkpoints (day, head_seq, head_hash, created_at, key_id, signature) VALUES (?, ?, ?, ?, ?, ?)').run(day, head.seq, head.hash, body.created_at, body.key_id, signature);
      row = this.db.prepare('SELECT * FROM checkpoints WHERE day = ?').get(day) as typeof row;
    }
    return ship(row!);
  }

  // Public timestamps (OpenTimestamps)

  /**
   * Stamps the head publicly when it has moved and the last stamp is an hour old (or with force). Only a salted hash of
   * the checkpoint text leaves the server. Returns the new stamp, or null when none was due or timestamps are off.
   */
  async stampHead(force = false): Promise<StampView | null> {
    if (!this.timestamps.enabled) return null;
    const head = this.#head();
    if (head.seq === 0) return null;
    const last = this.db.prepare('SELECT * FROM timestamps ORDER BY id DESC LIMIT 1').get() as StampRow | undefined;
    if (last && last.head_seq === head.seq) return null;
    if (!force && last && this.#clock() - Date.parse(last.created_at) < this.limits.stampEverySec * 1000) return null;
    const at = this.#now();
    const text = stampText(this.instanceId, head.seq, head.hash, at);
    const digest = Buffer.from(sha256hex(text), 'hex');
    const { ts } = await stampDigest(digest, { fetch: this.timestamps.fetch, calendars: this.timestamps.calendars });
    const ots = detachedFile(digest, ts);
    const r = this.db.prepare("INSERT INTO timestamps (head_seq, head_hash, text, ots, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)").run(head.seq, head.hash, text, ots, at);
    return this.#stampView(this.db.prepare('SELECT * FROM timestamps WHERE id = ?').get(r.lastInsertRowid) as StampRow);
  }

  /**
   * Asks the calendars for completed (Bitcoin-anchored) proofs of pending stamps: oldest first, a few at a time, and
   * within a time budget per pass (default 60 s) so it never runs long. Returns how many became anchored.
   */
  async upgradeStamps(opts: { budgetMs?: number; concurrency?: number } = {}): Promise<number> {
    if (!this.timestamps.enabled) return 0;
    const rows = this.db
      .prepare("SELECT * FROM timestamps WHERE status = 'pending' AND (upgraded_at IS NULL OR upgraded_at <= ?) ORDER BY id LIMIT 50")
      .all(new Date(this.#clock() - 30 * 60_000).toISOString()) as StampRow[];
    const until = Date.now() + (opts.budgetMs ?? 60_000);
    const width = Math.max(1, opts.concurrency ?? 5);
    let anchored = 0;
    for (let i = 0; i < rows.length && Date.now() < until; i += width) {
      await Promise.all(
        rows.slice(i, i + width).map(async (row) => {
          const { digest, ts } = parseDetached(row.ots);
          const changed = await upgradeTimestamp(ts, digest, { fetch: this.timestamps.fetch });
          const btc = bitcoinAttestations(ts, digest);
          const ots = changed ? detachedFile(digest, ts) : row.ots;
          if (btc.length > 0) anchored++;
          this.db
            .prepare('UPDATE timestamps SET ots = ?, status = ?, bitcoin_height = ?, upgraded_at = ? WHERE id = ?')
            .run(ots, btc.length > 0 ? 'anchored' : 'pending', btc.length > 0 ? Math.min(...btc.map((b) => b.height)) : null, this.#now(), row.id);
        }),
      );
    }
    return anchored;
  }

  #stampView(r: StampRow): StampView {
    return { id: r.id, head_seq: r.head_seq, head_hash: r.head_hash, created_at: r.created_at, status: r.status, bitcoin_height: r.bitcoin_height, ots_bytes: r.ots.length };
  }

  listStamps(): StampView[] {
    return (this.db.prepare('SELECT * FROM timestamps ORDER BY id').all() as StampRow[]).map((r) => this.#stampView(r));
  }

  /** A stamp's checkpoint text and its .ots proof (for a witness, which keeps both). */
  stampFiles(id: number): { text: string; ots: Buffer } | null {
    const r = this.db.prepare('SELECT text, ots FROM timestamps WHERE id = ?').get(id) as { text: string; ots: Buffer } | undefined;
    return r ?? null;
  }

  // Reading

  /** The signed retention anchors (what was condensed, and where its summary went): an export carries them (QC24-9). */
  listAnchors(): Record<string, unknown>[] {
    return this.db.prepare('SELECT * FROM anchors ORDER BY through_seq').all() as Record<string, unknown>[];
  }

  status(): JournalStatus {
    const head = this.#head();
    const unsealed = (this.db.prepare('SELECT COUNT(*) AS n FROM events WHERE segment_id IS NULL').get() as { n: number }).n;
    const lag = this.#lag();
    const cp = this.db.prepare('SELECT day FROM checkpoints ORDER BY day DESC LIMIT 1').get() as { day: string } | undefined;
    const lastStamp = this.db.prepare('SELECT * FROM timestamps ORDER BY id DESC LIMIT 1').get() as StampRow | undefined;
    const pendingStamps = (this.db.prepare("SELECT COUNT(*) AS n FROM timestamps WHERE status = 'pending'").get() as { n: number }).n;
    return {
      head_seq: head.seq,
      head_hash: head.hash,
      unsealed,
      unshipped: lag.count,
      oldest_unshipped_age_sec: lag.oldestMs === null ? null : Math.max(0, Math.round((this.#clock() - lag.oldestMs) / 1000)),
      lag_exceeded: this.lagExceeded(),
      custody: { kind: this.custody.kind, label: this.custody.label },
      last_checkpoint_day: cp?.day ?? null,
      pruned_through_seq: this.#prunedThrough(),
      retention_days: this.limits.retentionDays,
      timestamps: { enabled: this.timestamps.enabled, last: lastStamp ? this.#stampView(lastStamp) : null, pending: pendingStamps },
    };
  }

  #prunedThrough(): number {
    return (this.db.prepare('SELECT COALESCE(MAX(through_seq), 0) AS n FROM anchors').get() as { n: number }).n;
  }

  /** The newest retention anchor's reach, only if that anchor is signed by this instance and was made for old enough history. */
  #authenticPrunedThrough(): number {
    const a = this.db.prepare('SELECT * FROM anchors ORDER BY through_seq DESC LIMIT 1').get() as AnchorRow | undefined;
    if (!a) return 0;
    const { signature, ...body } = a;
    const sigOk = verifySig(null, Buffer.from(anchorStatement(this.instanceId, body)), this.#keys.verifyKey, Buffer.from(signature, 'base64'));
    const oldEnough = Date.parse(a.last_ts) + anchorRetentionDays(a, this.limits.retentionDays) * 86_400_000 <= Date.parse(a.created_at);
    return sigOk && oldEnough ? a.through_seq : 0;
  }

  /** Sealed segments still held, with the SHA-256 of the custody file as it is now (for a witness's list). */
  async witnessList(): Promise<{ id: string; digest: string; first_seq: number; last_seq: number; sealed_at: string }[]> {
    const rows = this.db.prepare('SELECT id, first_seq, last_seq, sealed_at FROM segments WHERE shipped_at IS NOT NULL ORDER BY first_seq').all() as Pick<SegmentRow, 'id' | 'first_seq' | 'last_seq' | 'sealed_at'>[];
    const out = [];
    for (const r of rows) {
      const raw = await this.custody.rawSegment(r.id);
      if (raw) out.push({ ...r, digest: sha256hex(raw) });
    }
    return out;
  }

  /** Newest first. Owner-only: payloads are decrypted. */
  list(filter: { beforeSeq?: number; limit?: number; type?: string; actor?: string; subject?: string } = {}): EventView[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (filter.beforeSeq !== undefined) {
      where.push('e.seq < ?');
      args.push(filter.beforeSeq);
    }
    if (filter.type) {
      where.push('(e.type = ? OR e.type LIKE ?)');
      args.push(filter.type, `${filter.type}.%`);
    }
    if (filter.actor) {
      where.push('e.actor = ?');
      args.push(filter.actor);
    }
    if (filter.subject) {
      where.push('e.subject = ?');
      args.push(filter.subject);
    }
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const rows = this.db
      .prepare(`SELECT e.*, s.shipped_at FROM events e LEFT JOIN segments s ON s.id = e.segment_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY e.seq DESC LIMIT ?`)
      .all(...args, limit) as (EventRow & { shipped_at: string | null })[];
    return rows.map((r) => ({ ...toShipped(r), payload: this.readPayload(r.payload_digest), segment_id: r.segment_id, shipped: r.shipped_at !== null }));
  }

  // Verify

  /**
   * Recomputes the chain from the last retention anchor (or the start) up to the head as it was when Verify began,
   * checks every segment's signature and contents, every custody copy in full (events and encrypted payloads) against
   * its receipt, the retention anchors, the daily checkpoints and the public timestamps. With
   * checkBlocks, anchored timestamps are also checked against a Bitcoin block explorer. Nothing is silenced.
   */
  async verify(opts: { throughSeq?: number; checkBlocks?: boolean } = {}): Promise<VerifyReport> {
    const problems: VerifyProblem[] = [];
    // At most 500 listed; any past that are counted (QC62-1), so excusing listed ones can never make a report with
    // unlisted problems ok.
    let unlisted = 0;
    const add = (p: VerifyProblem) => {
      if (problems.length < 500) problems.push(p);
      else unlisted++;
    };
    const full = opts.throughSeq === undefined;
    // Custody is listed first; then everything local is read in one consistent snapshot (a read transaction), with
    // each shipped segment reduced to the digest of the object it should be in custody. Retention or shipping running
    // meanwhile can't change what this pass compares.
    const held = new Set(await this.custody.listSegments());
    const cps = await this.custody.listCheckpoints();
    const snap = this.db
      .transaction(() => {
        const head = this.#head();
        const asked = Math.min(opts.throughSeq ?? head.seq, head.seq);
        // A sealed segment crossing the range asked for is checked whole (QC24-6), never taken for one missing here.
        const crossing = (this.db.prepare('SELECT MAX(last_seq) AS m FROM segments WHERE first_seq <= ?').get(asked) as { m: number | null }).m;
        const upTo = Math.min(Math.max(asked, crossing ?? 0), head.seq);
        const anchors = this.db.prepare('SELECT * FROM anchors ORDER BY through_seq').all() as AnchorRow[];
        const pruned = anchors[anchors.length - 1]?.through_seq ?? 0;
        const local: VerifyProblem[] = [];
        let localUnlisted = 0;
        let expectSeq = pruned + 1;
        let expectPrev = anchors[anchors.length - 1]?.last_hash ?? genesisHash(this.instanceId);
        let checked = 0;
        // Only the hashes later checks look at (QC61-5: one per event would grow with history past the server's memory):
        // segment ends, checkpoint heads and timestamped heads; any other is read when asked for (hashAt below).
        const wanted = new Set<number>([
          ...(this.db.prepare('SELECT last_seq AS s FROM segments WHERE last_seq <= ?').all(upTo) as { s: number }[]).map((r) => r.s),
          ...(this.db.prepare('SELECT head_seq AS s FROM checkpoints').all() as { s: number }[]).map((r) => r.s),
          ...(this.db.prepare('SELECT head_seq AS s FROM timestamps').all() as { s: number }[]).map((r) => r.s),
        ]);
        const hashes = new Map<number, string>();
        const note = (p: VerifyProblem) => {
          if (local.length < 500) local.push(p);
          else localUnlisted++;
        };
        for (const r of this.db.prepare('SELECT * FROM events WHERE seq <= ? ORDER BY seq').iterate(upTo) as IterableIterator<EventRow>) {
          checked++;
          if (wanted.has(r.seq)) hashes.set(r.seq, r.hash);
          if (r.seq !== expectSeq) note({ kind: 'seq_gap', seq: r.seq, detail: `Expected event ${expectSeq}, found ${r.seq}` });
          if (r.prev_hash !== expectPrev) note({ kind: 'chain_break', seq: r.seq, detail: `Event ${r.seq} doesn't follow the one before it` });
          if (eventHash(toShipped(r)) !== r.hash) note({ kind: 'hash_mismatch', seq: r.seq, detail: `Event ${r.seq} was changed after it was recorded` });
          if (r.ts_ms !== Date.parse(r.ts)) note({ kind: 'timestamp_mismatch', seq: r.seq, detail: `Event ${r.seq}'s stored time doesn't match its recorded time` });
          if (r.payload_digest) {
            const p = this.db.prepare('SELECT * FROM payloads WHERE digest = ?').get(r.payload_digest) as PayloadRow | undefined;
            if (!p) note({ kind: 'payload_missing', seq: r.seq, detail: `The details of event ${r.seq} are missing` });
            else if (!this.#openPayload(p).ok) note({ kind: 'payload_mismatch', seq: r.seq, detail: `The details of event ${r.seq} were changed` });
          }
          expectSeq = r.seq + 1;
          expectPrev = r.hash;
        }
        const segs = (this.db.prepare('SELECT * FROM segments WHERE last_seq <= ? ORDER BY first_seq').all(upTo) as SegmentRow[]).filter((s) => s.last_seq > pruned);
        const segChecks = segs.map((s) => {
          const span = this.db.prepare('SELECT COUNT(*) AS n, MIN(seq) AS lo, MAX(seq) AS hi FROM events WHERE segment_id = ?').get(s.id) as { n: number; lo: number | null; hi: number | null };
          const firstPrev = (this.db.prepare('SELECT prev_hash FROM events WHERE seq = ?').get(s.first_seq) as { prev_hash: string } | undefined)?.prev_hash;
          const consistent = span.n === s.count && span.lo === s.first_seq && span.hi === s.last_seq && hashes.get(s.last_seq) === s.last_hash && firstPrev === s.first_prev_hash;
          // For every segment, shipped or not by the local record: if custody has a copy, it must be this.
          const obj = this.#segmentObjectOrNull(s);
          return { s, consistent, objectDigest: obj ? sha256hex(canonicalJson(obj)) : null };
        });
        return {
          head: head.seq,
          upTo,
          anchors,
          pruned,
          local,
          localUnlisted,
          checked,
          hashes,
          segChecks,
          localCheckpoints: this.db.prepare('SELECT * FROM checkpoints').all() as { day: string; head_seq: number; head_hash: string; created_at: string; key_id: string; signature: string; receipt: string | null }[],
          stamps: this.db.prepare('SELECT * FROM timestamps ORDER BY id').all() as StampRow[],
          lag: this.#lag().count,
        };
      })
      .deferred();
    const { upTo, pruned, hashes } = snap;
    // A hash the snapshot didn't keep (a custody checkpoint naming another head): read from the events, which only grow.
    const hashAt = (seq: number): string | undefined => hashes.get(seq) ?? (seq > pruned && seq <= upTo ? (this.db.prepare('SELECT hash FROM events WHERE seq = ?').get(seq) as { hash: string } | undefined)?.hash : undefined);
    for (const p of snap.local) add(p);

    // Retention anchors: signed by this instance, for history that was past its retention when removed.
    let prevAnchor = 0;
    let prevRow: AnchorRow | null = null;
    let chained = false;
    for (const a of snap.anchors) {
      const { signature, ...body } = a;
      const sigOk = verifySig(null, Buffer.from(anchorStatement(this.instanceId, body)), this.#keys.verifyKey, Buffer.from(signature, 'base64'));
      const oldEnough = Date.parse(a.last_ts) + anchorRetentionDays(a, this.limits.retentionDays) * 86_400_000 <= Date.parse(a.created_at);
      const notFuture = Date.parse(a.created_at) <= this.#clock() + 300_000;
      if (!sigOk || !oldEnough || !notFuture || a.through_seq <= prevAnchor) {
        add({ kind: 'anchor_invalid', seq: a.through_seq, detail: `History through event ${a.through_seq} was removed without a valid retention record` });
      }
      // M1-24: from the first chained (v2) anchor on, each follows the one before it exactly (the next event, and that
      // anchor's digest): one lost from the middle, or put back changed, breaks it. An unchained one after them is refused.
      if (a.v === 2 || a.v === 3) {
        chained = true;
        if (a.from_seq !== prevAnchor + 1 || a.prev_anchor !== (prevRow ? anchorDigest(this.instanceId, prevRow) : 'none')) {
          add({ kind: 'anchor_invalid', seq: a.through_seq, detail: `The retention record through event ${a.through_seq} doesn't follow the one before it: a record is missing or was changed` });
        }
      } else if (chained) {
        add({ kind: 'anchor_invalid', seq: a.through_seq, detail: `The retention record through event ${a.through_seq} is of an older kind than the one before it` });
      }
      prevAnchor = a.through_seq;
      prevRow = a;
    }

    // Segments: signature, contents, and their custody copy (by digest of the whole object, payloads included).
    let custodyChecked = 0;
    for (const { s, consistent, objectDigest } of snap.segChecks) {
      const ok = verifySig(null, Buffer.from(segmentStatement(this.instanceId, s)), this.#keys.verifyKey, Buffer.from(s.signature, 'base64'));
      if (!ok) add({ kind: 'signature_invalid', segment: s.id, detail: `Segment ${s.id} has an invalid signature` });
      if (!consistent) add({ kind: 'segment_mismatch', segment: s.id, detail: `Segment ${s.id} no longer matches the events it sealed` });
      // Read directly (not from the first listing, which a segment shipped just after it would be missing from), and
      // whatever the local shipping record says: clearing it must not stop the comparison.
      const raw = await this.custody.rawSegment(s.id);
      if (!raw) {
        if (s.shipped_at) add({ kind: 'custody_missing', segment: s.id, detail: `Custody has no copy of segment ${s.id}` });
        continue;
      }
      custodyChecked++;
      const receipt = s.receipt ? receiptOf(s.receipt) : null;
      // QC-ab4-5: a record of what custody acknowledged that can't be read is a problem Verify names, never an exception.
      if (receipt === 'unreadable') {
        add({ kind: 'custody_mismatch', segment: s.id, detail: `The record of what custody acknowledged for segment ${s.id} can't be read` });
        continue;
      }
      const rawDigest = sha256hex(raw);
      if ((receipt && rawDigest !== receipt.digest) || rawDigest !== objectDigest) {
        add({ kind: 'custody_mismatch', segment: s.id, detail: `Custody's copy of segment ${s.id} differs from history or from what custody acknowledged` });
      }
    }
    const local = new Set(snap.segChecks.map((x) => x.s.id));
    for (const id of held) {
      if (local.has(id)) continue;
      const remote = await this.custody.getSegment(id);
      if (!remote || remote.instance_id !== this.instanceId) continue;
      if (!full && remote.segment.first_seq > upTo) continue; // outside the range asked for
      if (remote.segment.last_seq <= pruned) {
        // Summarised: allowed only for history that was past retention when the anchor was made.
        const covering = snap.anchors.find((a) => a.through_seq >= remote.segment.last_seq);
        const newestTs = Math.max(...remote.events.map((e) => Date.parse(e.ts)));
        // QC-ab4-14: by the retention the covering anchor was made under, not the one in force now.
        const days = covering ? anchorRetentionDays(covering, this.limits.retentionDays) : this.limits.retentionDays;
        if (covering && newestTs + days * 86_400_000 > Date.parse(covering.created_at)) {
          add({ kind: 'anchor_invalid', segment: id, detail: `Segment ${id} was removed before its ${days} days were up` });
        }
        continue;
      }
      add({ kind: 'local_missing', segment: id, seq: remote.segment.first_seq, detail: `Events ${remote.segment.first_seq}–${remote.segment.last_seq} are in custody but missing here` });
    }

    // Checkpoints, both ways: every custody checkpoint names a head in the chain (one beyond the local head means
    // history was cut short), and every recorded checkpoint is in custody as acknowledged.
    const custodyDays = new Map(cps.filter((c) => c.instance_id === this.instanceId).map((c) => [c.day, c]));
    for (const cp of custodyDays.values()) {
      if (cp.head_seq <= pruned || (!full && cp.head_seq > upTo)) continue;
      const { signature, ...body } = cp;
      const sigOk = verifySig(null, Buffer.from(checkpointStatement(body)), this.#keys.verifyKey, Buffer.from(signature, 'base64'));
      if (cp.head_seq > snap.head) {
        add({ kind: 'local_missing', seq: cp.head_seq, detail: `The checkpoint of ${cp.day} names event ${cp.head_seq}, beyond the last event here (${snap.head})` });
      } else if (!sigOk || hashAt(cp.head_seq) !== cp.head_hash) {
        add({ kind: 'checkpoint_mismatch', seq: cp.head_seq, detail: `The checkpoint of ${cp.day} doesn't match event ${cp.head_seq}` });
      }
      if (!snap.localCheckpoints.some((l) => l.day === cp.day)) add({ kind: 'local_missing', seq: cp.head_seq, detail: `The checkpoint of ${cp.day} is in custody but its record here is gone` });
    }
    for (const l of snap.localCheckpoints) {
      // The local record is authenticated before any of its fields is trusted (its sequence decides whether it is
      // past retention): its signed statement, and the same object as custody's.
      const local: CheckpointObject = { v: 1, instance_id: this.instanceId, day: l.day, head_seq: l.head_seq, head_hash: l.head_hash, created_at: l.created_at, key_id: l.key_id, signature: l.signature };
      const { signature: localSig, ...localBody } = local;
      const sigOk = verifySig(null, Buffer.from(checkpointStatement(localBody)), this.#keys.verifyKey, Buffer.from(localSig, 'base64'));
      const summarised = sigOk && l.head_seq <= pruned;
      if (sigOk && !full && l.head_seq > upTo) continue;
      if (!sigOk || (!summarised && l.head_seq <= snap.head && hashAt(l.head_seq) !== l.head_hash)) {
        add({ kind: 'checkpoint_mismatch', seq: l.head_seq, detail: `The record of the checkpoint of ${l.day} was changed` });
      }
      if (!l.receipt) continue; // not shipped yet: shipped on the next pass, with these same bytes
      // Not in the first listing: it may have been shipped just after it; read it directly before calling it missing.
      const c = custodyDays.get(l.day) ?? (await this.custody.getCheckpoint(l.day).catch(() => null));
      const receipt = receiptOf(l.receipt);
      if (receipt === 'unreadable') {
        add({ kind: 'custody_mismatch', seq: l.head_seq, detail: `The record of what custody acknowledged for the checkpoint of ${l.day} can't be read` });
        continue;
      }
      // Past retention, custody may have let its copy go; one it still has must match.
      if (!c) {
        if (!summarised) add({ kind: 'custody_missing', seq: l.head_seq, detail: `Custody has no copy of the checkpoint of ${l.day}` });
      } else if (sha256hex(canonicalJson(c)) !== receipt.digest || canonicalJson(c) !== canonicalJson(local)) {
        add({ kind: 'custody_mismatch', seq: l.head_seq, detail: `Custody's checkpoint of ${l.day} differs from the record here or from what custody acknowledged` });
      }
    }

    // Public timestamps: each stamped head is in the chain (one beyond the local head means history was cut short),
    // the proof is for the stamped text, and with checkBlocks each Bitcoin attestation is checked against its block:
    // a block that can't be fetched leaves the result incomplete, one that disagrees (or doesn't exist) is a problem.
    const stamps = { checked: 0, anchored: 0, blocks_checked: 0, blocks_unavailable: 0 };
    for (const st of snap.stamps) {
      // The proof and the stamped text (which names the sequence) are checked before the sequence is trusted to place
      // the stamp past retention or outside the range asked for.
      let parsed: ReturnType<typeof parseDetached> | null = null;
      try {
        parsed = parseDetached(st.ots);
      } catch {
        parsed = null;
      }
      const proofOk = parsed !== null && parsed.digest.equals(Buffer.from(sha256hex(st.text), 'hex')) && st.text === stampText(this.instanceId, st.head_seq, st.head_hash, st.created_at);
      if (!proofOk) {
        add({ kind: 'stamp_mismatch', seq: st.head_seq, detail: `The public timestamp of ${st.created_at} doesn't match what was stamped` });
        continue;
      }
      if (st.head_seq <= pruned || (!full && st.head_seq > upTo)) continue;
      stamps.checked++;
      if (st.head_seq > snap.head) {
        add({ kind: 'local_missing', seq: st.head_seq, detail: `A public timestamp of ${st.created_at} names event ${st.head_seq}, beyond the last event here (${snap.head})` });
        continue;
      }
      if (hashAt(st.head_seq) !== st.head_hash || !proofOk) {
        add({ kind: 'stamp_mismatch', seq: st.head_seq, detail: `The public timestamp of event ${st.head_seq} (${st.created_at}) doesn't match history` });
        continue;
      }
      const btc = parsed ? bitcoinAttestations(parsed.ts, parsed.digest) : [];
      if (btc.length > 0) stamps.anchored++;
      if (opts.checkBlocks && btc[0]) {
        try {
          const t = await checkBitcoinBlock(btc[0].height, btc[0].merkleRoot, { fetch: this.timestamps.fetch, explorer: this.timestamps.explorer });
          if (t !== null) stamps.blocks_checked++;
          else stamps.blocks_unavailable++;
        } catch (e) {
          add({ kind: 'stamp_mismatch', seq: st.head_seq, detail: (e as Error).message });
        }
      }
    }

    // Retention may have committed while this pass ran (QC6-11): what it removed from custody is missing because it was
    // summarised, not tampered with. Only a newer anchor that authenticates (signed, and old enough) excuses it.
    const freshPruned = this.#authenticPrunedThrough();
    if (freshPruned > pruned) {
      const lastOf = new Map(snap.segChecks.map(({ s }) => [s.id, s.last_seq]));
      for (let i = problems.length - 1; i >= 0; i--) {
        const p = problems[i]!;
        if (p.kind !== 'custody_missing') continue;
        const upto = p.segment !== undefined ? lastOf.get(p.segment) : p.seq;
        if (upto !== undefined && upto <= freshPruned) problems.splice(i, 1);
      }
    }

    unlisted += snap.localUnlisted;
    if (unlisted > 0) problems.push({ kind: 'too_many_problems', detail: `${unlisted} more problem(s) not listed: fix those listed and verify again` });
    return {
      ok: problems.length === 0,
      complete: stamps.blocks_unavailable === 0,
      checked_events: snap.checked,
      checked_segments: snap.segChecks.length,
      custody_segments: custodyChecked,
      checkpoints: custodyDays.size,
      stamps,
      unshipped_events: snap.lag,
      problems,
      custody: { kind: this.custody.kind, label: this.custody.label },
      verified_at: this.#now(),
    };
  }

  #segmentObjectOrNull(s: SegmentRow): SegmentObject | null {
    try {
      return this.#segmentObject(s);
    } catch {
      return null;
    }
  }

  // Retention

  /**
   * History older than the retention period (30 days) is condensed into one summary, handed to the sink (TensorBank),
   * and only then removed here and in custody. Only whole, shipped segments go, oldest first, every event in them past
   * retention by its recorded (hashed) time, and only when the range verifies: evidence of tampering is never
   * summarised away. Custody removals that fail are retried later (retryCustodyExpiry).
   */
  async applyRetention(sink: RetentionSink): Promise<{ summary: HistorySummary | null; pruned: number; refused?: string }> {
    await this.retryCustodyExpiry();
    const cutoff = this.#clock() - this.limits.retentionDays * 86_400_000;
    const pruned = this.#prunedThrough();
    const candidates = this.db.prepare('SELECT * FROM segments WHERE last_seq > ? ORDER BY first_seq').all(pruned) as SegmentRow[];
    const eligible: SegmentRow[] = [];
    let next = pruned + 1;
    for (const s of candidates) {
      // One summary covers at most this many segments: it must fit what TensorBank files; the rest is the next pass's.
      if (eligible.length >= MAX_SEGMENTS_PER_SUMMARY) break;
      if (s.first_seq !== next || !s.shipped_at) break;
      const newest = (this.db.prepare('SELECT MAX(ts) AS ts FROM events WHERE seq BETWEEN ? AND ?').get(s.first_seq, s.last_seq) as { ts: string | null }).ts;
      if (newest === null || Date.parse(newest) >= cutoff) break;
      eligible.push(s);
      next = s.last_seq + 1;
    }
    if (eligible.length === 0) return { summary: null, pruned: 0 };
    // A summary handed over before a crash, whose anchor never committed: the same one again, over the same range.
    const intent = this.db.prepare('SELECT * FROM retention_intents WHERE first_seq = ?').get(pruned + 1) as { last_seq: number; summary: string } | undefined;
    if (intent) {
      const upto = eligible.findIndex((s) => s.last_seq === intent.last_seq);
      if (upto < 0) {
        // Its range no longer lines up with sealed segments here (it can't, unless history changed): started afresh.
        this.db.prepare('DELETE FROM retention_intents').run();
      } else eligible.splice(upto + 1);
    }
    const first = eligible[0]!;
    const last = eligible[eligible.length - 1]!;

    // What is verified is what is removed (QC23-4): the exact rows of the range, taken before the check and compared
    // again inside the transaction that removes them. A change at any point is either seen by the check or stops it.
    const fingerprint = this.#rangeFingerprint(first.first_seq, last.last_seq);
    // The full check, public timestamps' Bitcoin blocks included: what is about to be summarised away must verify
    // completely, or nothing is removed (QC12-7: a stamp whose block attestation is wrong would otherwise vanish with it).
    const report = await this.verify({ throughSeq: last.last_seq, checkBlocks: true });
    if (!report.ok) return { summary: null, pruned: 0, refused: 'History did not verify; nothing was removed.' };
    if (!report.complete) return { summary: null, pruned: 0, refused: 'A public timestamp couldn’t be checked against Bitcoin yet; nothing was removed (tried again next hour).' };

    // Another pass condensed it meanwhile (QC60-3): its work stands, this pass stops.
    if (this.#prunedThrough() !== pruned) return { summary: null, pruned: 0 };
    const rows = this.db.prepare('SELECT * FROM events WHERE seq BETWEEN ? AND ? ORDER BY seq').all(first.first_seq, last.last_seq) as EventRow[];
    if (rows.length === 0) return { summary: null, pruned: 0 };
    const byType: Record<string, number> = {};
    const byActor: Record<string, number> = {};
    const byDay: Record<string, number> = {};
    const subjects = new Set<string>();
    let external = 0;
    for (const r of rows) {
      byType[r.type] = (byType[r.type] ?? 0) + 1;
      byActor[r.actor] = (byActor[r.actor] ?? 0) + 1;
      byDay[dayOf(r.ts)] = (byDay[dayOf(r.ts)] ?? 0) + 1;
      if (r.subject) subjects.add(r.subject);
      if (r.external) external++;
    }
    const fresh: HistorySummary = {
      id: newId('summary'),
      instance_id: this.instanceId,
      from_ts: rows[0]!.ts,
      to_ts: rows[rows.length - 1]!.ts,
      first_seq: first.first_seq,
      last_seq: last.last_seq,
      first_prev_hash: first.first_prev_hash,
      last_hash: last.last_hash,
      segments: eligible.map((s) => s.id),
      events: rows.length,
      by_type: byType,
      by_actor: byActor,
      by_day: byDay,
      external_effects: external,
      subjects: subjects.size,
      verified: true,
      created_at: this.#now(),
    };
    // One summary per range, whichever pass gets here first (QC60-3: the worker's loop and worker:once may both run): the
    // range is claimed, with its one summary, in one IMMEDIATE transaction. A pass that finds it claimed reuses that
    // summary if it is the same range, and otherwise stops (the other pass is condensing it).
    const summary = this.db
      .transaction((): HistorySummary | null => {
        // Still not condensed by another process (QC61-2): its pruning commits the watermark, seen here under this lock.
        if (this.#prunedThrough() !== pruned) return null;
        const now = this.db.prepare('SELECT * FROM retention_intents WHERE first_seq = ?').get(first.first_seq) as { last_seq: number; summary: string } | undefined;
        if (now) return now.last_seq === last.last_seq ? (JSON.parse(now.summary) as HistorySummary) : null;
        this.db.prepare('DELETE FROM retention_intents').run();
        this.db.prepare('INSERT INTO retention_intents (first_seq, last_seq, summary, created_at) VALUES (?, ?, ?, ?)').run(fresh.first_seq, fresh.last_seq, JSON.stringify(fresh), fresh.created_at);
        return fresh;
      })
      .immediate();
    if (!summary) return { summary: null, pruned: 0 };
    const { ref } = await sink.deliver(summary);

    const cpDays = (this.db.prepare('SELECT day FROM checkpoints WHERE head_seq <= ?').all(last.last_seq) as { day: string }[]).map((r) => r.day);
    const removed = this.db
      .transaction((): number => {
        // Someone else pruned meanwhile: leave it to them.
        if (this.#prunedThrough() !== pruned) return 0;
        // Changed since it was verified: nothing is removed, and the next Verify sees the change.
        if (this.#rangeFingerprint(first.first_seq, last.last_seq) !== fingerprint) return -1;
        // M1-24: chained to the anchor before it (the newest, under this lock), so one lost from the middle is seen.
        const prev = this.#anchor();
        // QC-ab4-14: v3, with the retention it was made under (the cutoff above), signed with it.
        const body: Omit<AnchorRow, 'signature'> = {
          v: 3,
          retention_days: this.limits.retentionDays,
          from_seq: first.first_seq,
          prev_anchor: prev ? anchorDigest(this.instanceId, prev) : 'none',
          through_seq: last.last_seq,
          last_hash: last.last_hash,
          last_ts: rows[rows.length - 1]!.ts,
          summary_id: summary.id,
          summary_ref: ref,
          created_at: summary.created_at,
          key_id: this.#keys.keyId,
        };
        const signature = sign(null, Buffer.from(anchorStatement(this.instanceId, body)), this.#keys.signingKey).toString('base64');
        this.db
          .prepare('INSERT INTO anchors (through_seq, last_hash, last_ts, summary_id, summary_ref, created_at, key_id, signature, v, from_seq, prev_anchor, retention_days) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(body.through_seq, body.last_hash, body.last_ts, body.summary_id, body.summary_ref, body.created_at, body.key_id, signature, body.v, body.from_seq, body.prev_anchor, body.retention_days);
        const ins = this.db.prepare('INSERT OR IGNORE INTO custody_expiry (kind, ref, created_at) VALUES (?, ?, ?)');
        for (const s of eligible) ins.run('segment', s.id, body.created_at);
        for (const d of cpDays) ins.run('checkpoint', d, body.created_at);
        const n = this.db.prepare('DELETE FROM events WHERE seq <= ?').run(last.last_seq).changes;
        this.db.prepare('DELETE FROM segments WHERE last_seq <= ?').run(last.last_seq);
        this.db.prepare('DELETE FROM checkpoints WHERE head_seq <= ?').run(last.last_seq);
        this.db.prepare('DELETE FROM timestamps WHERE head_seq <= ?').run(last.last_seq);
        this.db.prepare('DELETE FROM retention_intents WHERE last_seq <= ?').run(last.last_seq);
        this.db.prepare('DELETE FROM payloads WHERE digest NOT IN (SELECT payload_digest FROM events WHERE payload_digest IS NOT NULL)').run();
        return n;
      })
      .immediate();
    if (removed < 0) return { summary: null, pruned: 0, refused: 'History changed while it was being checked; nothing was removed.' };
    await this.retryCustodyExpiry();
    return { summary, pruned: removed };
  }

  /** Every row of a range: its events, their payloads and its segments, in order, bytes included. */
  #rangeFingerprint(firstSeq: number, lastSeq: number): string {
    const h = createHash('sha256');
    const row = (r: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(r)) h.update(`${k}\u001f${Buffer.isBuffer(v) ? v.toString('base64') : String(v)}\u001e`);
      h.update('\u001d');
    };
    for (const r of this.db.prepare('SELECT * FROM events WHERE seq BETWEEN ? AND ? ORDER BY seq').iterate(firstSeq, lastSeq)) row(r as Record<string, unknown>);
    for (const r of this.db.prepare('SELECT * FROM payloads WHERE digest IN (SELECT payload_digest FROM events WHERE seq BETWEEN ? AND ?) ORDER BY digest').iterate(firstSeq, lastSeq)) row(r as Record<string, unknown>);
    for (const r of this.db.prepare('SELECT * FROM segments WHERE first_seq >= ? AND last_seq <= ? ORDER BY first_seq').iterate(firstSeq, lastSeq)) row(r as Record<string, unknown>);
    // And the checkpoints and timestamps pruning removes with them (QC24-2).
    for (const r of this.db.prepare('SELECT * FROM checkpoints WHERE head_seq <= ? ORDER BY day').iterate(lastSeq)) row(r as Record<string, unknown>);
    for (const r of this.db.prepare('SELECT * FROM timestamps WHERE head_seq <= ? ORDER BY id').iterate(lastSeq)) row(r as Record<string, unknown>);
    return h.digest('hex');
  }

  /** Removes from custody what retention summarised, until custody confirms it (after a failure or a restart too). */
  async retryCustodyExpiry(): Promise<number> {
    const rows = this.db.prepare('SELECT kind, ref FROM custody_expiry ORDER BY created_at LIMIT 500').all() as { kind: string; ref: string }[];
    if (rows.length === 0) return 0;
    // A row here is only a note of what to remove; nothing is removed from custody unless a signed retention anchor
    // (authenticated, for history old enough) covers what the custody object itself holds (QC11-6). A row that isn't
    // covered is dropped unused: someone who can write history.db alone can't have custody evidence deleted.
    const through = this.#authenticPrunedThrough();
    const segments: string[] = [];
    const checkpointDays: string[] = [];
    // A read that failed (rather than finding nothing) keeps its note for the next pass (QC12-6).
    const keep = new Set<string>();
    for (const r of rows) {
      if (r.kind === 'segment') {
        const raw = await this.custody.rawSegment(r.ref).catch(() => undefined);
        if (raw === undefined) {
          keep.add(`segment:${r.ref}`);
          continue;
        }
        if (!raw) continue;
        let last = Number.POSITIVE_INFINITY;
        try {
          last = (JSON.parse(raw.toString('utf8')) as { segment?: { last_seq?: number } }).segment?.last_seq ?? last;
        } catch {
          /* unreadable: not covered */
        }
        if (last <= through) segments.push(r.ref);
      } else if (r.kind === 'checkpoint') {
        const c = await this.custody.getCheckpoint(r.ref).catch(() => undefined);
        if (c === undefined) {
          keep.add(`checkpoint:${r.ref}`);
          continue;
        }
        if (c && c.head_seq <= through) checkpointDays.push(r.ref);
      }
    }
    if (segments.length || checkpointDays.length) await this.custody.expire({ segments, checkpointDays });
    const del = this.db.prepare('DELETE FROM custody_expiry WHERE kind = ? AND ref = ?');
    this.db.transaction(() => {
      for (const r of rows) if (!keep.has(`${r.kind}:${r.ref}`)) del.run(r.kind, r.ref);
    })();
    return rows.length;
  }
}
