import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip, gunzipSync, type Gzip } from 'node:zlib';
import Database from 'better-sqlite3';
import { newId, SquareError } from '@tensorsquare/contracts';
import { findSecrets, findSecretsAcross, isHuman, redactJsonValue, redactSecrets } from '@tensorsquare/policy';
import { z } from 'zod';
import { instanceId } from '../db.js';
import { HALL_LOCAL_SETTINGS } from '../hall/ingest.js';
import { HALL_TABLES } from '../hall/schema.js';
import { SHAPE_TABLES } from '../hall/shape/schema.js';
import { HALL_BENCH_TABLES } from '../hall/bench/schema.js';
import { HALL_COMPARE_TABLES } from '../hall/bench/compare-schema.js';
import { HALL_RESEARCH_TABLES } from '../hall/research/schema.js';
import type { Principal } from '../principals.js';
import type { Square } from '../square.js';
import { isText } from '../work/artifacts.js';

// Export (AC-25): a readable, credential-free bundle of the Square. What goes in is chosen
// table by table and column by column (an allow-list): nothing that authenticates anyone or anything is ever part of
// it (keys, sessions, the owner's password and authenticator seed, delivery credentials, the vault, link and invite
// secrets, OAuth state). Every string is checked for credentials on the way out and any found is redacted (counted in
// the manifest). History is included as the events it holds, with the verification result and the chain's anchors.
// TensorBank's memory has its own export (in the Bank) and isn't part of this one.
//
// Made from one consistent snapshot of square.db (its own read-only connection, QC22-9), written as it is read into
// gzip, never held whole in memory (QC22-8): one export at a time, at most three kept, each for a day (QC22-13).

export const BUNDLE_FORMAT = 'tensorsquare-export/1';

/** The tables exported and, where not every column, the columns. In the order restore inserts them. */
const TABLES: Record<string, string[] | '*'> = {
  workspaces: '*',
  memberships: '*',
  principals: '*',
  relationships: '*',
  threads: '*',
  thread_participants: '*',
  messages: '*',
  message_versions: '*',
  // reviewed_at (QC38-4): an owner's release survives export and restore.
  deliveries: ['message_id', 'recipient_id', 'version_id', 'state', 'mode', 'reason', 'attempts', 'updated_at', 'reviewed_at'],
  requests: '*',
  settings: '*',
  // An invite's label and dates only (QC22-6): restored inert, so guests stay attributed to the invite they used.
  invites: ['id', 'label', 'offer', 'min_level', 'expires_ms', 'created_at', 'used_at', 'used_by', 'revoked_at', 'request_id'],
  guest_profiles: '*',
  // Public metadata only (QC22-11): never the poll verifier or the sealed invite.
  connect_requests: ['id', 'name', 'purpose', 'scopes', 'level', 'identity', 'domain', 'state', 'created_at', 'decided_at', 'expires_ms'],
  roads: ['id', 'label', 'state', 'peer_origin', 'peer_name', 'peer_did', 'peer_key', 'settings', 'created_at', 'updated_at'],
  road_agents: '*',
  road_links: '*',
  presence_hits: '*',
  connections: ['id', 'provider', 'class', 'name', 'account', 'identity', 'status', 'config', 'capabilities', 'agents', 'qualification', 'created_at', 'updated_at', 'connected_at', 'disconnected_at'],
  // A model connection's calls and tokens per day (M1-12): the costs page's measured numbers survive a restore.
  connection_usage: '*',
  effects: ['id', 'connection_id', 'actor_id', 'op', 'args', 'args_hash', 'status', 'note', 'receipt', 'decided_by', 'decided_at', 'created_at', 'updated_at'],
  work_items: '*',
  // Every revision of every item's criteria (QC22-14): reviews are read against their own.
  work_criteria: '*',
  artifacts: '*',
  artifact_versions: '*',
  work_results: '*',
  work_reviews: '*',
  proposals: '*',
  notices: '*',
  // The owner's schedules (B21); their runs are this instance's.
  schedules: '*',
  workbench_sessions: '*',
  workbench_events: '*',
  // Summaries of condensed history, delivered or still waiting for TensorBank (QC24-9): often the only record left.
  bank_outbox: '*',
  // What the answer engines said, and when it changed (QC45-6).
  monitor_results: '*',
  // How often the directory showed this Square (B15).
  directory_impressions: '*',
  // What each handoff message hands over (B19).
  message_handoffs: '*',
  handoff_opens: '*',
  // Public Feeds (S0, QC1-11): the feeds, what each served (its seq carries on, so a reader's cursor stays good) and each
  // record's state with the owner's holds. Restored paused.
  feeds: '*',
  feed_records: '*',
  feed_entries: '*',
  // Help with settings (S4, QC1-9): cards (restored no longer open) and the changes made with an assistant, with Undo.
  change_cards: '*',
  assistant_changes: '*',
  // TensorHall (H0, H-11): its traffic record, rollups, stops, the owner's decisions and the test budget, numbers and ids
  // only (no text to redact; each row is still screened like every other). Marks not yet folded go too.
  ...Object.fromEntries(HALL_TABLES.map((t) => [t, '*' as const])),
  // TensorHall H3: plans (the owner's own words in names, notes and briefs, screened as they were saved), loops and their
  // runs, caps and ladders.
  ...Object.fromEntries(SHAPE_TABLES.map((t) => [t, '*' as const])),
  // TensorHall's bench (H4): tasks, runs, grades and notes (their words screened when stored, and again on the way out).
  ...Object.fromEntries(HALL_BENCH_TABLES.map((t) => [t, '*' as const])),
  // TensorHall H5: comparisons, their pairs, agents' usage reports (their words screened), billing types.
  ...Object.fromEntries(HALL_COMPARE_TABLES.map((t) => [t, '*' as const])),
  // TensorHall H7: experiments, their trials, the analyst's jobs (results screened when stored), suggestion drafts.
  ...Object.fromEntries(HALL_RESEARCH_TABLES.map((t) => [t, '*' as const])),
};

/** Settings that are state of this running instance, not the owner's: not exported. */
/**
 * And by prefix: a feed's website-update token (sealed under the vault's master key, which is never exported: like a
 * connection's credentials it is entered again after a restore), the token's generation (M1-1) and its dispatcher's
 * progress (feeds/dispatch.ts).
 */
const LOCAL_PREFIXES = ['feed_dispatch_token:', 'feed_dispatch_state:', 'feed_dispatch_gen:', 'feed_dispatch_epoch:'];
// TensorHall (QC-h0-5): the Hall's own position in its record (HALL_LOCAL_SETTINGS) is this instance's, never exported.
const LOCAL_SETTINGS = new Set(['unlogged_controls', 'witness_last', 'bank_roster_synced', 'restore_receipt', 'answer_monitor_lease', 'impressions_owned', 'bank_google_link', 'bank_google_rev', 'road_roster_epoch', 'commons_op', 'commons_op_at', ...HALL_LOCAL_SETTINGS]);

const MAX_KEPT = 3;
const KEEP_MS = 86_400_000;
const running = new WeakSet<Square>();

/** Every string, checked for credentials: redacted where found (never a credential in a bundle). */
/**
 * Which detector screened a restored history archive (QC54-5): written into each archive restore keeps. One screened by
 * an older detector (or none) is screened again when it goes into an export. Raised whenever the detector grows.
 */
export const DETECTOR_VERSION = 4;
/** The largest older archive an export screens again (it is parsed whole: within the server's memory). */
const RESCREEN_MAX_BYTES = 48 * 1024 * 1024;

/** A value with every credential redacted, counted (for export, and for the history restore keeps). */
export function clean(value: unknown, counter: { n: number }): unknown {
  if (typeof value === 'string') {
    if (!findSecrets(value).length) return value;
    // A JSON value kept as text (a setting, a config, a payload: QC55-3) is redacted as JSON, so it stays valid JSON.
    const json = jsonOf(value);
    if (json !== undefined) {
      const inner = { n: 0 };
      const out = JSON.stringify(clean(redactJsonValue(json, inner), counter));
      counter.n += inner.n;
      if (!findSecrets(out).length) return out;
      counter.n++;
      return JSON.stringify('[REDACTED: credential]');
    }
    const r = redactSecrets(value);
    counter.n += r.count || 1;
    return r.body;
  }
  if (Array.isArray(value)) return value.map((v) => clean(v, counter));
  // Names too (QC56-1): a property named with a credential is renamed.
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [findSecrets(k).length ? (counter.n++, '[REDACTED: credential]') : k, clean(v, counter)]));
  return value;
}

/**
 * A history event, screened by key as well as by value (QC56-1): what its payload holds under a secret's name
 * ({password: …}, {token: {value: …}}) is redacted as the full detector does for JSON, then every string as clean() does.
 * For events only: the tables' columns are named by the Square, not by what someone sent.
 */
export function cleanEvent(e: unknown, counter: { n: number }): unknown {
  if (e && typeof e === 'object' && 'payload' in e) {
    const inner = { n: 0 };
    const payload = redactJsonValue((e as { payload: unknown }).payload, inner);
    counter.n += inner.n;
    return clean({ ...(e as Record<string, unknown>), payload }, counter);
  }
  return clean(e, counter);
}

export interface ExportManifest {
  format: typeof BUNDLE_FORMAT;
  id: string;
  instance_id: string;
  handle: string;
  created_at: string;
  tables: Record<string, number>;
  artifacts: number;
  /** Artifact contents left out: one holding a credential, or (unless asked for) a file that can't be checked. */
  artifacts_omitted: { credential: number; unscreened: number; unavailable: number };
  history: { events: number; verified: boolean; complete: boolean; head_seq: number | null; head_hash: string | null; problems: number; order: 'newest_first'; inherited: number };
  redactions: number;
  excluded: string[];
  sha256: string;
}

const Manifest = z.object({
  format: z.literal(BUNDLE_FORMAT),
  id: z.string().regex(/^exp_[0-9a-z]{26}$/),
  instance_id: z.string().regex(/^inst_[0-9a-f]{32}$/),
  handle: z.string().max(40),
  created_at: z.string().max(40),
  tables: z.record(z.string(), z.number().int().nonnegative()),
  artifacts: z.number().int().nonnegative(),
  artifacts_omitted: z.object({ credential: z.number().int().nonnegative(), unscreened: z.number().int().nonnegative(), unavailable: z.number().int().nonnegative() }),
  history: z.object({ events: z.number().int().nonnegative(), verified: z.boolean(), complete: z.boolean(), head_seq: z.number().int().nullable(), head_hash: z.string().max(200).nullable(), problems: z.number().int().nonnegative(), order: z.literal('newest_first'), inherited: z.number().int().nonnegative() }),
  redactions: z.number().int().nonnegative(),
  excluded: z.array(z.string().max(200)).max(50),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

function dir(sq: Square): string {
  return path.join(sq.config.dataDir, 'exports');
}

function fsyncPath(p: string): void {
  const fd = fs.openSync(p, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Roughly what an export needs on disk: the databases and the artifact store, uncompressed. */
function estimateBytes(sq: Square): number {
  const size = (p: string) => (fs.existsSync(p) ? fs.statSync(p).size : 0);
  let n = size(path.join(sq.config.dataDir, 'square.db')) + size(path.join(sq.config.dataDir, 'history.db'));
  const art = path.join(sq.config.dataDir, 'artifacts');
  if (fs.existsSync(art)) for (const d of fs.readdirSync(art)) for (const f of fs.readdirSync(path.join(art, d))) n += size(path.join(art, d, f));
  return n;
}

/**
 * Makes a bundle (gzip-compressed JSON) under the instance's exports directory, for the owner to download. The
 * owner sees everything already; making it is still recorded.
 */
export async function createExport(sq: Square, owner: Principal, opts: { include_unscreened?: boolean } = {}): Promise<ExportManifest> {
  if (!isHuman(owner)) throw new SquareError('FORBIDDEN', 'Only the owner exports.');
  if (running.has(sq)) throw new SquareError('CONFLICT', 'An export is being made: wait for it.');
  pruneExports(sq);
  if (listExports(sq).length >= MAX_KEPT) throw new SquareError('CONFLICT', `At most ${MAX_KEPT} exports are kept: download one and wait a day, or ask again tomorrow.`);
  fs.mkdirSync(dir(sq), { recursive: true, mode: 0o700 });
  const free = fs.statfsSync(dir(sq));
  if (free.bavail * free.bsize < estimateBytes(sq) * 1.5 + 100 * 1024 * 1024) throw new SquareError('CONFLICT', 'Not enough disk space for an export.');
  running.add(sq);
  const id = newId('export');
  const tmp = path.join(dir(sq), `.${id}.${randomBytes(4).toString('hex')}.tmp`);
  const snap = new Database(path.join(sq.config.dataDir, 'square.db'), { readonly: true, fileMustExist: true });
  let out: fs.WriteStream | undefined;
  let gz: Gzip | undefined;
  try {
    snap.pragma('busy_timeout = 5000');
    // Retention's watermark before square.db is pinned (QC47-2): a summary is written to square.db before history drops
    // its events, so if the watermark is the same at the end, every condensed range's summary is in the pinned state.
    const pinnedThrough = sq.journal.status().pruned_through_seq;
    snap.exec('BEGIN');
    // Pinned: everything below reads this one state of square.db.
    snap.prepare('SELECT COUNT(*) FROM principals').get();
    out = fs.createWriteStream(tmp, { mode: 0o600, flags: 'wx' });
    gz = createGzip();
    const zip = gz;
    // Failures of either stream (a full disk) end the export with an error, never the process (QC23-5).
    let streamError: Error | null = null;
    const done = pipeline(gz, out).catch((e: Error) => {
      streamError ??= e;
      throw e;
    });
    done.catch(() => undefined);
    const hash = createHash('sha256');
    let expanded = 0;
    const write = async (s: string | Buffer) => {
      if (streamError) throw streamError;
      const buf = typeof s === 'string' ? Buffer.from(s, 'utf8') : s;
      // No bigger than restore reads (QC23-10): refused here, not found out when it is needed.
      expanded += buf.length;
      if (expanded > MAX_EXPANDED - 1024 * 1024) throw new SquareError('PAYLOAD_TOO_LARGE', 'This Square is too large for one export that can be restored (over 480 MB). Ask for one without the files that can’t be checked, or remove large artifacts.');
      hash.update(buf);
      if (!zip.write(buf)) await Promise.race([once(zip, 'drain'), done]);
    };
    const counter = { n: 0 };
    const counts: Record<string, number> = {};
    // Conversations whose title holds a credential only together with their first message (QC57-4), found before the
    // tables are read out (one statement at a time on this connection).
    const splitTitles = new Set<string>();
    const firstBody = snap.prepare("SELECT v.body FROM messages m JOIN message_versions v ON v.message_id = m.id AND v.kind = 'original' WHERE m.thread_id = ? ORDER BY m.created_ms, m.id LIMIT 1");
    const own = (t: string) => (findSecrets(t).length ? redactSecrets(t).body : t);
    for (const th of snap.prepare('SELECT id, title FROM threads').all() as { id: string; title: string }[]) {
      const first = firstBody.get(th.id) as { body: string } | undefined;
      // Each redacted on its own first, then together (QC58-1).
      if (first && findSecretsAcross([own(th.title), own(first.body)]).length > 0) splitTitles.add(th.id);
    }
    // The body, written exactly as JSON.stringify would write it (readBundle checks its hash that way).
    await write(`{"format":${JSON.stringify(BUNDLE_FORMAT)},"tables":{`);
    let firstTable = true;
    for (const [t, cols] of Object.entries(TABLES)) {
      const have = new Set((snap.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name));
      if (have.size === 0) continue;
      const pick = cols === '*' ? [...have] : cols.filter((c) => have.has(c));
      await write(`${firstTable ? '' : ','}${JSON.stringify(t)}:[`);
      firstTable = false;
      let n = 0;
      for (const row of snap.prepare(`SELECT ${pick.map((c) => `"${c}"`).join(', ')} FROM ${t}`).iterate() as IterableIterator<Record<string, unknown>>) {
        if (t === 'settings' && (LOCAL_SETTINGS.has(String(row.k)) || String(row.k).startsWith('oauth') || LOCAL_PREFIXES.some((x) => String(row.k).startsWith(x)))) continue;
        // A conversation's title with its first message (QC57-4): a credential split between them redacts the title.
        if (t === 'threads' && splitTitles.has(String(row.id))) {
          row.title = '[REDACTED: credential]';
          counter.n++;
        }
        await write(`${n ? ',' : ''}${JSON.stringify(clean(row, counter))}`);
        n++;
      }
      await write(']');
      counts[t] = n;
    }
    // Artifact bytes, by hash: text checked for credentials (one holding any is left out: its bytes can't change
    // without changing its hash); files that can't be checked only if the owner asked for them (QC22-12).
    await write('},"artifacts":{');
    const omitted = { credential: 0, unscreened: 0, unavailable: 0 };
    let blobs = 0;
    for (const v of snap.prepare('SELECT sha256, MIN(media_type) AS media_type FROM artifact_versions GROUP BY sha256').iterate() as IterableIterator<{ sha256: string; media_type: string }>) {
      const f = path.join(sq.config.dataDir, 'artifacts', v.sha256.slice(0, 2), v.sha256);
      // Missing, or not the bytes its name says (QC24-7): left out and counted, never published to fail restore.
      if (!fs.existsSync(f)) {
        omitted.unavailable++;
        continue;
      }
      const bytes = fs.readFileSync(f);
      if (createHash('sha256').update(bytes).digest('hex') !== v.sha256) {
        omitted.unavailable++;
        continue;
      }
      if (isText(v.media_type) ? findSecrets(bytes.toString('utf8')).length > 0 : findSecrets(bytes.toString('latin1')).length > 0) {
        omitted.credential++;
        continue;
      }
      if (!isText(v.media_type) && !opts.include_unscreened) {
        omitted.unscreened++;
        continue;
      }
      await write(`${blobs ? ',' : ''}${JSON.stringify(v.sha256)}:${JSON.stringify(bytes.toString('base64'))}`);
      blobs++;
    }
    snap.exec('COMMIT');
    // History, a page at a time, newest first, over one pinned range (QC23-9): from the head when the export began
    // down to what retention had kept. Verified before and after; if retention condensed any of it meanwhile, the
    // export stops (ask again) rather than carry a shorter history labelled as verified.
    const at = sq.journal.status();
    const before0 = await sq.journal.verify({ throughSeq: at.head_seq, checkBlocks: true });
    await write('},"history":{"events":[');
    let events = 0;
    let head: { seq: number; hash: string } | null = null;
    let before: number | undefined = at.head_seq + 1;
    for (;;) {
      const page = sq.journal.list({ beforeSeq: before, limit: 200 });
      for (const e of page) {
        if (e.seq <= at.pruned_through_seq) continue;
        head ??= { seq: e.seq, hash: e.hash };
        await write(`${events ? ',' : ''}${JSON.stringify(cleanEvent(e, counter))}`);
        events++;
      }
      if (page.length < 200) break;
      before = Math.min(...page.map((e) => e.seq));
    }
    const after = sq.journal.status();
    if (at.pruned_through_seq !== pinnedThrough || after.pruned_through_seq !== pinnedThrough || events !== at.head_seq - at.pruned_through_seq) {
      throw new SquareError('CONFLICT', 'History was condensed while the export was being made: make it again.');
    }
    const report = await sq.journal.verify({ throughSeq: at.head_seq, checkBlocks: true });
    const ok = before0.ok && report.ok;
    const complete = before0.complete && report.complete;
    const problems = Math.max(before0.problems?.length ?? 0, report.problems?.length ?? 0);
    // And the retention anchors (QC24-9): where condensed history went, signed.
    await write(`],"verify":${JSON.stringify({ ok, complete, problems })},"anchors":${JSON.stringify(sq.journal.listAnchors())}}`);
    // History this Square was restored with (QC23-7): carried on, so a second restore keeps it too.
    await write(',"inherited":[');
    let inherited = 0;
    const restoredDir = path.join(sq.config.dataDir, 'restored');
    if (fs.existsSync(restoredDir)) {
      for (const f of fs.readdirSync(restoredDir).filter((x) => /^inst_[0-9a-f]{32}\.json$/.test(x)).sort()) {
        // As restore wrote it (JSON.stringify's own form), copied a megabyte at a time, never parsed whole (QC24-4).
        const full = path.join(restoredDir, f);
        if (expanded + fs.statSync(full).size > MAX_EXPANDED - 1024 * 1024) throw new SquareError('PAYLOAD_TOO_LARGE', 'This Square is too large for one export that can be restored (over 480 MB), with the history it was restored with.');
        if (inherited) await write(',');
        // Screened by the current detector (restore stamps it, QC54-5): copied as it is. Otherwise screened again here.
        if (screenedBy(full) !== DETECTOR_VERSION) {
          const size = fs.statSync(full).size;
          if (size > RESCREEN_MAX_BYTES) throw new SquareError('CONFLICT', 'History this Square was restored with is too large to screen again for credentials in one export. Ask for help: it can be screened from the command line.');
          const a = JSON.parse(fs.readFileSync(full, 'utf8')) as { events?: unknown[] } & Record<string, unknown>;
          await write(JSON.stringify({ ...a, events: (a.events ?? []).map((e) => cleanEvent(e, counter)), screened: DETECTOR_VERSION }));
          inherited++;
          continue;
        }
        const fd = fs.openSync(full, 'r');
        try {
          const chunk = Buffer.alloc(1024 * 1024);
          for (let pos = 0; ; ) {
            const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
            if (n === 0) break;
            pos += n;
            await write(Buffer.from(chunk.subarray(0, n)));
          }
        } finally {
          fs.closeSync(fd);
        }
        inherited++;
      }
    }
    await write(']');
    hash.update('}');
    const sha256 = hash.digest('hex');
    const manifest: ExportManifest = {
      format: BUNDLE_FORMAT,
      id,
      instance_id: instanceId(sq.db),
      handle: sq.config.handle,
      created_at: new Date(sq.now()).toISOString(),
      tables: counts,
      artifacts: blobs,
      artifacts_omitted: omitted,
      history: { events, verified: ok && complete, complete, head_seq: head?.seq ?? null, head_hash: head?.hash ?? null, problems, order: 'newest_first', inherited },
      redactions: counter.n,
      excluded: ['owner password and authenticator', 'recovery codes', 'passkeys', 'sessions', 'agent keys', 'delivery credentials', 'the vault (connection credentials)', 'credential entry links', 'OAuth sign-ins in progress', 'invite and Road invite secrets', 'the Square’s identity and history keys', 'TensorBank (it has its own export)'],
      sha256,
    };
    // The manifest goes last, after the body it names.
    gz.end(Buffer.from(`,"manifest":${JSON.stringify(manifest)}}`, 'utf8'));
    await done;
    fsyncPath(tmp);
    sq.log({ type: 'export.created', actor: owner.id, chain: [owner.id], subject: id, payload: { sha256, tables: counts, events, redactions: counter.n, artifacts_omitted: omitted } });
    fs.renameSync(tmp, path.join(dir(sq), `${id}.json.gz`));
    // Its age is the Square's own clock's (pruneExports compares with sq.now()), however long writing it took (H8: the
    // QC22-13 flake, where a slow export under load ate into the day it is kept).
    const madeSec = sq.now() / 1000;
    fs.utimesSync(path.join(dir(sq), `${id}.json.gz`), madeSec, madeSec);
    fsyncPath(dir(sq));
    return manifest;
  } catch (e) {
    gz?.destroy();
    out?.destroy();
    throw e;
  } finally {
    if (snap.inTransaction) snap.exec('ROLLBACK');
    snap.close();
    fs.rmSync(tmp, { force: true });
    running.delete(sq);
  }
}

const isExportFile = (f: string) => /^exp_[0-9a-z]{26}\.json\.gz$/.test(f);

/** Exports are kept a day, then removed (the owner downloads them; they aren't a backup store). Also run by the worker. */
export function pruneExports(sq: Square, maxAgeMs = KEEP_MS): number {
  if (!fs.existsSync(dir(sq))) return 0;
  let n = 0;
  for (const f of fs.readdirSync(dir(sq))) {
    const full = path.join(dir(sq), f);
    const st = fs.statSync(full);
    // Leftovers of an export that never finished go after an hour.
    const limit = isExportFile(f) ? maxAgeMs : 3_600_000;
    if (sq.now() - st.mtimeMs > limit) {
      fs.rmSync(full, { force: true });
      n++;
    }
  }
  return n;
}

export function listExports(sq: Square): { id: string; size: number; created_at: string }[] {
  if (!fs.existsSync(dir(sq))) return [];
  return fs
    .readdirSync(dir(sq))
    .filter(isExportFile)
    .map((f) => ({ f, st: fs.statSync(path.join(dir(sq), f)) }))
    .filter(({ st }) => sq.now() - st.mtimeMs <= KEEP_MS)
    .map(({ f, st }) => ({ id: f.slice(0, -'.json.gz'.length), size: st.size, created_at: st.mtime.toISOString() }))
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
}

export function exportFile(sq: Square, id: string): string {
  if (!/^exp_[0-9a-z]{26}$/.test(id)) throw new SquareError('NOT_FOUND', 'No such export.');
  const f = path.join(dir(sq), `${id}.json.gz`);
  if (!fs.existsSync(f) || sq.now() - fs.statSync(f).mtimeMs > KEEP_MS) throw new SquareError('NOT_FOUND', 'No such export (they are kept for a day).');
  return f;
}

export interface Bundle {
  manifest: ExportManifest;
  format: string;
  tables: Record<string, Record<string, unknown>[]>;
  artifacts: Record<string, string>;
  history: { events: { seq: number; hash: string; type: string }[]; verify: { ok: boolean; complete?: boolean; problems: number }; anchors?: unknown[] };
  /** The history archives of earlier restores (QC23-7), each as restore keeps it: { manifest, events, verify }. */
  inherited?: { manifest: ExportManifest; events: unknown[]; verify: { ok: boolean; problems: number } }[];
}

/** An inherited archive's shape, checked before restore writes it anywhere. */
/** A string's JSON value, if it is a JSON object or array; undefined otherwise. */
function jsonOf(s: string): unknown {
  if (!/^\s*[[{]/.test(s)) return undefined;
  try {
    return JSON.parse(s) as unknown;
  } catch {
    return undefined;
  }
}

/** The detector version an archive says screened it: its last bytes, as JSON.stringify ends it (`"screened":N}`). */
function screenedBy(file: string): number {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const tail = Buffer.alloc(Math.min(64, size));
    fs.readSync(fd, tail, 0, tail.length, size - tail.length);
    const m = /"screened":(\d{1,6})\}$/.exec(tail.toString('utf8'));
    return m ? Number(m[1]) : 0;
  } finally {
    fs.closeSync(fd);
  }
}

export function validArchive(a: unknown): a is { manifest: ExportManifest; events: unknown[]; verify: { ok: boolean; problems: number } } {
  const x = a as { manifest?: unknown; events?: unknown; verify?: { ok?: unknown; problems?: unknown } } | null;
  return !!x && Manifest.safeParse(x.manifest).success && Array.isArray(x.events) && typeof x.verify?.ok === 'boolean' && typeof x.verify?.problems === 'number';
}

/** At most this much is read, compressed and expanded (QC22-8). */
export const MAX_BUNDLE_BYTES = 1024 * 1024 * 1024;
const MAX_EXPANDED = 480 * 1024 * 1024;

/** Reads a bundle, checking its format, its manifest's shape, and that its body is the one its manifest names. */
export function readBundle(bytes: Buffer): Bundle {
  if (bytes.length > MAX_BUNDLE_BYTES) throw new SquareError('PAYLOAD_TOO_LARGE', 'That export is too large to read.');
  let b: Bundle;
  try {
    b = JSON.parse(gunzipSync(bytes, { maxOutputLength: MAX_EXPANDED }).toString('utf8')) as Bundle;
  } catch {
    throw new SquareError('INVALID_REQUEST', 'That isn’t a TensorSquare export (or it is too large to read).');
  }
  if (b?.manifest?.format !== BUNDLE_FORMAT || b.format !== BUNDLE_FORMAT) throw new SquareError('INVALID_REQUEST', 'That isn’t a TensorSquare export this version reads.');
  const m = Manifest.safeParse(b.manifest);
  if (!m.success) throw new SquareError('INVALID_REQUEST', 'The export’s manifest isn’t valid.');
  const { manifest, ...body } = b;
  const sha = createHash('sha256').update(Buffer.from(JSON.stringify(body))).digest('hex');
  if (sha !== manifest.sha256) throw new SquareError('INVALID_REQUEST', 'The export doesn’t match its manifest: it was changed or damaged.');
  if (b.inherited !== undefined && (!Array.isArray(b.inherited) || !b.inherited.every(validArchive))) throw new SquareError('INVALID_REQUEST', 'The export’s inherited history isn’t valid.');
  if (!b.tables || typeof b.tables !== 'object' || !b.artifacts || typeof b.artifacts !== 'object' || !Array.isArray(b.history?.events)) throw new SquareError('INVALID_REQUEST', 'The export’s body isn’t valid.');
  return { ...b, manifest: m.data as ExportManifest };
}

export const _test = { TABLES, randomBytes };
