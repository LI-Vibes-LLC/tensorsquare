import * as z from 'zod';
import { isSquareError, newId, SquareError } from '@tensorsquare/contracts';
import { allowedActions, deniedOutright, findSecrets, redactSecrets } from '@tensorsquare/policy';
import { listConnections } from '../connections/connections.js';
import { getPrincipal, isAssistant, listPrincipals, type Principal } from '../principals.js';
import { listSchedules } from '../schedule/schedules.js';
import { gettingStarted } from '../ops/setup.js';
import type { Square } from '../square.js';
import { applied, applyAsOwner, applyDirect, basis, CHANGE, check, DIRECT_KINDS, describe, sealUndo, undo, type Change, type Undo } from './catalogue.js';
import { benchWriteGuard } from '../hall/bench/sendcheck.js';

// "Help with settings" (S4; D20): one level per assistant, set only by the owner in the Square. Off (the
// default): today's behaviour. Guide: it reads the settings (never a secret) and links the owner to the right screen.
// Manage: Guide, plus switching things off directly (announced at once, undone by the owner in one tap) and drafting
// any other change in the catalogue (catalogue.ts) as a card the owner confirms in the Square. Nothing here grants
// roster.manage or policy.manage, and the five owner-only actions stay the owner's. The level is read at every call, so
// lowering it takes effect at once, mid-session.

export type HelpLevel = 'off' | 'guide' | 'manage';
const ORDER: Record<HelpLevel, number> = { off: 0, guide: 1, manage: 2 };

export const HELP_LIMITS = { openCards: 5, draftsPerHour: 20, switchOffsPerHour: 10, cardTtlMs: 24 * 3_600_000, explanationMax: 1000, changesPerCard: 10 } as const;

const iso = (sq: Square, plusMs = 0) => new Date(sq.now() + plusMs).toISOString();

export function helpLevel(sq: Square, id: string): HelpLevel {
  const r = sq.db.prepare("SELECT help_level FROM principals WHERE id = ? AND kind = 'agent' AND role = 'assistant' AND status = 'active'").get(id) as { help_level: HelpLevel } | undefined;
  return r?.help_level ?? 'off';
}

/**
 * Refuses a call below the level it needs (read live: a level lowered mid-session counts at once), or one the
 * assistant's rules deny (final QC1-2): the level allows settings.read (Guide) and settings.change (Manage), and an
 * explicit deny of that action, its tag or everything wins over it, as everywhere else.
 */
export function requireLevel(sq: Square, id: string, min: Exclude<HelpLevel, 'off'>): Principal {
  const p = getPrincipal(sq.db, id);
  if (!p || !isAssistant(p) || ORDER[helpLevel(sq, id)] < ORDER[min]) throw new SquareError('FORBIDDEN', `Help with settings is ${min === 'manage' ? 'not at Manage' : 'off'} for you. The owner sets it on your page in the Square.`);
  if (deniedOutright(p.rules, min === 'manage' ? 'settings.change' : 'settings.read')) throw new SquareError('FORBIDDEN', 'Your rules in this Square don’t let you do that. The owner sets them on your page.');
  // TensorHall (QC-b1-2): an assistant in a test run (or still contained after one) changes no setting outside it, as it
  // writes no work item and saves nothing to TensorBank there (H-7): every switch-off and card goes through here.
  if (min === 'manage') benchWriteGuard(sq.db, p.id, sq.now(), 'settings');
  return p;
}

const LevelBody = z.object({ level: z.enum(['off', 'guide', 'manage']) }).strict();

/** The owner sets an assistant's level. Raising it lets the assistant do more: a fresh proof, and history first. */
export function setHelpLevel(sq: Square, owner: Principal, id: string, raw: unknown, opts: { confirm: () => void }): { level: HelpLevel } {
  const b = LevelBody.safeParse(raw);
  if (!b.success) throw new SquareError('INVALID_REQUEST', 'The level is off, guide or manage.');
  const p = getPrincipal(sq.db, id);
  if (!p || p.kind !== 'agent' || p.status === 'removed') throw new SquareError('NOT_FOUND', 'No such agent.');
  if (!isAssistant(p) && b.data.level !== 'off') throw new SquareError('INVALID_REQUEST', 'Only an assistant can help with settings.');
  const before = (sq.db.prepare('SELECT help_level FROM principals WHERE id = ?').get(id) as { help_level: HelpLevel }).help_level;
  const level = b.data.level;
  if (before === level) return { level };
  const payload = { from: before, to: level };
  if (ORDER[level] > ORDER[before]) {
    opts.confirm();
    sq.assertMayExpand();
    sq.log({ type: 'principal.help_level', actor: owner.id, chain: [owner.id], subject: id, payload });
    sq.db.prepare('UPDATE principals SET help_level = ? WHERE id = ?').run(level, id);
  } else {
    sq.db.prepare('UPDATE principals SET help_level = ? WHERE id = ?').run(level, id);
    // Below Manage, its open cards go too (QC1-3 of S4): none can be confirmed later.
    if (level !== 'manage') sq.db.prepare("UPDATE change_cards SET status = 'expired', decided_at = ? WHERE principal_id = ? AND status = 'open'").run(iso(sq), id);
    sq.logAfterRestrictive({ type: 'principal.help_level', actor: owner.id, chain: [owner.id], subject: id, payload });
  }
  return { level };
}

/** Guide's read: the settings, with each section's screen, never a secret, a key or message content. */
export function settingsOverview(sq: Square, me: Principal): Record<string, unknown> {
  const base = sq.config.publicUrl;
  const agents = listPrincipals(sq.db).filter((p) => p.kind === 'agent');
  const roster = listPrincipals(sq.db).filter((p) => p.status === 'active');
  const names = new Map(listPrincipals(sq.db).map((p) => [p.id, p.name]));
  const wakes = sq.db.prepare("SELECT principal_id, format, COUNT(*) AS n FROM wake_subscriptions WHERE ended_at IS NULL GROUP BY principal_id, format").all() as { principal_id: string; format: string; n: number }[];
  const sched = listSchedules(sq);
  const counts = sq.ownerCounts();
  return {
    you: { id: me.id, name: me.name, help: helpLevel(sq, me.id) },
    paused: sq.paused(),
    agents: {
      link: `${base}/agents`,
      list: agents.map((p) => ({
        id: p.id,
        name: p.name,
        role: p.role,
        vendor: p.vendor,
        status: p.status,
        may_do: allowedActions(p, p.rules, roster).length,
        woken_by: wakes.filter((w) => w.principal_id === p.id).map((w) => ({ kind: w.format === 'mcp' ? 'MCP Events' : 'its own wake address', count: w.n })),
      })),
    },
    approvals: { link: `${base}/agents?show=approvals`, rules: sq.listRelationships().map((r) => ({ from: names.get(r.from_id) ?? r.from_id, to: names.get(r.to_id) ?? r.to_id, mode: r.mode })) },
    schedules: {
      link: `${base}/schedules`,
      time_zone: sched.time_zone,
      quiet: sched.quiet,
      list: sched.schedules.map((s) => ({ id: s.id, name: s.name, agent: s.agent, says: s.says, enabled: s.enabled, rev: s.rev })),
    },
    connections: { link: `${base}/connections`, list: listConnections(sq).map((c) => ({ id: c.id, name: c.name, kind: c.class, status: c.status, agents: c.agents.map((a) => names.get(a) ?? a) })) },
    waiting_for_owner: { link: `${base}/`, held: counts.held, questions: counts.owner_requests },
    setup: { link: `${base}/setup`, ...gettingStarted(sq) },
  };
}

// ---- Changes made with an assistant

interface ChangeRow {
  id: string;
  principal_id: string;
  kind: string;
  summary: string;
  mode: 'direct' | 'card';
  card_id: string | null;
  undo: string | null;
  status: 'applied' | 'undone';
  acknowledged: number;
  created_at: string;
  undone_at: string | null;
}

/** A change made with an assistant. Its summary is written before it is applied (QC1-4 of S4: after, its target may be gone). */
function record(sq: Square, assistant: string, c: Change, summary: string, mode: 'direct' | 'card', cardId: string | null, u: Undo): string {
  const id = newId('assistantChange');
  // With what the change left in place, read now, right after it was applied (final QC5-2).
  const sealed = sealUndo(sq, u);
  sq.db
    .prepare('INSERT INTO assistant_changes (id, principal_id, kind, summary, mode, card_id, undo, status, acknowledged, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, assistant, c.kind, summary, mode, cardId, sealed ? JSON.stringify(sealed) : null, 'applied', mode === 'card' ? 1 : 0, iso(sq));
  return id;
}

function perHour(sq: Square, sql: string, id: string, max: number, what: string): void {
  const n = (sq.db.prepare(sql).get(id, iso(sq, -3_600_000)) as { n: number }).n;
  if (n >= max) throw new SquareError('RATE_LIMITED', `At most ${max} ${what} an hour.`);
}

function parseChange(raw: unknown): Change {
  const r = CHANGE.safeParse(raw);
  if (!r.success) throw new SquareError('INVALID_REQUEST', `That change isn’t one the Square knows (${r.error.issues[0]?.message ?? 'its shape'}). Link the owner to the screen instead.`);
  return r.data;
}

/** Manage: one direct switch-off, applied at once and shown to the owner at once (Today), with its Undo. */
export function switchOff(sq: Square, assistantId: string, raw: unknown): { applied: true; summary: string; undoable: boolean } {
  const me = requireLevel(sq, assistantId, 'manage');
  const c = parseChange(raw);
  if (!DIRECT_KINDS.has(c.kind)) throw new SquareError('FORBIDDEN', 'That isn’t a switch-off: draft it with square_draft_change for the owner to confirm.');
  perHour(sq, "SELECT COUNT(*) AS n FROM assistant_changes WHERE principal_id = ? AND mode = 'direct' AND created_at > ?", me.id, HELP_LIMITS.switchOffsPerHour, 'switch-offs');
  check(sq, me, c);
  const summary = describe(sq, c).summary;
  const u = applyDirect(sq, me, c);
  const change = record(sq, me.id, c, summary, 'direct', null, u);
  // The change it was recorded as, by its id (round-1 QC1-4 of hill climb 2): Changes by agents names exactly this one.
  sq.logAfterRestrictive({ type: 'assistant.switched_off', actor: me.id, chain: [me.id], subject: null, payload: { kind: c.kind, summary, change } });
  return { applied: true, summary, undoable: u !== null };
}

// ---- Cards

interface CardRow {
  id: string;
  principal_id: string;
  explanation: string;
  changes: string;
  basis: string;
  status: 'open' | 'applied' | 'declined' | 'expired';
  created_at: string;
  expires_at: string;
  decided_at: string | null;
  result: string | null;
}

const DraftBody = z.object({ changes: z.array(z.unknown()).min(1).max(HELP_LIMITS.changesPerCard), explanation: z.string().max(HELP_LIMITS.explanationMax).default('') }).strict();

/** Manage: changes for the owner to confirm in the Square. Returns only the card's link and id. */
export function draftCard(sq: Square, assistantId: string, raw: unknown): { card_id: string; link: string; status: 'open' } {
  const me = requireLevel(sq, assistantId, 'manage');
  const b = DraftBody.safeParse(raw);
  if (!b.success) throw new SquareError('INVALID_REQUEST', 'A card is one to ten changes and an explanation.');
  const changes = b.data.changes.map(parseChange);
  for (const c of changes) check(sq, me, c);
  expireCards(sq);
  if ((sq.db.prepare("SELECT COUNT(*) AS n FROM change_cards WHERE principal_id = ? AND status = 'open'").get(me.id) as { n: number }).n >= HELP_LIMITS.openCards) throw new SquareError('RATE_LIMITED', `At most ${HELP_LIMITS.openCards} cards open at once: wait for the owner.`);
  perHour(sq, 'SELECT COUNT(*) AS n FROM change_cards WHERE principal_id = ? AND created_at > ?', me.id, HELP_LIMITS.draftsPerHour, 'cards');
  // The assistant's words, shown apart and marked as its own: never a credential.
  const explanation = findSecrets(b.data.explanation).length ? redactSecrets(b.data.explanation).body : b.data.explanation;
  const id = newId('card');
  sq.db
    .prepare("INSERT INTO change_cards (id, principal_id, explanation, changes, basis, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, 'open', ?, ?)")
    .run(id, me.id, explanation, JSON.stringify(changes), JSON.stringify(changes.map((c) => basis(sq, c))), iso(sq), iso(sq, HELP_LIMITS.cardTtlMs));
  sq.logAfterRestrictive({ type: 'card.drafted', actor: me.id, chain: [me.id], subject: id, payload: { kinds: changes.map((c) => c.kind) } });
  return { card_id: id, link: `${sq.config.publicUrl}/cards/${id}`, status: 'open' };
}

function expireCards(sq: Square): void {
  sq.db.prepare("UPDATE change_cards SET status = 'expired', decided_at = ? WHERE status = 'open' AND expires_at <= ?").run(iso(sq), iso(sq));
}

/** What the assistant learns of its card: its state, nothing more. */
export function cardStatus(sq: Square, assistantId: string, id: string): { card_id: string; status: CardRow['status'] } {
  const me = requireLevel(sq, assistantId, 'manage');
  expireCards(sq);
  const c = sq.db.prepare('SELECT id, status FROM change_cards WHERE id = ? AND principal_id = ?').get(id, me.id) as { id: string; status: CardRow['status'] } | undefined;
  if (!c) throw new SquareError('NOT_FOUND', 'No such card of yours.');
  return { card_id: c.id, status: c.status };
}

function cardRow(sq: Square, id: string): CardRow {
  expireCards(sq);
  const c = sq.db.prepare('SELECT * FROM change_cards WHERE id = ?').get(id) as CardRow | undefined;
  if (!c) throw new SquareError('NOT_FOUND', 'No such card.');
  return c;
}

/** A change on a card as it was made: its index, the change it was recorded as, and its words then. */
interface CardMade {
  index: number;
  change: string;
  summary: string;
  before: string | null;
  after: string | null;
}

/** The change made from a card's change, as the owner's list holds it now (its state and whether Undo is offered). */
function madeView(sq: Square, changeId: string): Record<string, unknown> | null {
  const r = sq.db.prepare('SELECT * FROM assistant_changes WHERE id = ?').get(changeId) as ChangeRow | undefined;
  return r ? rowsView(sq, [r])[0]! : null;
}

/** The open cards, every one, oldest first (Today, the palette and each assistant's Drafted changes list them), each with
 * the lines it would change. At most five an assistant, so never long. */
export function openCards(sq: Square): Record<string, unknown>[] {
  expireCards(sq);
  const rows = sq.db.prepare("SELECT * FROM change_cards WHERE status = 'open' ORDER BY created_at, id").all() as CardRow[];
  return rows.map((c) => ({
    id: c.id,
    assistant: { id: c.principal_id, name: getPrincipal(sq.db, c.principal_id)?.name ?? 'An assistant' },
    created_at: c.created_at,
    changes: (JSON.parse(c.changes) as Change[]).map((ch) => {
      try {
        return describe(sq, ch).summary;
      } catch {
        return 'A change whose target is gone';
      }
    }),
  }));
}

/** The owner's card page: each change as the Square writes it, before and after, and the assistant's words apart. */
export function cardView(sq: Square, id: string): Record<string, unknown> {
  const c = cardRow(sq, id);
  const changes = JSON.parse(c.changes) as Change[];
  const bases = JSON.parse(c.basis) as string[];
  // What became of each change once confirmed (final QC4-2): made, left unticked, or failed with why.
  const result = c.result ? (JSON.parse(c.result) as { applied: number[]; failed: { index: number; error: string }[]; made?: CardMade[] }) : null;
  // A card confirmed before its changes were kept by index: its own recorded changes, each named only where exactly one
  // of them is of that kind and says that (never one of another card, never a guess between two).
  const legacy = result && !result.made ? (sq.db.prepare("SELECT id, kind, summary FROM assistant_changes WHERE card_id = ? AND mode = 'card'").all(c.id) as { id: string; kind: string; summary: string }[]) : [];
  const madeOf = (i: number, ch: Change, summary: string): { change: string; then: CardMade | null } | null => {
    if (!result?.applied.includes(i)) return null;
    const m = result.made?.find((x) => x.index === i);
    if (m) return { change: m.change, then: m };
    const hits = legacy.filter((r) => r.kind === ch.kind && r.summary === summary);
    return hits.length === 1 ? { change: hits[0]!.id, then: null } : null;
  };
  const outcome = (i: number): { outcome: 'applied' | 'skipped' | 'failed' | null; error: string | null } => {
    if (!result) return { outcome: null, error: null };
    const f = result.failed.find((x) => x.index === i);
    if (f) return { outcome: 'failed', error: f.error };
    return { outcome: result.applied.includes(i) ? 'applied' : 'skipped', error: null };
  };
  return {
    id: c.id,
    assistant: { id: c.principal_id, name: getPrincipal(sq.db, c.principal_id)?.name ?? 'An assistant' },
    explanation: c.explanation,
    status: c.status,
    created_at: c.created_at,
    expires_at: c.expires_at,
    changes: changes.map((ch, i) => {
      let shown: ReturnType<typeof describe>;
      try {
        shown = describe(sq, ch);
      } catch {
        shown = { summary: 'A change whose target is gone', before: null, after: null };
      }
      const o = outcome(i);
      // Made: how it was and what it became are as they were when it was made, never as things are now; a card made
      // before those were kept has no Before (what is there now isn't it).
      const m = o.outcome === 'applied' ? madeOf(i, ch, shown.summary) : null;
      if (o.outcome === 'applied') shown = m?.then ? { summary: m.then.summary, before: m.then.before, after: m.then.after } : { ...shown, before: null };
      return { index: i, kind: ch.kind, ...shown, needs_passkey: applied(sq, ch) === 'card_fresh', changed_since: basis(sq, ch) !== bases[i], ...o, made: m ? madeView(sq, m.change) : null };
    }),
  };
}

const ConfirmBody = z.object({ ticked: z.array(z.number().int().min(0).max(HELP_LIMITS.changesPerCard - 1)).max(HELP_LIMITS.changesPerCard) }).strict();

/**
 * The owner confirms a card in the Square: once, before it expires, only if nothing it was drafted against changed, and
 * with a fresh proof if a ticked change needs one. Each ticked change is applied by the owner's own functions.
 */
export function confirmCard(sq: Square, owner: Principal, id: string, raw: unknown, opts: { confirm: () => void }): { status: 'applied'; applied: number; failed: { index: number; error: string }[]; shown: Record<string, unknown>[] } {
  const b = ConfirmBody.safeParse(raw);
  if (!b.success) throw new SquareError('INVALID_REQUEST', 'Tick the changes to make.');
  const c = cardRow(sq, id);
  if (c.status !== 'open') throw new SquareError('CONFLICT', c.status === 'expired' ? 'This card has expired: ask the assistant again.' : 'This card was already answered.');
  const changes = JSON.parse(c.changes) as Change[];
  const bases = JSON.parse(c.basis) as string[];
  const ticked = [...new Set(b.data.ticked)].filter((i) => i < changes.length).sort((x, y) => x - y);
  for (const i of ticked) if (basis(sq, changes[i]!) !== bases[i]) throw new SquareError('CONFLICT', 'Settings changed since this was drafted: ask the assistant again.');
  // An assistant disabled or removed since it drafted this: its card goes with it (QC1-3 of S4, AC-04).
  const assistant = getPrincipal(sq.db, c.principal_id);
  if (!assistant || assistant.status !== 'active') {
    sq.db.prepare("UPDATE change_cards SET status = 'expired', decided_at = ? WHERE id = ? AND status = 'open'").run(iso(sq), id);
    throw new SquareError('CONFLICT', 'The assistant that drafted this is no longer active: nothing was changed.');
  }
  // Everything checked in full before anything is applied or the card used up (QC1-2 of S4).
  for (const i of ticked) check(sq, assistant, changes[i]!);
  if (ticked.some((i) => applied(sq, changes[i]!) === 'card_fresh')) opts.confirm();
  // Anything that isn't a switch-off widens: history must be able to take it before the card is used up.
  if (ticked.some((i) => !DIRECT_KINDS.has(changes[i]!.kind))) sq.assertMayExpand();
  // Used once: open → applied before anything is applied.
  if (sq.db.prepare("UPDATE change_cards SET status = 'applied', decided_at = ? WHERE id = ? AND status = 'open'").run(iso(sq), id).changes !== 1) throw new SquareError('CONFLICT', 'This card was already answered.');
  sq.logAfterRestrictive({ type: 'card.confirmed', actor: owner.id, chain: [owner.id], subject: id, payload: { drafted_by: c.principal_id, ticked } });
  const shown: Record<string, unknown>[] = [];
  const failed: { index: number; error: string }[] = [];
  let done = 0;
  // Every summary written before anything is applied (final QC2-4): one change can take away what a later one names (a
  // disabled agent's wake routes end), and describing it then must not abort the card halfway.
  const summaries = new Map(
    ticked.map((i) => {
      try {
        return [i, describe(sq, changes[i]!).summary] as const;
      } catch {
        return [i, 'A change whose target is gone'] as const;
      }
    }),
  );
  // Each change made, by its index (round-1 QC1-1, QC1-3 of hill climb 2): the exact change it was recorded as (its Undo,
  // never one matched by its words), and how it was and became as it was made, kept as they were then.
  const made: CardMade[] = [];
  // Each change on its own (QC1-2 of S4): one that fails is said, with why; what was done (a new bot's key) is kept.
  for (const i of ticked) {
    const summary = summaries.get(i)!;
    let then: { before: string | null; after: string | null } = { before: null, after: null };
    try {
      const d = describe(sq, changes[i]!);
      then = { before: d.before, after: d.after };
    } catch {
      // Its target is gone: nothing to show, and applying it fails below.
    }
    try {
      const out = applyAsOwner(sq, owner, changes[i]!, opts);
      const change = record(sq, c.principal_id, changes[i]!, summary, 'card', id, out.undo);
      made.push({ index: i, change, summary, ...then });
      if (out.shown) shown.push(out.shown);
      done++;
    } catch (e) {
      failed.push({ index: i, error: isSquareError(e) ? e.message : 'It couldn’t be made.' });
    }
  }
  sq.db.prepare('UPDATE change_cards SET result = ? WHERE id = ?').run(JSON.stringify({ applied: ticked.filter((i) => !failed.some((f) => f.index === i)), failed, made }), id);
  return { status: 'applied', applied: done, failed, shown };
}

export function declineCard(sq: Square, owner: Principal, id: string): { status: 'declined' } {
  const c = cardRow(sq, id);
  if (sq.db.prepare("UPDATE change_cards SET status = 'declined', decided_at = ? WHERE id = ? AND status = 'open'").run(iso(sq), id).changes !== 1) throw new SquareError('CONFLICT', 'This card was already answered.');
  sq.logAfterRestrictive({ type: 'card.declined', actor: owner.id, chain: [owner.id], subject: id, payload: { drafted_by: c.principal_id } });
  return { status: 'declined' };
}

// ---- What the owner sees and undoes

const CHANGES_PAGE = 50;

/**
 * Changed with an assistant, newest first, a page at a time. `before` is the last row's `created_at|id` (final QC4-3:
 * changes made in the same instant, as one card's are, are never skipped); a bare created_at still works.
 */
export function changesView(sq: Square, assistantId?: string, before?: string): Record<string, unknown>[] {
  const cut = before ? /^([^|]{1,40})(?:\|([^|]{1,40}))?$/.exec(before) : null;
  if (before && !cut) throw new SquareError('INVALID_REQUEST', 'That page cursor isn’t one this list gave.');
  const where = [assistantId ? 'principal_id = ?' : '1', cut ? (cut[2] ? '(created_at < ? OR (created_at = ? AND id < ?))' : 'created_at < ?') : '1'].join(' AND ');
  const args = [...(assistantId ? [assistantId] : []), ...(cut ? (cut[2] ? [cut[1], cut[1], cut[2]] : [cut[1]]) : [])];
  return rowsView(sq, sq.db.prepare(`SELECT * FROM assistant_changes WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ${CHANGES_PAGE}`).all(...args) as ChangeRow[]);
}

function rowsView(sq: Square, rows: ChangeRow[]): Record<string, unknown>[] {
  return rows.map((r) => ({
    id: r.id,
    assistant: { id: r.principal_id, name: getPrincipal(sq.db, r.principal_id)?.name ?? 'An assistant' },
    kind: r.kind,
    summary: r.summary,
    mode: r.mode,
    status: r.status,
    undoable: r.status === 'applied' && r.undo !== null,
    note: r.undo === null ? 'Can’t be undone here: the agent can register its wake address again.' : null,
    acknowledged: !!r.acknowledged,
    created_at: r.created_at,
    undone_at: r.undone_at,
  }));
}

/** Direct switch-offs the owner hasn't acknowledged yet: Today shows them. */
export function unseenSwitchOffs(sq: Square): Record<string, unknown>[] {
  // Every one not yet seen, however many changes came after (QC1-8 of S4).
  return rowsView(sq, sq.db.prepare("SELECT * FROM assistant_changes WHERE mode = 'direct' AND acknowledged = 0 ORDER BY created_at DESC LIMIT 500").all() as ChangeRow[]);
}

export function acknowledgeChanges(sq: Square, raw: unknown): { acknowledged: number } {
  const b = z.object({ ids: z.array(z.string().max(40)).max(100) }).strict().safeParse(raw);
  if (!b.success) throw new SquareError('INVALID_REQUEST', 'Name the changes seen.');
  let n = 0;
  for (const id of b.data.ids) n += sq.db.prepare('UPDATE assistant_changes SET acknowledged = 1 WHERE id = ?').run(id).changes;
  return { acknowledged: n };
}

/** The owner's Undo: the owner's own call (a fresh proof when it widens), a new history entry; nothing is erased. */
export function undoChange(sq: Square, owner: Principal, id: string, opts: { confirm: () => void }): { undone: true } {
  const r = sq.db.prepare('SELECT * FROM assistant_changes WHERE id = ?').get(id) as ChangeRow | undefined;
  if (!r) throw new SquareError('NOT_FOUND', 'No such change.');
  if (r.status !== 'applied') throw new SquareError('CONFLICT', 'It was already undone.');
  if (!r.undo) throw new SquareError('CONFLICT', 'That one can’t be undone here.');
  undo(sq, owner, JSON.parse(r.undo) as NonNullable<Undo>, opts);
  sq.db.prepare("UPDATE assistant_changes SET status = 'undone', undone_at = ?, acknowledged = 1 WHERE id = ? AND status = 'applied'").run(iso(sq), id);
  sq.logAfterRestrictive({ type: 'assistant_change.undone', actor: owner.id, chain: [owner.id], subject: id, payload: { kind: r.kind, made_by: r.principal_id } });
  return { undone: true };
}
