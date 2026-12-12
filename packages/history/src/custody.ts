import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, sha256hex } from '@tensorsquare/contracts';
import { mkdirDurable } from './keys.js';

// Custody: sealed segments and checkpoints are copied out of history.db into write-once files.
// The free route: those files are the spool that an off-host witness copies every 15 minutes, and each hour's head is timestamped publicly (OpenTimestamps, see ots.ts). Changes and deletions are then
// detected and provable, not prevented. A WORM store (Object Lock) can replace the spool later behind this interface.

export interface SegmentObject {
  v: 1;
  instance_id: string;
  segment: {
    id: string;
    first_seq: number;
    last_seq: number;
    first_prev_hash: string;
    last_hash: string;
    count: number;
    sealed_at: string;
    key_id: string;
    signature: string;
  };
  events: ShippedEvent[];
  payloads: { digest: string; nonce: string; ciphertext: string; tag: string }[];
}

export interface ShippedEvent {
  seq: number;
  id: string;
  ts: string;
  type: string;
  actor: string;
  chain: string[];
  subject: string | null;
  external: boolean;
  payload_digest: string | null;
  prev_hash: string;
  hash: string;
}

export interface CheckpointObject {
  v: 1;
  instance_id: string;
  day: string;
  head_seq: number;
  head_hash: string;
  created_at: string;
  key_id: string;
  signature: string;
}

export interface CustodyReceipt {
  /** Where the custodian keeps it, and the digest (SHA-256 of the canonical object) it acknowledged. */
  location: string;
  digest: string;
  stored_at: string;
  /** Until when the custodian refuses to delete it (null: this adapter promises nothing). */
  retain_until: string | null;
}

export type CustodyKind = 'dev' | 'witnessed' | 'host' | 'worm';

export interface CustodyAdapter {
  readonly kind: CustodyKind;
  /** Shown in Activity › Verify, verbatim. */
  readonly label: string;
  putSegment(obj: SegmentObject): Promise<CustodyReceipt>;
  getSegment(id: string): Promise<SegmentObject | null>;
  /** The stored bytes of a segment, exactly (what a witness copies and compares). */
  rawSegment(id: string): Promise<Buffer | null>;
  listSegments(): Promise<string[]>;
  putCheckpoint(obj: CheckpointObject): Promise<CustodyReceipt>;
  listCheckpoints(): Promise<CheckpointObject[]>;
  /** One checkpoint read directly (null if custody has none for that day). */
  getCheckpoint(day: string): Promise<CheckpointObject | null>;
  /**
   * Removes what retention has summarised: these segments and checkpoints, nothing else. Resolves only when all are
   * gone (or were never there). A WORM store refuses this before their retain-until date and removes them itself.
   */
  expire(what: { segments: string[]; checkpointDays: string[] }): Promise<void>;
}

const SEGMENT_FILE = /^seg_[0-9a-hjkmnp-tv-z]{26}\.json$/;
const CHECKPOINT_FILE = /^\d{4}-\d{2}-\d{2}\.json$/;

export const LABELS = {
  dev: 'Development custody: copies kept in a separate folder on this server. It detects changes to the log, but it is not tamper-proof storage.',
  // A Square on a host (the container, B4): the same spool, nothing outside the host behind it, said plainly.
  host: 'Signed history stored on this host: sealed into write-once files on this host’s volume. A change shows up when checked, but whoever controls the host could replace them. To keep proof elsewhere, make an export now and then (Settings › Export) and keep it off this host: a later export whose history differs from it up to its last event shows the change.',
  witnessed:
    "Witnessed: history is sealed into write-once files on this server for a witness you run on another machine to copy, and its head is timestamped publicly every hour (OpenTimestamps, anchored in Bitcoin). Until the witness confirms copies, history is on this server only. A change or deletion shows up when either is checked, and can be proven; it isn't prevented.",
} as const;

/**
 * The spool: write-once files (O_EXCL, read-only mode, synced to disk before a receipt is given) in a directory outside
 * history.db's. `kind` says what stands behind it: nothing ('dev'), or an off-host witness and public timestamps
 * ('witnessed').
 */
export class SpoolCustodyAdapter implements CustodyAdapter {
  readonly kind: CustodyKind;
  readonly label: string;
  readonly #dir: string;

  constructor(dir: string, opts: { kind?: 'dev' | 'witnessed' | 'host' } = {}) {
    this.#dir = dir;
    this.kind = opts.kind ?? 'dev';
    this.label = LABELS[this.kind as 'dev' | 'witnessed' | 'host'];
    // Each new directory's entry flushed to its parent (QC23-2): no receipt can outlive the directory holding it.
    mkdirDurable(path.join(dir, 'segments'));
    mkdirDurable(path.join(dir, 'checkpoints'));
  }

  async putSegment(obj: SegmentObject): Promise<CustodyReceipt> {
    return this.#writeOnce(path.join(this.#dir, 'segments', `${obj.segment.id}.json`), canonicalJson(obj));
  }

  async rawSegment(id: string): Promise<Buffer | null> {
    if (!SEGMENT_FILE.test(`${id}.json`)) return null;
    try {
      return await fs.promises.readFile(path.join(this.#dir, 'segments', `${id}.json`));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  async getSegment(id: string): Promise<SegmentObject | null> {
    const raw = await this.rawSegment(id);
    return raw ? (JSON.parse(raw.toString('utf8')) as SegmentObject) : null;
  }

  async listSegments(): Promise<string[]> {
    const names = await fs.promises.readdir(path.join(this.#dir, 'segments'));
    return names.filter((n) => SEGMENT_FILE.test(n)).map((n) => n.slice(0, -5)).sort();
  }

  async putCheckpoint(obj: CheckpointObject): Promise<CustodyReceipt> {
    return this.#writeOnce(path.join(this.#dir, 'checkpoints', `${obj.day}.json`), canonicalJson(obj));
  }

  async getCheckpoint(day: string): Promise<CheckpointObject | null> {
    if (!CHECKPOINT_FILE.test(`${day}.json`)) return null;
    try {
      return JSON.parse(await fs.promises.readFile(path.join(this.#dir, 'checkpoints', `${day}.json`), 'utf8')) as CheckpointObject;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  async listCheckpoints(): Promise<CheckpointObject[]> {
    const dir = path.join(this.#dir, 'checkpoints');
    const names = (await fs.promises.readdir(dir)).filter((n) => CHECKPOINT_FILE.test(n)).sort();
    // One expired (retention) between listing and reading is simply no longer there; any other failure is reported.
    const read = await Promise.all(
      names.map(async (n) => {
        try {
          return JSON.parse(await fs.promises.readFile(path.join(dir, n), 'utf8')) as CheckpointObject;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw e;
        }
      }),
    );
    return read.filter((c): c is CheckpointObject => c !== null);
  }

  async expire(what: { segments: string[]; checkpointDays: string[] }): Promise<void> {
    const files = [
      ...what.segments.filter((id) => SEGMENT_FILE.test(`${id}.json`)).map((id) => path.join(this.#dir, 'segments', `${id}.json`)),
      ...what.checkpointDays.filter((d) => CHECKPOINT_FILE.test(`${d}.json`)).map((d) => path.join(this.#dir, 'checkpoints', `${d}.json`)),
    ];
    for (const file of files) {
      try {
        await fs.promises.unlink(file);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
    }
    await syncDir(path.join(this.#dir, 'segments'));
    await syncDir(path.join(this.#dir, 'checkpoints'));
  }

  /** When each directory was last swept of abandoned temporary files. */
  #swept = new Map<string, number>();

  /**
   * Temporary files a writer left behind (QC60-5: a process killed between writing and publishing): removed once they
   * are an hour old, which no write in progress ever is. At most once an hour per directory.
   */
  async #reclaim(dir: string): Promise<void> {
    const now = Date.now();
    if (now - (this.#swept.get(dir) ?? 0) < 3_600_000) return;
    this.#swept.set(dir, now);
    let names: string[];
    try {
      names = await fs.promises.readdir(dir);
    } catch {
      return;
    }
    for (const n of names) {
      if (!n.endsWith('.tmp')) continue;
      const f = path.join(dir, n);
      try {
        if (now - (await fs.promises.stat(f)).mtimeMs >= 3_600_000) await fs.promises.unlink(f);
      } catch {
        // gone meanwhile, or not ours to remove: left
      }
    }
  }

  async #writeOnce(file: string, body: string): Promise<CustodyReceipt> {
    const digest = sha256hex(body);
    // Written under a temporary name, synced, then linked into place (link fails if the name exists), so a crash
    // never leaves a partial file under the real name.
    // A name of its own (QC31-4): two writes of the same file in one millisecond never collide.
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    await this.#reclaim(path.dirname(file));
    // One cleanup for writing and publishing alike (QC60-5): a write or sync that fails leaves no temporary file.
    try {
      const fh = await fs.promises.open(tmp, 'wx', 0o400);
      try {
        await fh.writeFile(body);
        await fh.sync();
      } finally {
        await fh.close();
      }
      try {
        await fs.promises.link(tmp, file);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        // Written before (by this process or the other one): fine if it is the same object, a conflict otherwise.
        const existing = await fs.promises.readFile(file, 'utf8');
        if (sha256hex(existing) !== digest) throw new Error(`Custody already holds a different ${path.basename(file)}`);
      }
    } finally {
      await fs.promises.unlink(tmp).catch(() => undefined);
    }
    await syncDir(path.dirname(file));
    const stored = (await fs.promises.stat(file)).mtime;
    return { location: `${this.kind}:${path.relative(this.#dir, file).replaceAll('\\', '/')}`, digest, stored_at: stored.toISOString(), retain_until: null };
  }
}

/** @deprecated name kept for tests: the spool with nothing behind it. */
export class DevCustodyAdapter extends SpoolCustodyAdapter {
  constructor(dir: string) {
    super(dir, { kind: 'dev' });
  }
}

async function syncDir(dir: string): Promise<void> {
  // Directory fsync makes the new name durable; not supported on Windows (dev), where it is skipped.
  if (process.platform === 'win32') return;
  const fh = await fs.promises.open(dir, 'r');
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}
