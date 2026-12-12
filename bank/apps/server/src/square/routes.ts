import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import { removeBot } from '../botindex.js';
import type { DB } from '../db/db.js';
import type { AppDeps } from '../deps.js';
import { getPrincipal, nameSlug, PRINCIPAL_LIMITS, removePrincipal, setPrincipalStatus, type PrincipalKind } from '../principals.js';
import { findSecrets } from '../secrets.js';
import { insertRecord, RECORD_LIMITS, refuseCredentials } from '../records.js';
import { nowIso } from '../util.js';
import { sealKey } from '../google/index.js';
import { GoogleLinkBody, GoogleUnlinkBody, squareGoogleHeld, squareGoogleLink, squareGoogleUnlink, StaleGoogleCommand } from './google.js';
import { squareModeOn } from './mode.js';
import { setSquarePaused, squarePauseState } from './pause.js';
import { setSquareTimeZone, squareTimeZoneState } from './timezone.js';
import { ScheduleError } from '../scheduler.js';
import { SquareHandoffError, squareCarried, squareHandoff } from './handoffs.js';

// The admin API's Square-only routes (mounted by admin/api.ts behind its session check; nothing in plain TensorBank).

/** Saves filed by an agent the Square projects here are filed under this source until it has a name of its own. */
export const SQUARE_SOURCE = 'tensorsquare';

const HandoffBody = z.object({
  ref: z.string().min(1).max(100),
  from: z.string().min(1).max(60),
  to: z.string().min(1).max(60),
  goal: z.string().max(5000),
  questions: z.array(z.string().max(2000)).max(20),
  record_ids: z.array(z.string().max(40)).max(60),
  exclude: z.array(z.string().max(40)).max(60).default([]),
  project: z.string().max(80).nullable(),
});

const PausedBody = z.object({ paused: z.boolean(), rev: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER) });

const PrincipalsBody = z.object({
  /** The Square's roster revision (a counter it bumps with every roster change): an older one than the last applied is refused. */
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  principals: z
    .array(
      z.object({
        id: z.string().regex(/^prn_[A-Za-z0-9]{6,40}$/),
        // Any name the Square allows (QC63-5: 48 characters, which in UTF-16 can be more than the Bank's limit), fitted to
        // the Bank's when stored; never a reason to refuse the whole roster.
        name: z.string().trim().min(1).max(400),
        status: z.enum(['active', 'disabled', 'removed']),
        // Assistants and bots (B2): an assistant is one of the owner's apps here (kind assistant, or chatgpt when adopted
        // as one), a bot an agent. A Square from before roles sends none: every agent then is a bot.
        role: z.enum(['assistant', 'bot']).default('bot'),
      }),
    )
    .max(5000),
});

/** The kinds a role may be here (B2): a principal whose kind doesn't fit its role is skipped, never changed. */
const ROLE_KINDS: Record<'assistant' | 'bot', readonly PrincipalKind[]> = { bot: ['agent'], assistant: ['assistant', 'chatgpt'] };
const SQUARE_KINDS: readonly PrincipalKind[] = ['agent', 'assistant', 'chatgpt'];

export interface ReconcileOutcome {
  created: number;
  updated: number;
  removed: number;
  skipped: string[];
  /** A snapshot older than one already applied: nothing was changed. */
  stale?: boolean;
}

/**
 * Makes the Bank's agents match the Square's (the Square is where agents are added, renamed, disabled and removed): each
 * one listed exists here with that id, name and status, and one listed as removed is removed (its saves stay). Only an
 * explicit removal removes: an agent missing from the list is left as it is, so a snapshot sent before an agent was
 * added can't remove it. Snapshots older than the last one applied are refused, so a delayed one can't undo a newer
 * change. Agents the Square didn't project (sub-bots, the owner's own apps it hasn't adopted) are left alone, and a
 * removed one is never revived. A bot is an agent here, an assistant one of the owner's apps; a kind is never changed.
 */
export function reconcileSquarePrincipals(db: DB, body: z.infer<typeof PrincipalsBody>): ReconcileOutcome {
  return db
    .transaction(() => {
      const out: ReconcileOutcome = { created: 0, updated: 0, removed: 0, skipped: [] };
      const last = (db.prepare("SELECT v FROM square_state WHERE k = 'roster_revision'").get() as { v: string } | undefined)?.v;
      // (A value that isn't a number, from before revisions were counters, is replaced.)
      if (last !== undefined && Number.isFinite(Number(last)) && body.revision < Number(last)) return { ...out, stale: true };
      db.prepare("INSERT INTO square_state (k, v) VALUES ('roster_revision', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(String(body.revision));
      // Removals first, so a name freed by a removed agent can be taken by another in the same call.
      for (const want of body.principals) {
        if (want.status !== 'removed') continue;
        const projected = db.prepare('SELECT 1 FROM square_principals WHERE id = ?').get(want.id) !== undefined;
        // An adopted historical agent removed before its first projection (QC1-4): an agent or app connection here that
        // the Square lists is the Square's (only adoption gives one of its agents such an id), so its removal applies too.
        const have = getPrincipal(db, want.id);
        const adopted = !!have && SQUARE_KINDS.includes(have.kind) && !have.removed_at && !have.parent_id;
        if (!have || !(projected || adopted)) continue;
        if (!ROLE_KINDS[want.role].includes(have.kind)) {
          out.skipped.push(want.id);
          continue;
        }
        // A bot goes with its profile and indexes; an app connection as the Bank's own Access removes one (admin/api.ts).
        if (have.kind === 'agent' ? removeBot(db, want.id).removed : removePrincipal(db, want.id)) out.removed++;
      }
      for (const want of body.principals) {
        if (want.status === 'removed') continue;
        if (findSecrets(want.name).length) {
          out.skipped.push(want.id);
          continue;
        }
        const have = getPrincipal(db, want.id);
        // Never a kind changed here (R2): one whose kind doesn't fit its role is skipped (and reported), as is a removed
        // principal or a sub-bot.
        if (have && (!ROLE_KINDS[want.role].includes(have.kind) || have.removed_at || have.parent_id)) {
          out.skipped.push(want.id);
          continue;
        }
        const name = freeName(db, want.id, fitName(want.name));
        const now = nowIso();
        if (!have) {
          db.prepare(
            'INSERT INTO principals (id, kind, name, team, status, created_at, updated_at, source_label) VALUES (?, ?, ?, NULL, ?, ?, ?, ?)',
          ).run(want.id, want.role === 'assistant' ? 'assistant' : 'agent', name, want.status, now, now, agentLabel(want.id, want.name));
          db.prepare('INSERT OR IGNORE INTO square_principals (id, projected_at) VALUES (?, ?)').run(want.id, now);
          out.created++;
          continue;
        }
        let changed = false;
        // An existing agent the Square now lists is the Square's: a historical agent the owner adopted (the Square gave
        // one of its agents that id after checking it here, /square/principals/:id). Registered as projected, so the
        // Square's later disable or removal reaches it and its tokens pass (mode.ts squareAgentAuth).
        if (db.prepare('INSERT OR IGNORE INTO square_principals (id, projected_at) VALUES (?, ?)').run(want.id, now).changes > 0) changed = true;
        // A label from before QC59-5 that is the summaries' own: the agent's id-based one instead.
        if (have.source_label === SQUARE_SOURCE) {
          db.prepare('UPDATE principals SET source_label = ? WHERE id = ?').run(agentLabel(want.id, ''), want.id);
          changed = true;
        }
        if (have.name !== name) {
          db.prepare('UPDATE principals SET source_label = COALESCE(source_label, ?), name = ?, updated_at = ? WHERE id = ?').run(agentLabel(want.id, have.name), name, now, want.id);
          changed = true;
        }
        if (have.status !== want.status) changed = setPrincipalStatus(db, want.id, want.status) || changed;
        if (changed) out.updated++;
      }
      return out;
    })
    .immediate();
}

/**
 * A projected agent's source label (QC59-5): its name's slug, never the history summaries' own ('tensorsquare'); a name
 * that gives none (or that one) takes one from the agent's id.
 */
function agentLabel(id: string, name: string): string {
  const slug = nameSlug(name);
  return slug && slug !== SQUARE_SOURCE ? slug : `agent-${id.slice(-8).toLowerCase()}`;
}

/** A name cut to the Bank's limit in UTF-16 units, whole characters only (QC63-5). */
function fitName(name: string, max: number = PRINCIPAL_LIMITS.nameMax): string {
  let out = '';
  for (const ch of name) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
}

/** The name, or (when another connection has it) the name with the agent's id ending, as Bank names are unique. */
function freeName(db: DB, id: string, name: string): string {
  const taken = (n: string) => (db.prepare('SELECT 1 FROM principals WHERE id <> ? AND lower(name) = lower(?)').get(id, n) as unknown) !== undefined;
  if (!taken(name)) return name;
  return `${fitName(name, PRINCIPAL_LIMITS.nameMax - 9)} (${id.slice(-6)})`;
}

/** What the Square files, each with its own revision note (a4-rc-16: a Hall report is not a history summary). */
const SUMMARY_NOTES = {
  history_summary: 'From TensorSquare: a condensed summary of history older than its retention.',
  hall_report: 'From TensorSquare: TensorHall’s weekly health check, numbers only.',
  hall_lesson: 'From TensorSquare: a TensorHall lesson, what a suggestion it made came to.',
} as const;

const SummaryBody = z.object({
  id: z.string().regex(/^[a-z]{3,10}_[0-9a-z]{10,40}$/),
  // An older Square sends no kind: its summaries are all history summaries.
  kind: z.enum(['history_summary', 'hall_report', 'hall_lesson']).default('history_summary'),
  title: z.string().trim().min(1).max(RECORD_LIMITS.titleMax),
  body_md: z.string().min(1).max(200_000),
});

/** Where the Square's condensed history lands (30 days in the Square, then a summary here). */
export const SQUARE_ACTIVITY_PROJECT = 'TensorSquare';

/**
 * Files one of the Square's history summaries as a record, once: the same summary sent again (a retry after a lost
 * answer) returns the record it made the first time.
 */
export function fileHistorySummary(db: DB, b: z.infer<typeof SummaryBody>): { record_id: string; created: boolean } {
  // Acknowledged only once it is on disk: the Square marks it delivered on this answer and never sends it again.
  db.pragma('synchronous = FULL');
  try {
    return fileOnce(db, b);
  } finally {
    db.pragma('synchronous = NORMAL');
  }
}

function fileOnce(db: DB, b: z.infer<typeof SummaryBody>): { record_id: string; created: boolean } {
  return db
    .transaction(() => {
      // Filed before, even if the owner has deleted it since (its tombstone keeps the source reference): not again.
      const have = db.prepare('SELECT id FROM records WHERE source = ? AND source_ref = ?').get(SQUARE_SOURCE, b.id) as { id: string } | undefined;
      if (have) return { record_id: have.id, created: false };
      const id = insertRecord(db, {
        kind: 'source',
        type: 'activity',
        title: b.title,
        project: SQUARE_ACTIVITY_PROJECT,
        source: SQUARE_SOURCE,
        sourceRef: b.id,
        bodyMd: b.body_md,
        originKind: 'system',
        actor: 'system',
        reviewState: 'confirmed',
        tags: ['tensorsquare'],
        tagOrigin: 'source',
        note: SUMMARY_NOTES[b.kind],
      });
      return { record_id: id, created: true };
    })
    .immediate();
}

/**
 * The fork's own tables: which agents the Square projected (only those does a reconcile remove), and the last roster
 * revision applied (bots and assistants alike). Created here, not by a
 * numbered migration, so upstream's migration numbers stay upstream's.
 */
export function ensureSquareTables(db: DB): void {
  db.exec('CREATE TABLE IF NOT EXISTS square_principals (id TEXT PRIMARY KEY, projected_at TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS square_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
}

export function squareRoutes(r: Router, deps: AppDeps): void {
  if (!squareModeOn()) return;
  const { db } = deps;
  ensureSquareTables(db);

  r.put('/square/principals', (req, res) => {
    const b = PrincipalsBody.parse(req.body);
    const out = reconcileSquarePrincipals(db, b);
    // With the revision held (QC40-4): a Square restored behind it moves its own past it and sends again.
    if (out.stale) return void res.status(409).json({ error: 'stale', message: 'A newer roster was already applied.', revision: Number((db.prepare("SELECT v FROM square_state WHERE k = 'roster_revision'").get() as { v: string } | undefined)?.v ?? 0) });
    if (out.created + out.updated + out.removed + out.skipped.length > 0) {
      audit(db, { actor: 'owner', action: 'square.principals', outcome: 'ok', detail: { created: out.created, updated: out.updated, removed: out.removed, skipped: out.skipped.length }, ip: req.ip ?? null });
    }
    // roles: this Bank knows assistants (B3): a Square holding one counts an answer without it as no sync.
    res.json({ ...out, roles: true });
  });

  // A historical principal the owner may adopt (the Square's adopt action asks before it gives one of its agents this id):
  // a bot or one of the owner's app connections (B4), not removed, not a sub-bot, and not already the Square's. Names and
  // counts only, no content.
  r.get('/square/principals/:id', (req, res) => {
    const id = String(req.params.id);
    const p = /^prn_[0-9a-z]{26}$/.test(id) ? getPrincipal(db, id) : undefined;
    if (!p) return void res.status(404).json({ error: 'not_found', message: 'No such principal in this Bank.' });
    const projected = db.prepare('SELECT 1 FROM square_principals WHERE id = ?').get(id) !== undefined;
    // Everything it saved and still has (an app connection's AI work and memories as well as a bot's saves).
    const saves = (db.prepare("SELECT count(*) AS n FROM records WHERE origin_principal_id = ? AND lifecycle_state <> 'deleted'").get(id) as { n: number }).n;
    const adoptable = SQUARE_KINDS.includes(p.kind) && !p.removed_at && !p.parent_id && !projected;
    res.json({ id, kind: p.kind, name: p.name, status: p.status, removed: !!p.removed_at, sub_bot: !!p.parent_id, projected, saves, adoptable });
  });

  r.post('/square/history-summaries', (req, res) => {
    const b = SummaryBody.parse(req.body);
    refuseCredentials([b.title, b.body_md]);
    const out = fileHistorySummary(db, b);
    if (out.created) {
      audit(db, { actor: 'system', action: b.kind === 'history_summary' ? 'square.history_summary' : `square.${b.kind}`, target: out.record_id, outcome: 'ok', ip: req.ip ?? null });
      deps.vectors?.nudge();
    }
    res.status(out.created ? 201 : 200).json(out);
  });

  // The vault token source (B16, square/google.ts): the Square links this Bank's Google collectors to its owner's Google
  // connection, or unlinks them.
  r.get('/square/google', (_req, res) => {
    res.json(squareGoogleHeld(db, () => sealKey(deps.config)));
  });

  r.post('/square/google/link', (req, res) => {
    const b = GoogleLinkBody.parse(req.body);
    try {
      const out = squareGoogleLink(db, sealKey(deps.config), b);
      if (out.changed) audit(db, { actor: 'system', action: 'square.google_linked', outcome: 'ok', detail: { email: b.email, scopes: b.scopes.length }, ip: req.ip ?? null });
      res.json(out);
    } catch (e) {
      if (e instanceof StaleGoogleCommand) return void res.status(409).json({ error: 'stale', message: e.message, rev: e.rev });
      throw e;
    }
  });

  // Which handoffs the Square carried (QC69-1): their refs, by id.
  r.post('/square/handoffs/carried', (req, res) => {
    const b = z.object({ ids: z.array(z.string().max(40)).max(200) }).parse(req.body);
    res.json({ carried: squareCarried(db, b.ids) });
  });

  // A handoff the Square carried between two of its agents (B19, square/handoffs.ts): made once per message and receiver.
  r.post('/square/handoffs', (req, res) => {
    const b = HandoffBody.parse(req.body);
    refuseCredentials([b.goal, ...b.questions, b.project ?? '']);
    try {
      res.json(squareHandoff(db, b));
    } catch (e) {
      if (e instanceof SquareHandoffError) return void res.status(409).json({ error: 'refused', message: e.message });
      throw e;
    }
  });

  // The owner's time zone, chosen in the Square (QC70-12, square/timezone.ts): numbered commands.
  r.get('/square/time-zone', (_req, res) => {
    res.json(squareTimeZoneState(db));
  });

  r.put('/square/time-zone', (req, res) => {
    const b = z.object({ time_zone: z.string().min(1).max(64), rev: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER) }).parse(req.body);
    try {
      const out = setSquareTimeZone(db, b.time_zone, b.rev);
      if (out.applied) audit(db, { actor: 'system', action: 'square.time_zone', outcome: 'ok', detail: { time_zone: out.time_zone }, ip: req.ip ?? null });
      res.json(out);
    } catch (e) {
      if (e instanceof ScheduleError) return void res.status(400).json({ error: 'invalid', message: e.message });
      throw e;
    }
  });

  // The Square's pause (B18, square/pause.ts): while it is paused, so is the Bank's AI work. Numbered commands.
  r.get('/square/paused', (_req, res) => {
    res.json(squarePauseState(db));
  });

  r.put('/square/paused', (req, res) => {
    const b = PausedBody.parse(req.body);
    const out = setSquarePaused(db, b.paused, b.rev);
    if (out.applied) audit(db, { actor: 'system', action: b.paused ? 'square.paused' : 'square.resumed', outcome: 'ok', ip: req.ip ?? null });
    res.json(out);
  });

  r.post('/square/google/unlink', (req, res) => {
    const b = GoogleUnlinkBody.parse(req.body);
    try {
      const out = squareGoogleUnlink(db, b);
      audit(db, { actor: 'system', action: 'square.google_unlinked', outcome: 'ok', ip: req.ip ?? null });
      res.json(out);
    } catch (e) {
      if (e instanceof StaleGoogleCommand) return void res.status(409).json({ error: 'stale', message: e.message, rev: e.rev });
      throw e;
    }
  });
}
