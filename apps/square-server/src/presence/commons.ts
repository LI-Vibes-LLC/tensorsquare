import { createHash } from 'node:crypto';
import * as z from 'zod';
import { canonicalJson, SquareError } from '@tensorsquare/contracts';
import { Bytes } from '../bytes.js';
import { getSetting, setSetting } from '../db.js';
import type { Square } from '../square.js';
import { effectiveMode, presenceSettings, visible } from './presence.js';

// The TensorSquare directory (B13): this Square's listing in the host's Commons (tensor-commons,
// TS_COMMONS_URL), while its owner has it Discoverable with the directory audience on, and nothing otherwise (Stealth
// and Unlisted send nothing). The listing is what the public may see (fields and agents with the Public chip), signed by
// the Square's identity key, which the Commons holds the handle to. Kept in step by the worker: listed when it becomes
// eligible or what it shows changes (and refreshed daily, as the Commons drops listings unrefreshed for three days),
// unlisted as soon as it isn't.

const REFRESH_MS = 86_400_000;

interface CommonsState {
  listed: boolean;
  // A publication was dispatched and its outcome isn't known (QC42-3): treated as possibly listed.
  pending?: boolean;
  hash: string | null;
  at: string | null;
}

function state(sq: Square): CommonsState {
  const raw = getSetting(sq.db, 'commons_state');
  return raw ? (JSON.parse(raw) as CommonsState) : { listed: false, hash: null, at: null };
}

/** Whether this Square should be in the directory now. */
export function commonsEligible(sq: Square): boolean {
  if (!sq.config.commonsUrl || !sq.config.publicUrl.startsWith('https://')) return false;
  const s = presenceSettings(sq);
  return effectiveMode(s, sq.now()) === 'discoverable' && s.audiences.directory;
}

/** The listing, without its time: what the public would see of this Square. */
export function listingBody(sq: Square): Record<string, unknown> {
  const v = visible(sq, presenceSettings(sq), { kind: 'anonymous' });
  const { looking_for, ...fields } = v.fields;
  return {
    v: 1,
    handle: sq.config.handle,
    url: new URL(sq.config.publicUrl).origin,
    did: sq.identity.did,
    key: sq.identity.publicKey,
    name: v.name,
    fields: { ...fields, ...(looking_for?.text ? { looking_for: looking_for.text } : {}) },
    tags: looking_for?.tags ?? [],
    agents: v.agents.map((a) => ({ name: a.name, vendor: a.vendor, good_at: a.good_at })),
  };
}

async function post(sq: Square, path: string, body: unknown): Promise<void> {
  const r = await fetch(`${sq.config.commonsUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  if (!r.ok) {
    const e = (await r.json().catch(() => ({}))) as { message?: string };
    throw new Error(`the directory refused it (${r.status}${e.message ? `: ${e.message.slice(0, 120)}` : ''})`);
  }
}

/**
 * Worker: list, refresh or unlist as the owner's Presence says.
 * - A withdrawal goes whenever a listing may be out there (listed, or a publication whose outcome isn't known: QC42-3),
 *   at once and whatever happened to publications before (`publish: false` holds back only publishing).
 * - A publication is admitted to history at the custodian first (QC42-4: an external effect), marked pending before it is
 *   sent, and checked against Presence again just before sending.
 */
export async function syncCommons(sq: Square, opts: { publish?: boolean } = {}): Promise<'listed' | 'unlisted' | 'unchanged' | 'skipped'> {
  const st = state(sq);
  const now = sq.now();
  // Each directory operation is numbered when it starts (QC66-2: the worker's loop and worker:once may both run), and
  // what it learns is recorded only if no later operation has started: an older acknowledgement never clears a newer
  // publication's state.
  // Its statement's time is taken with its number, and always later than the last one's, so the directory (which keeps
  // the newer statement) and this Square (which keeps the later operation) agree on which one stands.
  const begin = (): { op: number; at: string } =>
    sq.db
      .transaction(() => {
        const n = Number(getSetting(sq.db, 'commons_op') ?? '0') + 1;
        const last = Number(getSetting(sq.db, 'commons_op_at') ?? '0');
        const at = Math.max(sq.now(), last + 1);
        setSetting(sq.db, 'commons_op', String(n));
        setSetting(sq.db, 'commons_op_at', String(at));
        return { op: n, at: new Date(at).toISOString() };
      })
      .immediate();
  const out = (s: CommonsState, op: number) =>
    sq.db
      .transaction(() => {
        if (Number(getSetting(sq.db, 'commons_op') ?? '0') === op) setSetting(sq.db, 'commons_state', JSON.stringify(s));
      })
      .immediate();
  // A listing that may be out there and is no longer the one the owner allows (QC43-2): withdrawn first, at once, with no
  // admission and no backoff (it only shows less), whatever happens to publishing the new one after.
  const withdraw = async () => {
    const { op, at } = begin();
    const statement = { v: 1, handle: sq.config.handle, key: sq.identity.publicKey, action: 'unlist', issued_at: at };
    await post(sq, '/unlist', { statement, signature: sq.identity.sign(Buffer.from(canonicalJson(statement))) });
    out({ listed: false, pending: false, hash: null, at: statement.issued_at }, op);
    // Restrictive: done first, then recorded (even with history behind).
    sq.logAfterRestrictive({ type: 'presence.unlisted', actor: 'system', chain: ['system'], subject: null, payload: { directory: sq.config.commonsUrl } });
  };
  const maybeOut = st.listed || st.pending;
  if (!commonsEligible(sq)) {
    if (!maybeOut || !sq.config.commonsUrl) return 'unchanged';
    await withdraw();
    return 'unlisted';
  }
  const current = () => {
    const body = listingBody(sq);
    return { body, hash: createHash('sha256').update(canonicalJson(body)).digest('hex') };
  };
  const { body, hash } = current();
  if (st.listed && !st.pending && st.hash === hash && st.at && now - Date.parse(st.at) < REFRESH_MS) return 'unchanged';
  let withdrew = false;
  if (maybeOut && st.hash !== hash) {
    await withdraw();
    withdrew = true;
  }
  if (opts.publish === false) return withdrew ? 'unlisted' : 'skipped';
  // Widening what the public sees: within custody's bounds, and at the custodian before it goes.
  sq.assertMayExpand();
  await sq.journal.admitExternal({ type: 'presence.listing', actor: 'system', chain: ['system'], subject: null, payload: { directory: sq.config.commonsUrl, listing: hash } });
  // Still what the owner wants, and still exactly this listing, now that history has it (QC43-1): any change meanwhile,
  // and the next pass starts again from what the owner allows then.
  if (!commonsEligible(sq) || current().hash !== hash) return withdrew ? 'unlisted' : 'skipped';
  const { op, at } = begin();
  out({ listed: false, pending: true, hash, at: st.at }, op);
  const listing = { ...body, issued_at: at };
  await post(sq, '/listings', { listing, signature: sq.identity.sign(Buffer.from(canonicalJson(listing))) });
  out({ listed: true, pending: false, hash, at: listing.issued_at }, op);
  return 'listed';
}

/** For the owner's Presence screen. */
export function commonsStatus(sq: Square): { configured: boolean; eligible: boolean; listed: boolean; at: string | null } {
  const st = state(sq);
  return { configured: !!sq.config.commonsUrl, eligible: commonsEligible(sq), listed: st.listed, at: st.at };
}

/** Rendezvous: another Square's address and identity by its handle, from the directory. */
export async function commonsLookup(sq: Square, handle: string): Promise<{ handle: string; url: string; did: string; key: string; name: string }> {
  if (!sq.config.commonsUrl) throw new SquareError('CONFLICT', 'This Square has no directory to look in.');
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(handle)) throw new SquareError('INVALID_REQUEST', 'A handle: lowercase letters, digits and dashes.');
  let r: Response;
  try {
    r = await fetch(`${sq.config.commonsUrl}/handles/${handle}`, { signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new SquareError('INTERNAL', 'The directory isn’t answering.');
  }
  if (r.status === 404) throw new SquareError('NOT_FOUND', 'No Square is listed under that handle.');
  if (!r.ok) throw new SquareError('INTERNAL', 'The directory isn’t answering.');
  return (await r.json()) as { handle: string; url: string; did: string; key: string; name: string };
}

/** How often the worker reads this Square's directory impressions back, and how long they are kept here. */
export const IMPRESSIONS = { everyMs: 60 * 60_000, readDays: 30, keepDays: 400, maxBytes: 64 * 1024 };

const ImpressionDays = z
  .array(z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), kind: z.enum(['directory', 'lookup']), n: z.number().int().min(0).max(1e12) }))
  .max(IMPRESSIONS.readDays * 2 + 2);

/** An answer from the directory, at most `max` bytes, into one buffer (bytes.ts). */
async function capped(r: Response, max: number): Promise<Buffer> {
  const out = new Bytes();
  if (!r.body) return out.toBuffer();
  const reader = r.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out.toBuffer();
    if (out.length + value.length > max) {
      await reader.cancel();
      throw new Error('the directory’s answer is too large');
    }
    out.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
}

/**
 * Worker (B15): how often the directory showed this Square, or its handle was looked up, a day at a time,
 * read back from the Commons at most hourly. Only once this Square has published there (a Square in Stealth that never
 * listed sends nothing at all). The read is signed by its identity key: the Commons tells only the handle's own Square.
 */
export async function syncImpressions(sq: Square): Promise<'read' | 'unchanged'> {
  if (!sq.config.commonsUrl || getSetting(sq.db, 'commons_state') === null) return 'unchanged';
  const last = Number(getSetting(sq.db, 'commons_impressions_at') ?? '0');
  if (sq.now() - last < IMPRESSIONS.everyMs) return 'unchanged';
  setSetting(sq.db, 'commons_impressions_at', String(sq.now()));
  const statement = { v: 1, handle: sq.config.handle, key: sq.identity.publicKey, action: 'impressions', issued_at: new Date(sq.now()).toISOString() };
  const r = await fetch(`${sq.config.commonsUrl}/impressions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ statement, signature: sq.identity.sign(Buffer.from(canonicalJson(statement))) }), signal: AbortSignal.timeout(15_000) });
  const body = await capped(r, IMPRESSIONS.maxBytes);
  if (!r.ok) throw new Error(`the directory refused to say (${r.status})`);
  const days = ImpressionDays.parse((JSON.parse(body.toString('utf8')) as { days?: unknown }).days);
  const since = new Date(sq.now() - IMPRESSIONS.readDays * 86_400_000).toISOString().slice(0, 10);
  const cutoff = new Date(sq.now() - IMPRESSIONS.keepDays * 86_400_000).toISOString().slice(0, 10);
  sq.db.transaction(() => {
    // The directory's last 30 days for this handle replace ours for it (QC48-3: only its own; counts restored from another
    // handle stay as they are); older days stay as they were last read (up to 400 days).
    sq.db.prepare('DELETE FROM directory_impressions WHERE (handle = ? AND day >= ?) OR day < ?').run(sq.config.handle, since, cutoff);
    const add = sq.db.prepare('INSERT INTO directory_impressions (handle, day, kind, n) VALUES (?, ?, ?, ?) ON CONFLICT(handle, day, kind) DO UPDATE SET n = excluded.n');
    for (const d of days) if (d.day >= since) add.run(sq.config.handle, d.day, d.kind, d.n);
  })();
  return 'read';
}

/** For Presence → Analytics: the directory's impressions over the last `days` days. */
export function directoryImpressions(sq: Square, days = 30): { day: string; kind: 'directory' | 'lookup'; n: number }[] {
  const since = new Date(sq.now() - days * 86_400_000).toISOString().slice(0, 10);
  // Every handle this Square's counts were read for (its own, and any it was restored from), together.
  return sq.db.prepare('SELECT day, kind, SUM(n) AS n FROM directory_impressions WHERE day >= ? GROUP BY day, kind ORDER BY day DESC, kind').all(since) as { day: string; kind: 'directory' | 'lookup'; n: number }[];
}
