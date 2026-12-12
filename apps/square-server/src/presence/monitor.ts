import { createHash, randomUUID } from 'node:crypto';
import * as z from 'zod';
import { SquareError } from '@tensorsquare/contracts';
import { findSecrets, redactSecrets } from '@tensorsquare/policy';
import { ownerModelCall } from '../connections/connections.js';
import { getSetting, setSetting } from '../db.js';
import type { Principal } from '../principals.js';
import type { Square } from '../square.js';
import { presenceSettings } from './presence.js';

// The answer-engine monitor (B14): on a schedule the owner sets, the questions they choose ("who is <name>",
// "what is <handle>") are asked of the models they pick, through one of their own model connections (its allowlist and
// daily budget apply to every call: nothing here spends past it). The answers are kept and compared with the last ones,
// so the owner sees what the engines say about them and when it changes. It never scrapes a vendor's site, and nothing
// runs until the owner turns it on.

export const MonitorSettings = z.object({
  enabled: z.boolean().default(false),
  connection_id: z.string().max(40).nullable().default(null),
  models: z.array(z.string().min(1).max(120)).max(3).default([]),
  questions: z.array(z.string().trim().min(3).max(200)).max(5).default([]),
  every: z.enum(['daily', 'weekly']).default('weekly'),
});
export type MonitorSettings = z.infer<typeof MonitorSettings>;

const KEEP_PER_PAIR = 30;
const ANSWER_CAP = 4000;
const EVERY_MS = { daily: 86_400_000, weekly: 7 * 86_400_000 } as const;

export function monitorSettings(sq: Square): MonitorSettings {
  const raw = getSetting(sq.db, 'answer_monitor');
  const parsed = raw ? MonitorSettings.safeParse(JSON.parse(raw)) : null;
  if (parsed?.success) return parsed.data;
  // Suggested questions, from what the owner already shows.
  const name = presenceSettings(sq).profile.name.value || sq.config.handle;
  return MonitorSettings.parse({ questions: [`Who is ${name}?`, `What is ${sq.config.handle} on TensorSquare?`] });
}

/** Every change to the settings, numbered (QC46-2): a round belongs to the revision it started under. */
export const monitorRev = (sq: Square): number => Number(getSetting(sq.db, 'answer_monitor_rev') ?? '0');
const revision = monitorRev;

function save(sq: Square, s: MonitorSettings): void {
  sq.db.transaction(() => {
    setSetting(sq.db, 'answer_monitor', JSON.stringify(s));
    setSetting(sq.db, 'answer_monitor_rev', String(revision(sq) + 1));
  })();
}

/**
 * The owner's settings. Turning it on is the owner's choice of spend (within the connection's budget), so it is custody's
 * to allow (QC45-5): any change that leaves it on may ask more of the engines (another model, question or connection),
 * so it waits for history and is logged before it applies; turning it off applies at once and is logged after. A question
 * is sent to the engines, so none may carry a password, key or token (QC46-1). A save from settings that changed since
 * (expected_rev, the revision it was edited from) may turn it off, but never leaves it on (QC80-2): a stale editor would
 * otherwise turn back on what another tab stopped, with its old models and questions.
 */
export function setMonitor(sq: Square, owner: Principal, raw: unknown): MonitorSettings {
  const r = MonitorSettings.safeParse(raw);
  if (!r.success) throw new SquareError('INVALID_REQUEST', r.error.issues[0]?.message ?? 'Check the settings.');
  const expected = (raw as { expected_rev?: unknown } | null)?.expected_rev;
  if (expected !== undefined && !Number.isSafeInteger(expected)) throw new SquareError('INVALID_REQUEST', 'expected_rev is the revision the settings were loaded at.');
  if (r.data.enabled && expected !== undefined && expected !== revision(sq)) throw new SquareError('CONFLICT', 'The answer-engine monitor changed since you opened it (in another tab or window). Look again, then save.');
  // A question with a credential in it saved before they were screened is dropped (so turning it off always works); a new
  // one is refused.
  const before = new Set(monitorSettings(sq).questions);
  if (r.data.questions.some((q) => findSecrets(q).length > 0 && !before.has(q))) throw new SquareError('INVALID_REQUEST', 'A question contains a password, key or token. Remove it first.');
  const s = { ...r.data, questions: r.data.questions.filter((q) => findSecrets(q).length === 0) };
  if (s.enabled && (!s.connection_id || s.models.length === 0 || s.questions.length === 0)) throw new SquareError('INVALID_REQUEST', 'Choose a model connection, at least one model and one question.');
  const event = { actor: owner.id, chain: [owner.id], subject: null, payload: { enabled: s.enabled, connection: s.connection_id, models: s.models, questions: s.questions.length, every: s.every } };
  if (s.enabled) {
    sq.assertMayExpand();
    sq.log({ type: 'presence.monitor_set', ...event });
    save(sq, s);
  } else {
    save(sq, s);
    sq.logAfterRestrictive({ type: 'presence.monitor_set', ...event });
  }
  return s;
}

export interface MonitorResult {
  id: string;
  question: string;
  model: string;
  answer: string;
  changed: boolean;
  asked_at: string;
}

export function monitorResults(sq: Square, limit = 50): MonitorResult[] {
  return (sq.db.prepare('SELECT id, question, model, answer, changed, asked_at FROM monitor_results ORDER BY asked_at DESC, id LIMIT ?').all(Math.min(limit, 200)) as (Omit<MonitorResult, 'changed'> & { changed: number })[]).map((r) => ({ ...r, changed: r.changed === 1 }));
}

/**
 * One round at a time (QC46-3), whoever starts it (the worker, or the owner's "Ask now" in the server): a lease in the
 * Square's database, longer than a round can take (15 calls, each at most two minutes), released when the round ends.
 */
const LEASE_MS = 40 * 60_000;

function takeLease(sq: Square): string | null {
  return sq.db
    .transaction((): string | null => {
      const raw = getSetting(sq.db, 'answer_monitor_lease');
      const held = raw ? (JSON.parse(raw) as { id: string; until: number }) : null;
      if (held && held.until > sq.now()) return null;
      const id = randomUUID();
      setSetting(sq.db, 'answer_monitor_lease', JSON.stringify({ id, until: sq.now() + LEASE_MS }));
      return id;
    })
    .immediate();
}

function dropLease(sq: Square, id: string): void {
  sq.db.transaction(() => {
    const raw = getSetting(sq.db, 'answer_monitor_lease');
    if (raw && (JSON.parse(raw) as { id: string }).id === id) setSetting(sq.db, 'answer_monitor_lease', '');
  })();
}

/** Worker (and the owner's "Ask now"): one round of every question to every model, if due (or forced). */
export async function runMonitor(sq: Square, owner: Principal | null, opts: { force?: boolean; live?: () => boolean } = {}): Promise<{ asked: number; changed: number } | null> {
  // A round is bound to the revision it started under (QC45-4, QC46-2): changed or turned off part way (even back to the
  // same settings), it asks nothing more.
  const rev = revision(sq);
  const s = monitorSettings(sq);
  // Asked for now from the owner's screen: and that session still signed in (QC75-3). The worker's rounds have none.
  const stillWanted = () => revision(sq) === rev && monitorSettings(sq).enabled && (!opts.live || opts.live());
  if (!s.enabled || !s.connection_id || !owner) return null;
  const last = Number(getSetting(sq.db, 'answer_monitor_last') ?? '0');
  if (!opts.force && sq.now() - last < EVERY_MS[s.every]) return null;
  const lease = takeLease(sq);
  if (!lease) {
    if (opts.force) throw new SquareError('CONFLICT', 'A round is already running.');
    return null;
  }
  try {
    // Marked before asking: a failing round waits for the next one rather than retrying (and spending) every pass.
    setSetting(sq.db, 'answer_monitor_last', String(sq.now()));
    let asked = 0;
    let changed = 0;
    round: for (const model of s.models) {
      // Questions saved before they were screened (QC46-1) are never sent.
      for (const question of s.questions.filter((q) => findSecrets(q).length === 0)) {
        if (!stillWanted()) break round;
        const out = await ownerModelCall(sq, owner, s.connection_id, { model, max_tokens: 400, messages: [{ role: 'user', content: `${question} Answer in a short paragraph, from what you know.` }] }, stillWanted);
        // An answer is kept as written, but never with something like a credential in it (QC46-1): redacted whole, then cut
        // (QC47-3: cut first, a credential across the cut would no longer be recognised).
        const answer = redactSecrets(String(out.text ?? '')).body.slice(0, ANSWER_CAP);
        const sha = createHash('sha256').update(answer.trim().toLowerCase()).digest('hex');
        const prev = sq.db.prepare('SELECT answer_sha FROM monitor_results WHERE question = ? AND model = ? ORDER BY asked_at DESC LIMIT 1').get(question, model) as { answer_sha: string } | undefined;
        const isChange = prev !== undefined && prev.answer_sha !== sha;
        sq.db.prepare('INSERT INTO monitor_results (id, question, model, answer, answer_sha, changed, asked_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(randomUUID(), question, model, answer, sha, isChange ? 1 : 0, new Date(sq.now()).toISOString());
        sq.db
          .prepare('DELETE FROM monitor_results WHERE question = ? AND model = ? AND id NOT IN (SELECT id FROM monitor_results WHERE question = ? AND model = ? ORDER BY asked_at DESC LIMIT ?)')
          .run(question, model, question, model, KEEP_PER_PAIR);
        asked++;
        if (isChange) changed++;
      }
    }
    sq.log({ type: 'presence.monitor_ran', actor: owner.id, chain: [owner.id], subject: null, payload: { asked, changed } });
    return { asked, changed };
  } finally {
    dropLease(sq, lease);
  }
}
