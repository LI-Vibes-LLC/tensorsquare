import { createHash, createHmac, randomBytes } from 'node:crypto';
import * as z from 'zod';
import { newId, SquareError } from '@tensorsquare/contracts';
import { findSecrets } from '@tensorsquare/policy';
import { BankUnavailable } from '../bank/link.js';
import { getPrincipal, type Principal } from '../principals.js';
import type { Square } from '../square.js';
import { forgetFeedDispatch } from './dispatch.js';
import { checkBody, checkData, compileSchema, FEED_LIMITS, NEVER_PUBLISHED_TAGS, SchemaError } from './rules.js';

// Public Feeds (S0). The owner chooses one project,
// one tag and one bot; each record of theirs that matches gives one item, the record's json block, which the Square
// serves to anyone at /pub/<slug>.json (routes.ts). Only the owner creates, changes or reads a feed, in the Square; no
// agent, at any help level, ever does (the feed.publish action is humanOnly).
//
// The Square reads the Bank as the owner (BankLink.admin) and keeps, per feed, a public log (feed_entries: an entry per
// publish or removal, in seq order, never reused) and each record's state (feed_records). A sync (run by the worker, when
// the owner opens a feed and after each owner action) reads the Bank outside any transaction, then applies what it found
// in an IMMEDIATE transaction that checks again: the feed's revision unchanged, and the record's row unchanged since
// before the read (its gen, raised by every change to it: QC1-2, QC1-3). So the server and the worker can't both publish
// one version, a read older than a removal or a Hold never undoes it, and a row is never deleted (a record that leaves
// the feed's scope is kept as 'gone', with the owner's hold).
//
// Publishing makes something public, an effect outside the Square: its event reaches custody first (admitExternal,
// QC1-1), then everything is checked again (the feed, the row, the bot still active, the owner still signed in for their
// own Publish: QC1-6, QC1-7), and only then is the entry added; if anything changed meanwhile, nothing is published and
// history says so. Removing never waits: the item goes, and history follows (logAfterRestrictive). A removal also blanks
// the record's earlier entries, so a reader starting over never receives what was taken back. When the feed's rules
// change, what it serves is checked again against them at once (QC1-5): a new scope takes everything back (the sync then
// publishes again what still matches), and a stricter schema or link list takes back what no longer passes. In manual
// mode an item is served only for the exact version (the body's sha-256) the owner published on the Publish screen, which
// is the owner's review. Nothing is published while the feed is paused or the Square is, except by the
// owner's own Publish.

export interface FeedRow {
  id: string;
  slug: string;
  project: string;
  tag: string;
  principal_id: string;
  schema_json: string;
  mode: 'manual' | 'auto';
  link_hosts: string;
  state: 'live' | 'paused' | 'deleted';
  id_secret: string;
  next_seq: number;
  rev: number;
  synced_at: string | null;
  sync_error: string | null;
  created_at: string;
  updated_at: string;
}

type RecordState = 'published' | 'waiting' | 'blocked' | 'held' | 'ignored' | 'gone';

interface FeedRecordRow {
  feed_id: string;
  record_id: string;
  seen_version: string | null;
  seen_updated_at: string | null;
  served_version: string | null;
  served_reviewed: number;
  owner_version: string | null;
  owner_held: number;
  state: RecordState;
  reason: string | null;
  title: string | null;
  notice_key: string | null;
  gen: number;
  updated_at: string;
}

/** A record as the Bank's owner API gives it, reduced to what a feed reads. */
export interface BankRecord {
  id: string;
  title: string;
  project: string | null;
  origin_principal_id: string | null;
  lifecycle_state: string;
  review_state: string;
  body_md: string;
  version: string;
  updated_at: string;
  tags: string[];
}

const SLUG = /^[a-z0-9-]{3,40}$/;
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
// A tag as the Bank keeps one (records.ts normalizeTag): lowercase letters and digits of any script, - _ . /, at most 40.
const TAG = /^[\p{L}\p{N}\-_./]{1,40}$/u;
const RECORD_ID = /^[a-z]{2,8}_[0-9a-z]{10,40}$/;

const hosts = z.array(z.string().trim().toLowerCase().regex(HOST, 'Each link host is a host name, like x.com.')).max(FEED_LIMITS.linkHosts);
const Input = z
  .object({
    slug: z.string().regex(SLUG, 'The name is 3 to 40 lowercase letters, digits and hyphens.'),
    project: z.string().trim().min(1).max(80),
    tag: z.string().trim().toLowerCase().regex(TAG, 'The tag is up to 40 letters, digits, - _ . or /.'),
    bot_id: z.string().max(40),
    schema: z.string().min(2).max(FEED_LIMITS.schemaBytes),
    mode: z.enum(['manual', 'auto']).default('manual'),
    link_hosts: hosts.default([]),
  })
  .strict();
const Change = z
  .object({
    expected_rev: z.number().int(),
    project: z.string().trim().min(1).max(80).optional(),
    tag: z.string().trim().toLowerCase().regex(TAG, 'The tag is up to 40 letters, digits, - _ . or /.').optional(),
    bot_id: z.string().max(40).optional(),
    schema: z.string().min(2).max(FEED_LIMITS.schemaBytes).optional(),
    mode: z.enum(['manual', 'auto']).optional(),
    link_hosts: hosts.optional(),
    state: z.enum(['live', 'paused']).optional(),
  })
  .strict();
const PublishBody = z.object({ version: z.string().regex(/^[0-9a-f]{64}$/) }).strict();

function parse<T extends z.ZodType>(schema: T, raw: unknown): z.infer<T> {
  const r = schema.safeParse(raw);
  if (!r.success) {
    const i = r.error.issues[0];
    throw new SquareError('INVALID_REQUEST', i?.message && !i.message.startsWith('Invalid') ? i.message : `${i?.path.join('.') || 'The request'} is not valid.`);
  }
  return r.data;
}

const iso = (sq: Square) => new Date(sq.now()).toISOString();
/** Times in the public answer: to the second, as the spec shows them. */
const publicTime = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

function noSecrets(...values: string[]): void {
  for (const v of values) if (findSecrets(v).length) throw new SquareError('INVALID_REQUEST', 'That looks like a password, key or token. Choose another.');
}

function bot(sq: Square, id: string): Principal {
  const p = getPrincipal(sq.db, id);
  if (!p || p.kind !== 'agent' || p.role !== 'bot' || p.status === 'removed') throw new SquareError('INVALID_REQUEST', 'Choose one of your bots.');
  return p;
}

/** Whether a feed's bot may still have its saves published now (QC1-7): an active bot. */
function botActive(sq: Square, id: string): boolean {
  const p = getPrincipal(sq.db, id);
  return !!p && p.kind === 'agent' && p.role === 'bot' && p.status === 'active';
}

function schemaOk(text: string): void {
  try {
    compileSchema(text);
  } catch (e) {
    if (e instanceof SchemaError) throw new SquareError('INVALID_REQUEST', e.message);
    throw e;
  }
}

export function getFeed(sq: Square, id: string): FeedRow | null {
  return (sq.db.prepare("SELECT * FROM feeds WHERE id = ? AND state != 'deleted'").get(id) as FeedRow | undefined) ?? null;
}

function mustFeed(sq: Square, id: string): FeedRow {
  const f = getFeed(sq, id);
  if (!f) throw new SquareError('NOT_FOUND', 'No such feed.');
  return f;
}

const hostsOf = (f: Pick<FeedRow, 'link_hosts'>) => JSON.parse(f.link_hosts) as string[];
const dedupe = (xs: string[]) => [...new Set(xs)];

/** The public id of a record's item: stable across its versions, and not the record's id. */
export function itemId(f: Pick<FeedRow, 'id_secret'>, recordId: string): string {
  return createHmac('sha256', Buffer.from(f.id_secret, 'hex')).update(recordId).digest('hex').slice(0, 32);
}

const rowOf = (sq: Square, feedId: string, recordId: string) => sq.db.prepare('SELECT * FROM feed_records WHERE feed_id = ? AND record_id = ?').get(feedId, recordId) as FeedRecordRow | undefined;

// ---- What the owner sees

export interface FeedView {
  id: string;
  slug: string;
  url: string;
  project: string;
  tag: string;
  bot: { id: string; name: string };
  schema: string;
  mode: 'manual' | 'auto';
  link_hosts: string[];
  state: 'live' | 'paused';
  rev: number;
  counts: Record<'published' | 'waiting' | 'blocked' | 'held', number>;
  synced_at: string | null;
  sync_error: string | null;
  created_at: string;
}

function view(sq: Square, f: FeedRow): FeedView {
  const counts = { published: 0, waiting: 0, blocked: 0, held: 0 };
  for (const r of sq.db.prepare("SELECT state, COUNT(*) AS n FROM feed_records WHERE feed_id = ? AND state IN ('waiting','blocked','held') GROUP BY state").all(f.id) as { state: keyof typeof counts; n: number }[]) counts[r.state] = r.n;
  counts.published = (sq.db.prepare('SELECT COUNT(*) AS n FROM feed_records WHERE feed_id = ? AND served_version IS NOT NULL').get(f.id) as { n: number }).n;
  const p = getPrincipal(sq.db, f.principal_id);
  return {
    id: f.id,
    slug: f.slug,
    url: `${sq.config.publicUrl}/pub/${f.slug}.json`,
    project: f.project,
    tag: f.tag,
    bot: { id: f.principal_id, name: p?.name ?? 'Removed bot' },
    schema: f.schema_json,
    mode: f.mode,
    link_hosts: hostsOf(f),
    state: f.state as 'live' | 'paused',
    rev: f.rev,
    counts,
    synced_at: f.synced_at,
    sync_error: f.sync_error,
    created_at: f.created_at,
  };
}

export function listFeeds(sq: Square): { feeds: FeedView[]; bots: { id: string; name: string }[] } {
  const feeds = (sq.db.prepare("SELECT * FROM feeds WHERE state != 'deleted' ORDER BY created_at").all() as FeedRow[]).map((f) => view(sq, f));
  const bots = (sq.db.prepare("SELECT id, name FROM principals WHERE kind = 'agent' AND role = 'bot' AND status != 'removed' ORDER BY name").all() as { id: string; name: string }[]).map((b) => ({ id: b.id, name: b.name }));
  return { feeds, bots };
}

export interface FeedRecordView {
  record_id: string;
  title: string;
  state: Exclude<RecordState, 'gone'>;
  reason: string | null;
  /** The newest version seen, and whether an item is served, of which version, and whether the owner published it. */
  version: string | null;
  served_version: string | null;
  served_reviewed: boolean;
  owner_held: boolean;
  updated_at: string;
}

export function feedDetail(sq: Square, id: string): { feed: FeedView; records: FeedRecordView[] } {
  const f = mustFeed(sq, id);
  const rows = sq.db.prepare("SELECT * FROM feed_records WHERE feed_id = ? AND state != 'gone' ORDER BY seen_updated_at DESC, record_id").all(f.id) as FeedRecordRow[];
  return {
    feed: view(sq, f),
    records: rows.map((r) => ({
      record_id: r.record_id,
      title: r.title ?? '(untitled)',
      state: r.state as Exclude<RecordState, 'gone'>,
      reason: r.reason,
      version: r.seen_version,
      served_version: r.served_version,
      served_reviewed: !!r.served_reviewed,
      owner_held: !!r.owner_held,
      updated_at: r.updated_at,
    })),
  };
}

/** What Today counts: versions waiting for the owner's review, versions blocked by a rule, feeds that couldn't sync. */
export function feedsAttention(sq: Square): { waiting: number; blocked: number; errors: number } {
  const n = (sql: string) => (sq.db.prepare(sql).get() as { n: number }).n;
  return {
    waiting: n("SELECT COUNT(*) AS n FROM feed_records r JOIN feeds f ON f.id = r.feed_id WHERE f.state != 'deleted' AND r.state = 'waiting'"),
    blocked: n("SELECT COUNT(*) AS n FROM feed_records r JOIN feeds f ON f.id = r.feed_id WHERE f.state != 'deleted' AND r.state = 'blocked'"),
    errors: n("SELECT COUNT(*) AS n FROM feeds WHERE state != 'deleted' AND sync_error IS NOT NULL"),
  };
}

// ---- The public log

function takeSeq(sq: Square, feedId: string): number {
  const { next_seq } = sq.db.prepare('SELECT next_seq FROM feeds WHERE id = ?').get(feedId) as { next_seq: number };
  sq.db.prepare('UPDATE feeds SET next_seq = next_seq + 1 WHERE id = ?').run(feedId);
  return next_seq;
}

function appendPublish(sq: Square, f: FeedRow, recordId: string, version: string, data: unknown, reviewed: boolean): number {
  const seq = takeSeq(sq, f.id);
  sq.db
    .prepare('INSERT INTO feed_entries (feed_id, seq, item_id, record_id, version, data, reviewed, removed, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)')
    .run(f.id, seq, itemId(f, recordId), recordId, version, JSON.stringify(data), reviewed ? 1 : 0, publicTime(sq.now()));
  return seq;
}

/** A removal, once, with the record's earlier entries blanked: a reader starting over never gets what was taken back. */
function appendRemoval(sq: Square, f: FeedRow, recordId: string): number {
  const seq = takeSeq(sq, f.id);
  sq.db.prepare('UPDATE feed_entries SET data = NULL WHERE feed_id = ? AND record_id = ? AND removed = 0').run(f.id, recordId);
  sq.db.prepare('INSERT INTO feed_entries (feed_id, seq, item_id, record_id, version, data, reviewed, removed, published_at) VALUES (?, ?, ?, ?, NULL, NULL, 0, 1, ?)').run(f.id, seq, itemId(f, recordId), recordId, publicTime(sq.now()));
  return seq;
}

/** Takes back what a record serves (inside a transaction): the removal, its row moved on. Returns whether it served. */
function takeBack(sq: Square, f: FeedRow, row: FeedRecordRow, set: Partial<FeedRecordRow> = {}): boolean {
  const served = !!row.served_version;
  if (served) appendRemoval(sq, f, row.record_id);
  upsert(sq, f.id, row.record_id, row, { served_version: null, served_reviewed: 0, updated_at: iso(sq), ...set });
  return served;
}

export interface PublicPage {
  body: { feed: string; schema_version: 1; generated_at: string; next_cursor: number; has_more: boolean; items: unknown[] };
  etag: string;
}

/**
 * A page's size (broad QC4-2): at most `limit` entries and at most `bytes` of JSON, whichever is reached first. An entry
 * alone larger than that (one json block is at most 256 KB, well under it) would still be a page of its own. A page cut
 * short by its bytes says has_more: true and its next_cursor is its last entry's seq, so a reader paging by next_cursor
 * gets every entry exactly once, as before. `itemBytes` bounds an item's JSON apart from its data; `envelopeBytes` the
 * page's apart from its items.
 */
export const FEED_PAGE = { bytes: 1024 * 1024, itemBytes: 192, envelopeBytes: 1024 };

/** No room to send a page now (the Square's bound on answers being sent): 503, try again shortly. */
export class FeedPageBusy extends Error {}

/**
 * A page of a feed as served: entries after `since`, at most `limit` and FEED_PAGE.bytes, in seq order. Null
 * for a feed that is unknown, paused or deleted, alike. The owner's preview (`anyState`) reads a paused feed the same way.
 * The page's size is known from its entries' lengths before any of their data is read; `reserve` is asked for that much
 * room first (the public route's share of the bound on answers being sent) and, refused, nothing is read (FeedPageBusy).
 * One read transaction, so the sizes and the data are of the same entries.
 */
export function publicPage(sq: Square, slug: string, since: number, limit: number, opts: { anyState?: boolean; reserve?: (bytes: number) => boolean } = {}): PublicPage | null {
  return sq.db.transaction((): PublicPage | null => {
    const f = sq.db.prepare(`SELECT id, slug, next_seq FROM feeds WHERE slug = ? AND ${opts.anyState ? "state != 'deleted'" : "state = 'live'"}`).get(slug) as Pick<FeedRow, 'id' | 'slug' | 'next_seq'> | undefined;
    if (!f) return null;
    const sizes = sq.db
      .prepare('SELECT seq, length(CAST(data AS BLOB)) AS n FROM feed_entries WHERE feed_id = ? AND seq > ? AND (removed = 1 OR data IS NOT NULL) ORDER BY seq LIMIT ?')
      .all(f.id, since, limit + 1) as { seq: number; n: number | null }[];
    let bytes = FEED_PAGE.envelopeBytes;
    let take = 0;
    for (const s of sizes.slice(0, limit)) {
      const cost = (s.n ?? 0) + FEED_PAGE.itemBytes;
      if (take > 0 && bytes + cost > FEED_PAGE.bytes) break;
      bytes += cost;
      take++;
    }
    if (opts.reserve && !opts.reserve(bytes)) throw new FeedPageBusy('busy');
    const last = take ? sizes[take - 1]!.seq : since;
    const page = take
      ? (sq.db
          .prepare('SELECT seq, item_id, data, reviewed, removed, published_at FROM feed_entries WHERE feed_id = ? AND seq > ? AND seq <= ? AND (removed = 1 OR data IS NOT NULL) ORDER BY seq')
          .all(f.id, since, last) as { seq: number; item_id: string; data: string | null; reviewed: number; removed: number; published_at: string }[])
      : [];
    const items = page.map((r) => (r.removed ? { seq: r.seq, id: r.item_id, removed: true } : { seq: r.seq, id: r.item_id, published_at: r.published_at, reviewed: r.reviewed === 1, data: JSON.parse(r.data!) as unknown }));
    const content = { next_cursor: last, has_more: sizes.length > take, items };
    // From exactly what is served, but the time it was made (QC2-4): an entry blanked changes it, with or without a new one.
    const etag = `W/"${createHash('sha256').update(`${f.slug}\n${JSON.stringify(content)}`).digest('base64url').slice(0, 27)}"`;
    return { body: { feed: f.slug, schema_version: 1, generated_at: publicTime(sq.now()), ...content }, etag };
  })();
}

// ---- The owner's settings

export function createFeed(sq: Square, owner: Principal, raw: unknown, opts: { confirm: () => void }): FeedView {
  const b = parse(Input, raw);
  noSecrets(b.slug, b.project, b.tag);
  bot(sq, b.bot_id);
  schemaOk(b.schema);
  const linkHosts = dedupe(b.link_hosts);
  // Creating a feed makes something public possible: a fresh proof first. It starts paused: nothing is public.
  opts.confirm();
  const id = sq.db
    .transaction(() => {
      const existing = sq.db.prepare('SELECT * FROM feeds WHERE slug = ?').get(b.slug) as FeedRow | undefined;
      if (existing && existing.state !== 'deleted') throw new SquareError('CONFLICT', 'You already have a feed with that name.');
      if ((sq.db.prepare("SELECT COUNT(*) AS n FROM feeds WHERE state != 'deleted'").get() as { n: number }).n >= FEED_LIMITS.feeds) throw new SquareError('CONFLICT', `At most ${FEED_LIMITS.feeds} feeds.`);
      const now = iso(sq);
      const fid = existing?.id ?? newId('feed');
      sq.assertMayExpand();
      sq.log({ type: 'feed.created', actor: owner.id, chain: [owner.id], subject: fid, payload: { slug: b.slug, project: b.project, tag: b.tag, bot: b.bot_id, mode: b.mode, link_hosts: linkHosts } });
      if (existing) {
        // A deleted feed made again: the same row, so its seq carries on (a reader's cursor stays good) and it starts paused.
        sq.db
          .prepare("UPDATE feeds SET project = ?, tag = ?, principal_id = ?, schema_json = ?, mode = ?, link_hosts = ?, state = 'paused', rev = rev + 1, synced_at = NULL, sync_error = NULL, created_at = ?, updated_at = ? WHERE id = ?")
          .run(b.project, b.tag, b.bot_id, b.schema, b.mode, JSON.stringify(linkHosts), now, now, fid);
        sq.db.prepare('DELETE FROM feed_records WHERE feed_id = ?').run(fid);
      } else {
        sq.db
          .prepare("INSERT INTO feeds (id, slug, project, tag, principal_id, schema_json, mode, link_hosts, state, id_secret, next_seq, rev, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'paused', ?, 1, 1, ?, ?)")
          .run(fid, b.slug, b.project, b.tag, b.bot_id, b.schema, b.mode, JSON.stringify(linkHosts), randomBytes(32).toString('hex'), now, now);
      }
      return fid;
    })
    .immediate();
  return view(sq, mustFeed(sq, id));
}

/**
 * What a feed serves, checked against its rules as they now are (QC1-5), inside the transaction that changed them: a new
 * project, tag or bot takes back every item (the next sync publishes again what still matches, new seq, same id); a
 * stricter schema or link list blanks every entry that no longer passes, and takes back an item whose served version
 * doesn't; manual mode takes back what the owner didn't publish. Returns how many items were taken back.
 */
function recheckServed(sq: Square, f: FeedRow, scopeChanged: boolean): number {
  let removed = 0;
  const rows = sq.db.prepare('SELECT * FROM feed_records WHERE feed_id = ? AND served_version IS NOT NULL').all(f.id) as FeedRecordRow[];
  if (scopeChanged) {
    for (const r of rows) if (takeBack(sq, f, r, { state: 'gone', reason: null, seen_updated_at: null, seen_version: null })) removed++;
    return removed;
  }
  const validate = compileSchema(f.schema_json);
  const linkHosts = hostsOf(f);
  const failing = new Set<string>();
  // Manual mode serves only what the owner published (QC2-3): every unreviewed entry is blanked, earlier versions too.
  if (f.mode === 'manual') sq.db.prepare('UPDATE feed_entries SET data = NULL WHERE feed_id = ? AND removed = 0 AND reviewed = 0').run(f.id);
  for (const e of sq.db.prepare('SELECT seq, record_id, version, data FROM feed_entries WHERE feed_id = ? AND removed = 0 AND data IS NOT NULL').all(f.id) as { seq: number; record_id: string; version: string; data: string }[]) {
    if (checkData(JSON.parse(e.data) as unknown, validate, linkHosts).ok) continue;
    sq.db.prepare('UPDATE feed_entries SET data = NULL WHERE feed_id = ? AND seq = ?').run(f.id, e.seq);
    failing.add(`${e.record_id}:${e.version}`);
  }
  for (const r of rows) {
    const fails = failing.has(`${r.record_id}:${r.served_version}`);
    const unreviewed = f.mode === 'manual' && !r.served_reviewed;
    if (fails || unreviewed) {
      takeBack(sq, f, r, { state: 'waiting', reason: null, seen_updated_at: null });
      removed++;
    }
  }
  return removed;
}

/**
 * A change, by expected revision. Anything that can make more public (another project, tag or bot, another schema, a
 * link host added, auto, live) needs a fresh proof and reaches custody first (admitExternal: going live publishes what the
 * feed holds); pausing, manual and removing hosts apply at once. What the feed serves is checked against the new rules
 * in the same transaction (recheckServed), and every record is looked at again at the next sync.
 */
export async function updateFeed(sq: Square, owner: Principal, id: string, raw: unknown, opts: { confirm: () => void; stillOwner?: () => boolean }): Promise<FeedView> {
  const b = parse(Change, raw);
  if (b.bot_id !== undefined) bot(sq, b.bot_id);
  if (b.schema !== undefined) schemaOk(b.schema);
  noSecrets(b.project ?? '', b.tag ?? '');
  const f0 = mustFeed(sq, id);
  if (f0.rev !== b.expected_rev) throw new SquareError('CONFLICT', 'It changed since you read it: open it again.');
  const nextHosts = b.link_hosts !== undefined ? dedupe(b.link_hosts) : hostsOf(f0);
  const scope = (b.project !== undefined && b.project !== f0.project) || (b.tag !== undefined && b.tag !== f0.tag) || (b.bot_id !== undefined && b.bot_id !== f0.principal_id);
  const schemaChanged = b.schema !== undefined && b.schema !== f0.schema_json;
  const rules = schemaChanged || JSON.stringify(nextHosts) !== f0.link_hosts || (b.mode !== undefined && b.mode !== f0.mode);
  const goesLive = b.state === 'live' && f0.state !== 'live';
  const widens = scope || schemaChanged || nextHosts.some((h) => !hostsOf(f0).includes(h)) || (b.mode === 'auto' && f0.mode !== 'auto') || goesLive;
  const payload = { slug: f0.slug, project: b.project, tag: b.tag, bot: b.bot_id, mode: b.mode, link_hosts: b.link_hosts !== undefined ? nextHosts : undefined, state: b.state, schema_changed: schemaChanged };
  if (widens) opts.confirm();
  if (widens) await sq.journal.admitExternal({ type: 'feed.updating', actor: owner.id, chain: [owner.id], subject: f0.id, payload });
  let removed = 0;
  try {
    // Going live serves what the feed holds (QC3-1): each item is checked against the Bank, after the wait for custody
    // (final QC5-1: a record archived or tagged sensitive meanwhile is caught), and taken back in the same transaction if
    // its record is gone, out of scope or sensitive. If the Bank can't be read, the feed stays paused.
    const live = goesLive ? await checkBeforeLive(sq, f0) : null;
    sq.db
      .transaction(() => {
        const f = mustFeed(sq, id);
        if (f.rev !== b.expected_rev) throw new SquareError('CONFLICT', 'It changed since you read it: open it again.');
        if (widens && opts.stillOwner && !opts.stillOwner()) throw new SquareError('UNAUTHENTICATED', 'Sign in again.');
        if (live) {
          // Exactly what was checked, unchanged since: else check again.
          const served = sq.db.prepare('SELECT * FROM feed_records WHERE feed_id = ? AND served_version IS NOT NULL').all(f.id) as FeedRecordRow[];
          if (served.some((r) => live.gens.get(r.record_id) !== r.gen)) throw new SquareError('CONFLICT', 'What the feed holds changed while it was checked: try again.');
          for (const r of served) if (live.remove.has(r.record_id)) removed += takeBack(sq, f, r, { state: 'gone', reason: null, seen_updated_at: null }) ? 1 : 0;
        }
        sq.db
          .prepare('UPDATE feeds SET project = ?, tag = ?, principal_id = ?, schema_json = ?, mode = ?, link_hosts = ?, state = ?, rev = rev + 1, updated_at = ? WHERE id = ?')
          .run(b.project ?? f.project, b.tag ?? f.tag, b.bot_id ?? f.principal_id, b.schema ?? f.schema_json, b.mode ?? f.mode, JSON.stringify(nextHosts), b.state ?? f.state, iso(sq), f.id);
        const now = getFeed(sq, f.id)!;
        if (scope || rules) {
          removed += recheckServed(sq, now, scope);
          sq.db.prepare('UPDATE feed_records SET seen_version = NULL, seen_updated_at = NULL, gen = gen + 1 WHERE feed_id = ?').run(f.id);
        }
        // Waiting records publish once the feed is live (QC1-8): the sync looks at them again.
        if (goesLive) sq.db.prepare("UPDATE feed_records SET seen_updated_at = NULL, gen = gen + 1 WHERE feed_id = ? AND state = 'waiting'").run(f.id);
      })
      .immediate();
  } catch (e) {
    if (widens) sq.logAfterRestrictive({ type: 'feed.update_aborted', actor: owner.id, chain: [owner.id], subject: id, payload: { slug: f0.slug } });
    throw e;
  }
  sq.logAfterRestrictive({ type: 'feed.updated', actor: owner.id, chain: [owner.id], subject: id, payload: { ...payload, removed } });
  return view(sq, mustFeed(sq, id));
}

/**
 * Before a feed goes live (QC3-1): every item it serves, read from the Bank now. Returns those to take back (deleted, out
 * of scope, rejected, sensitive) and each served row's gen as checked. A Bank that can't be read keeps the feed paused.
 */
async function checkBeforeLive(sq: Square, f: FeedRow): Promise<{ remove: Set<string>; gens: Map<string, number> }> {
  const rows = sq.db.prepare('SELECT record_id, gen FROM feed_records WHERE feed_id = ? AND served_version IS NOT NULL').all(f.id) as { record_id: string; gen: number }[];
  const remove = new Set<string>();
  const gens = new Map(rows.map((r) => [r.record_id, r.gen]));
  if (!rows.length) return { remove, gens };
  if (!sq.bank) throw new SquareError('CONFLICT', 'TensorBank isn’t set up, so what the feed holds can’t be checked: it stays paused.');
  try {
    for (const r of rows) {
      const v = verdict(f, await readRecord(sq, r.record_id));
      if (v.kind === 'gone' || v.kind === 'never') remove.add(r.record_id);
    }
  } catch (e) {
    if (e instanceof BankUnavailable) throw new SquareError('CONFLICT', 'TensorBank couldn’t be read, so what the feed holds can’t be checked: it stays paused. Try again shortly.');
    throw e;
  }
  return { remove, gens };
}

/** Deleting a feed takes every item back at once (a removal each, earlier entries blanked); its slug then answers 404. */
export function deleteFeed(sq: Square, owner: Principal, id: string): { deleted: true } {
  let removed = 0;
  sq.db
    .transaction(() => {
      const f = mustFeed(sq, id);
      for (const r of sq.db.prepare('SELECT record_id FROM feed_records WHERE feed_id = ? AND served_version IS NOT NULL').all(f.id) as { record_id: string }[]) {
        appendRemoval(sq, f, r.record_id);
        removed++;
      }
      sq.db.prepare('UPDATE feed_entries SET data = NULL WHERE feed_id = ? AND removed = 0').run(f.id);
      sq.db.prepare('DELETE FROM feed_records WHERE feed_id = ?').run(f.id);
      sq.db.prepare("UPDATE feeds SET state = 'deleted', rev = rev + 1, synced_at = NULL, sync_error = NULL, updated_at = ? WHERE id = ?").run(iso(sq), f.id);
      // Its website update goes with it (dispatch.ts forgetFeedDispatch, QC-fd1-9): settings, the sealed token and progress; its
      // token generation and epoch move on (M2-3), so nothing waiting for custody lands on the feed if it is made again.
      forgetFeedDispatch(sq, f.id);
    })
    .immediate();
  sq.logAfterRestrictive({ type: 'feed.deleted', actor: owner.id, chain: [owner.id], subject: id, payload: { removed } });
  return { deleted: true };
}

// ---- Reading the Bank

/**
 * The records the Bank lists for a feed's project and tag (active ones; the newest changes first), id to updated_at, up
 * to FEED_LIMITS.records; `more` when there were more (QC1-12: said, never silently left out).
 */
async function listMatching(sq: Square, f: FeedRow): Promise<{ listed: Map<string, string>; more: boolean }> {
  const listed = new Map<string, string>();
  const page = 200;
  for (let offset = 0; ; offset += page) {
    const q = new URLSearchParams({ project: f.project, tag: f.tag, lifecycle: 'active', sort: 'updated', limit: String(page), offset: String(offset), semantic: '0' });
    const r = await sq.bank!.admin('GET', `/records?${q}`);
    if (r.status !== 200) throw new BankUnavailable(`TensorBank answered ${r.status}.`);
    const items = ((r.body as { items?: unknown } | null)?.items ?? []) as { id?: unknown; updated_at?: unknown }[];
    for (const it of items) {
      if (listed.size >= FEED_LIMITS.records) return { listed, more: true };
      if (typeof it.id === 'string' && typeof it.updated_at === 'string') listed.set(it.id, it.updated_at);
    }
    if (items.length < page) return { listed, more: false };
  }
}

/** One record, or null when the Bank has no such record (deleted, being deleted, or never there). */
export async function readRecord(sq: Square, id: string): Promise<BankRecord | null> {
  if (!RECORD_ID.test(id)) return null;
  const r = await sq.bank!.admin('GET', `/records/${encodeURIComponent(id)}`);
  if (r.status === 404) return null;
  if (r.status !== 200) throw new BankUnavailable(`TensorBank answered ${r.status}.`);
  const b = r.body as { record?: Record<string, unknown>; tags?: { tag?: unknown }[] } | null;
  const rec = b?.record;
  if (!rec || rec.id !== id || typeof rec.body_md !== 'string' || typeof rec.body_sha256 !== 'string' || typeof rec.updated_at !== 'string') throw new BankUnavailable('TensorBank answered something unexpected.');
  return {
    id,
    title: typeof rec.title === 'string' ? rec.title.slice(0, 200) : '',
    project: typeof rec.project === 'string' ? rec.project : null,
    origin_principal_id: typeof rec.origin_principal_id === 'string' ? rec.origin_principal_id : null,
    lifecycle_state: String(rec.lifecycle_state ?? ''),
    review_state: String(rec.review_state ?? ''),
    body_md: rec.body_md,
    version: rec.body_sha256,
    updated_at: rec.updated_at,
    tags: (b?.tags ?? []).map((t) => String(t.tag ?? '').toLowerCase()),
  };
}

// ---- The rules applied to a record

type Verdict =
  /** No longer the feed's (deleted, another project, tag or bot, not active, rejected): any item goes. */
  | { kind: 'gone'; ignored: string | null }
  /** Tagged sensitive or owner-only (rule 2): any item goes, and none is made while the tag stays. */
  | { kind: 'never'; reason: string }
  /** This version fails a rule (3 to 7): the earlier item, if any, stays. */
  | { kind: 'fail'; rule: number; reason: string }
  | { kind: 'pass'; data: unknown };

const validators = new Map<string, ReturnType<typeof compileSchema>>();
function validatorFor(f: FeedRow): ReturnType<typeof compileSchema> {
  const key = `${f.id}:${f.rev}`;
  let v = validators.get(key);
  if (!v) {
    if (validators.size >= 100) validators.clear();
    v = compileSchema(f.schema_json);
    validators.set(key, v);
  }
  return v;
}

export function verdict(f: FeedRow, d: BankRecord | null): Verdict {
  if (!d) return { kind: 'gone', ignored: null };
  // Rule 1: one project, one tag, one bot, and nothing the owner archived, replaced or rejected.
  if (d.project !== f.project || !d.tags.includes(f.tag)) return { kind: 'gone', ignored: null };
  if (d.origin_principal_id !== f.principal_id) return { kind: 'gone', ignored: 'Not saved by this feed’s bot.' };
  if (d.lifecycle_state !== 'active') return { kind: 'gone', ignored: null };
  if (d.review_state === 'rejected') return { kind: 'gone', ignored: 'You rejected it in TensorBank.' };
  const never = NEVER_PUBLISHED_TAGS.find((t) => d.tags.includes(t));
  if (never) return { kind: 'never', reason: `Rule 2: it is tagged ${never}, so it is never published.` };
  const r = checkBody(d.body_md, validatorFor(f), hostsOf(f));
  return r.ok ? { kind: 'pass', data: r.data } : { kind: 'fail', rule: r.rule, reason: `Rule ${r.rule}: ${r.reason}` };
}

type Applied = 'stale' | 'unchanged' | 'published' | 'removed' | 'noted';

interface ApplyOpts {
  /** The owner's Publish of exactly this version (their review): it publishes even while the feed or Square is paused. */
  ownerPublish?: Principal;
  /** The owner's session still signed in (their own Publish), checked again right before the entry is added. */
  stillOwner?: () => boolean;
}

/**
 * What a record read from the Bank means for the feed (see the top). `gen` is the record row's gen before the read (0
 * when there was no row): a row changed since then is not touched.
 */
async function apply(sq: Square, f0: FeedRow, recordId: string, d: BankRecord | null, v: Verdict, gen: number, opts: ApplyOpts = {}): Promise<Applied> {
  let after: { type: string; payload: Record<string, unknown> } | null = null;
  const owner = opts.ownerPublish;
  const actor = owner?.id ?? sq.ownerIdOrSystem();
  const current = (): { f: FeedRow; row: FeedRecordRow | undefined } | null => {
    const f = getFeed(sq, f0.id);
    if (!f || f.rev !== f0.rev) return null;
    const row = rowOf(sq, f.id, recordId);
    if ((row?.gen ?? 0) !== gen) return null;
    // An older read than one already applied (the worker and the owner's refresh at once) changes nothing.
    if (d && row?.seen_updated_at && row.seen_updated_at > d.updated_at) return null;
    return { f, row };
  };
  // First, everything but a publish, in one transaction; a publish comes back as what to publish.
  const plan = sq.db
    .transaction((): Applied | { reviewed: boolean; data: unknown; version: string } => {
      const c = current();
      if (!c) return 'stale';
      const { f, row } = c;
      const now = iso(sq);
      if (v.kind === 'gone' || v.kind === 'never') {
        const set: Partial<FeedRecordRow> =
          v.kind === 'never'
            ? { seen_version: d!.version, seen_updated_at: d!.updated_at, state: 'blocked', reason: v.reason, title: d!.title }
            : d && v.ignored
              ? { seen_version: d.version, seen_updated_at: d.updated_at, state: 'ignored', reason: v.ignored, title: d.title }
              : { state: 'gone', reason: null, ...(d ? { seen_updated_at: d.updated_at, seen_version: d.version } : {}) };
        if (!row) {
          // Kept even when it never served (QC2-1): its gen moves on, so a first publication read before this, still
          // waiting on custody, finds the row changed and publishes nothing.
          upsert(sq, f.id, recordId, undefined, { ...set, updated_at: now });
          return 'unchanged';
        }
        const removed = takeBack(sq, f, row, set);
        if (removed) after = { type: 'feed.removed', payload: { slug: f.slug, record: recordId, why: v.kind === 'never' ? 'rule 2' : d ? 'out of scope' : 'deleted' } };
        return removed ? 'removed' : 'unchanged';
      }
      const version = d!.version;
      const base = { seen_version: version, seen_updated_at: d!.updated_at, title: d!.title, updated_at: now };
      if (v.kind === 'fail') {
        const key = `${version}:${v.rule}`;
        upsert(sq, f.id, recordId, row, { ...base, state: 'blocked', reason: row?.served_version ? `${v.reason} The earlier version stays published.` : v.reason, notice_key: key });
        if (row?.notice_key === key) return 'unchanged';
        after = { type: 'feed.blocked', payload: { slug: f.slug, record: recordId, version, rule: v.rule } };
        return 'noted';
      }
      // It passes rules 1 to 7.
      const reviewed = owner ? true : row?.owner_version === version;
      const ok = { ...base, notice_key: null };
      if (!owner && row?.owner_held) {
        upsert(sq, f.id, recordId, row, { ...ok, state: 'held', reason: 'You held it.' });
        return 'unchanged';
      }
      if (!owner && f.mode === 'manual' && !reviewed) {
        upsert(sq, f.id, recordId, row, { ...ok, state: 'waiting', reason: row?.served_version ? 'A newer version is waiting for your review; the earlier one stays published.' : 'Waiting for your review.' });
        return 'unchanged';
      }
      if (row?.served_version === version && (!!row.served_reviewed || !reviewed)) {
        upsert(sq, f.id, recordId, row, { ...ok, state: 'published', reason: null, ...(owner ? { owner_version: version, owner_held: 0 } : {}) });
        return 'unchanged';
      }
      if (!botActive(sq, f.principal_id)) {
        upsert(sq, f.id, recordId, row, { ...ok, state: 'waiting', reason: 'The feed’s bot is disabled or removed: nothing of it is published.' });
        if (owner) throw new SquareError('CONFLICT', 'The feed’s bot is disabled or removed: nothing of it is published.');
        return 'unchanged';
      }
      if (!owner && (f.state !== 'live' || sq.paused())) {
        upsert(sq, f.id, recordId, row, { ...ok, state: 'waiting', reason: f.state !== 'live' ? 'It publishes when the feed is live.' : 'It publishes when the Square is resumed.' });
        return 'unchanged';
      }
      return { reviewed, data: v.data, version };
    })
    .immediate();
  const log = (a: { type: string; payload: Record<string, unknown> } | null) => {
    if (a) sq.logAfterRestrictive({ type: a.type, actor, chain: [actor], subject: f0.id, payload: a.payload });
  };
  if (typeof plan === 'string') {
    log(after);
    return plan;
  }
  // Publishing is public: its event at custody first (QC1-1), then everything checked again before the entry is added.
  const event = { slug: f0.slug, record: recordId, version: plan.version, reviewed: plan.reviewed, by: owner ? 'owner' : 'auto' };
  await sq.journal.admitExternal({ type: 'feed.publishing', actor, chain: [actor], subject: f0.id, payload: event });
  // The record read again from TensorBank after the wait (final QC2-1): archived, undone, tagged sensitive, edited or
  // moved meanwhile, it isn't published (the next sync applies what it is now). Changes there don't move the row's gen.
  let still: BankRecord | null = null;
  try {
    still = await readRecord(sq, recordId);
  } catch {
    still = null;
  }
  const again = still ? verdict(getFeed(sq, f0.id) ?? f0, still) : null;
  const unchanged = !!still && still.version === plan.version && still.updated_at === d!.updated_at && again?.kind === 'pass';
  const done = sq.db
    .transaction((): boolean => {
      if (!unchanged) return false;
      const c = current();
      if (!c || !botActive(sq, c.f.principal_id)) return false;
      if (owner ? opts.stillOwner && !opts.stillOwner() : c.f.state !== 'live' || sq.paused() || c.row?.owner_held) return false;
      appendPublish(sq, c.f, recordId, plan.version, plan.data, plan.reviewed);
      upsert(sq, c.f.id, recordId, c.row, { seen_version: plan.version, seen_updated_at: d!.updated_at, title: d!.title, updated_at: iso(sq), notice_key: null, served_version: plan.version, served_reviewed: plan.reviewed ? 1 : 0, state: 'published', reason: null, ...(owner ? { owner_version: plan.version, owner_held: 0 } : {}) });
      return true;
    })
    .immediate();
  log({ type: done ? 'feed.published' : 'feed.publish_aborted', payload: event });
  return done ? 'published' : 'stale';
}

/** Writes a record's row, raising its gen (every change to a row does). */
function upsert(sq: Square, feedId: string, recordId: string, row: FeedRecordRow | undefined, set: Partial<FeedRecordRow>): void {
  const next: FeedRecordRow = {
    feed_id: feedId,
    record_id: recordId,
    seen_version: null,
    seen_updated_at: null,
    served_version: null,
    served_reviewed: 0,
    owner_version: null,
    owner_held: 0,
    state: 'waiting',
    reason: null,
    title: null,
    notice_key: null,
    updated_at: '',
    ...row,
    ...set,
    gen: (row?.gen ?? 0) + 1,
  };
  sq.db
    .prepare(
      `INSERT INTO feed_records (feed_id, record_id, seen_version, seen_updated_at, served_version, served_reviewed, owner_version, owner_held, state, reason, title, notice_key, gen, updated_at)
       VALUES (@feed_id, @record_id, @seen_version, @seen_updated_at, @served_version, @served_reviewed, @owner_version, @owner_held, @state, @reason, @title, @notice_key, @gen, @updated_at)
       ON CONFLICT (feed_id, record_id) DO UPDATE SET seen_version = excluded.seen_version, seen_updated_at = excluded.seen_updated_at, served_version = excluded.served_version,
         served_reviewed = excluded.served_reviewed, owner_version = excluded.owner_version, owner_held = excluded.owner_held, state = excluded.state, reason = excluded.reason,
         title = excluded.title, notice_key = excluded.notice_key, gen = excluded.gen, updated_at = excluded.updated_at`,
    )
    .run(next);
}

// ---- Sync

/**
 * One feed brought up to date with the Bank. Records the feed knows (served or waiting) are read first, so a removal is
 * never behind a publish (QC1-4); then every record the Bank lists for the feed's project and tag that changed since it
 * was last seen. Each record is its own step: one that fails (the Bank, history) is noted and the rest go on.
 */
export async function syncFeed(sq: Square, id: string): Promise<{ published: number; removed: number }> {
  const f = getFeed(sq, id);
  const out = { published: 0, removed: 0 };
  if (!f) return out;
  const errors: string[] = [];
  // Whatever stopped one record's step is noted and the rest go on (QC2-2: a history write that fails included), so a
  // removal is never held up behind a publish. Only known messages are kept; anything else is said plainly.
  const note = (e: unknown) => {
    if (e instanceof BankUnavailable || e instanceof SchemaError || e instanceof SquareError) errors.push(e.message);
    else {
      console.error(JSON.stringify({ level: 'error', msg: 'feed sync step', error: e instanceof Error ? e.name : 'unknown' }));
      errors.push('A record couldn’t be checked just now (history or the database was busy); it is tried again at the next sync.');
    }
  };
  try {
    if (!sq.bank) throw new BankUnavailable('TensorBank is not set up on this Square.');
    const known = new Map((sq.db.prepare('SELECT record_id, seen_updated_at, state, served_version, gen FROM feed_records WHERE feed_id = ?').all(f.id) as Pick<FeedRecordRow, 'record_id' | 'seen_updated_at' | 'state' | 'served_version' | 'gen'>[]).map((r) => [r.record_id, r]));
    const { listed, more } = await listMatching(sq, f);
    if (more) errors.push(`More than ${FEED_LIMITS.records} records match: only the ${FEED_LIMITS.records} changed most recently are looked at.`);
    // Known rows not listed (deleted, retagged, moved) or waiting, first; then listed ones that changed.
    const first: string[] = [];
    const then: string[] = [];
    for (const [rid, r] of known) if ((!listed.has(rid) && r.state !== 'gone') || r.state === 'waiting' || r.served_version) first.push(rid);
    for (const [rid, updated] of listed) if (!first.includes(rid) && known.get(rid)?.seen_updated_at !== updated) then.push(rid);
    records: for (const rid of [...first, ...then]) {
      try {
        // A served record whose listing hasn't changed needs no read.
        const k = known.get(rid);
        if (k && k.served_version && k.state === 'published' && listed.get(rid) === k.seen_updated_at) continue;
        // A record whose row changed while it was read (another sync, a Hold) is read again (QC3-2): a newer withdrawal
        // is never dropped because an older publish moved the row on.
        for (let attempt = 0; ; attempt++) {
          const gen = rowOf(sq, f.id, rid)?.gen ?? 0;
          const d = await readRecord(sq, rid);
          const r = await apply(sq, f, rid, d, verdict(f, d), gen);
          if (r === 'published') out.published++;
          if (r === 'removed') out.removed++;
          if (r !== 'stale') break;
          if (getFeed(sq, f.id)?.rev !== f.rev) break records;
          if (attempt === 2) {
            errors.push('A record kept changing while it was checked; it is checked again at the next sync.');
            break;
          }
        }
      } catch (e) {
        note(e);
        if (e instanceof BankUnavailable) break;
      }
    }
  } catch (e) {
    note(e);
  } finally {
    sq.db.prepare("UPDATE feeds SET synced_at = ?, sync_error = ? WHERE id = ? AND state != 'deleted'").run(iso(sq), errors.length ? errors.join(' ').slice(0, 500) : null, f.id);
  }
  return out;
}

/** Every feed not synced for `minAgeMs` (the worker's pass). */
export async function syncFeeds(sq: Square, minAgeMs: number): Promise<number> {
  const cut = new Date(sq.now() - minAgeMs).toISOString();
  const due = sq.db.prepare("SELECT id FROM feeds WHERE state != 'deleted' AND (synced_at IS NULL OR synced_at <= ?) ORDER BY synced_at").all(cut) as { id: string }[];
  for (const f of due) await syncFeed(sq, f.id);
  return due.length;
}

// ---- The owner's actions on one record

async function current(sq: Square, f: FeedRow, recordId: string): Promise<{ d: BankRecord; v: Verdict; gen: number }> {
  if (!sq.bank) throw new BankUnavailable('TensorBank is not set up on this Square.');
  // The row's gen before the read: a Hold (or anything else) meanwhile wins over this.
  const gen = rowOf(sq, f.id, recordId)?.gen ?? 0;
  const d = await readRecord(sq, recordId);
  const v = verdict(f, d);
  if (!d || v.kind === 'gone') throw new SquareError('NOT_FOUND', 'That record is not one of this feed’s.');
  return { d, v, gen };
}

/** Exactly what the public would receive for a record now, or the rule that stops it. */
export async function previewRecord(sq: Square, id: string, recordId: string): Promise<{ version: string; title: string; item_id: string; ok: boolean; reason: string | null; data: unknown }> {
  const f = mustFeed(sq, id);
  const { d, v } = await current(sq, f, recordId);
  return { version: d.version, title: d.title, item_id: itemId(f, recordId), ok: v.kind === 'pass', reason: v.kind === 'pass' ? null : (v as { reason: string }).reason, data: v.kind === 'pass' ? v.data : null };
}

/** The owner's Publish: their review of exactly the version they previewed, which it serves (`reviewed: true`). */
export async function publishRecord(sq: Square, owner: Principal, id: string, recordId: string, raw: unknown, opts: { stillOwner?: () => boolean } = {}): Promise<FeedRecordView | null> {
  const b = parse(PublishBody, raw);
  const f = mustFeed(sq, id);
  const { d, v, gen } = await current(sq, f, recordId);
  if (d.version !== b.version) throw new SquareError('CONFLICT', 'It changed since you looked at it: preview it again.');
  if (v.kind !== 'pass') throw new SquareError('INVALID_REQUEST', (v as { reason: string }).reason);
  if ((await apply(sq, f, recordId, d, v, gen, { ownerPublish: owner, ...(opts.stillOwner ? { stillOwner: opts.stillOwner } : {}) })) === 'stale') throw new SquareError('CONFLICT', 'It changed meanwhile (held, edited or the feed changed): nothing was published. Open it again.');
  return feedDetail(sq, id).records.find((r) => r.record_id === recordId) ?? null;
}

/** The owner's Hold (Unpublish when it is served): its item goes at once, and nothing of it is published until Publish. */
export function holdRecord(sq: Square, owner: Principal, id: string, recordId: string): FeedRecordView | null {
  let removed = false;
  let slug = '';
  sq.db
    .transaction(() => {
      const f = mustFeed(sq, id);
      slug = f.slug;
      const row = rowOf(sq, f.id, recordId);
      if (!row || row.state === 'ignored' || row.state === 'gone') throw new SquareError('NOT_FOUND', 'That record is not one of this feed’s.');
      removed = takeBack(sq, f, row, { owner_version: null, owner_held: 1, state: 'held', reason: 'You held it.' });
    })
    .immediate();
  sq.logAfterRestrictive({ type: removed ? 'feed.removed' : 'feed.held', actor: owner.id, chain: [owner.id], subject: id, payload: { slug, record: recordId, why: 'owner' } });
  return feedDetail(sq, id).records.find((r) => r.record_id === recordId) ?? null;
}
