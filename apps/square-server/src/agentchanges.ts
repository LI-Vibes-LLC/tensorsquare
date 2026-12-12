import * as z from 'zod';
import { isSquareError, SquareError } from '@tensorsquare/contracts';
import { BankUnavailable } from './bank/link.js';
import { decideEffect } from './connections/connections.js';
import { declineCard } from './help/help.js';
import { listPrincipals, type Principal } from './principals.js';
import type { Square } from './square.js';
import { end as endWake } from './wake/wake.js';
import { closeSession } from './work/workbench.js';
import { decideProposal } from './work/proposals.js';
import { setWorkState } from './work/work.js';

// Undo for what agents changed (S7; D22). "Changes by agents" is drawn from history: the Square's journal
// (each event an agent is the actor of that changed something), and TensorBank's own audit log for what agents saved
// there (the Square's journal doesn't hold those). Each row says what was done, to what, and either offers Undo
// (checked live: it still can be) or says why not: a delivered message, an effect outside the Square, a feed item
// someone may have read. Undo is the owner's own call through the owner's own functions or TensorBank's owner API, a new
// history entry (agent_change.undone); it never erases or rewrites history: a TensorBank save is archived (its
// revisions and audit kept), never purged (QC1-1 of S7).

type UndoKind = 'reject_message' | 'cancel_work' | 'reject_proposal' | 'end_wake' | 'reject_effect' | 'cancel_secret_request' | 'decline_card' | 'close_workbench' | 'bank_archive' | 'bank_revert';

/** The Square's events that are changes made by an agent, with what undoes each (null: it can't be undone here). */
const SQUARE_CHANGES: Record<string, { says: string; undo: UndoKind | null; note?: string }> = {
  'message.submitted': { says: 'sent a message', undo: 'reject_message', note: 'Delivered: a message can’t be taken back.' },
  'work.created': { says: 'made a work item', undo: 'cancel_work' },
  'work.started': { says: 'started a work item', undo: null, note: 'Reopen or cancel it on the work item.' },
  'work.result_submitted': { says: 'submitted a result', undo: null, note: 'Results are kept: reopen the work item to ask again.' },
  'work.reviewed': { says: 'reviewed a result', undo: null, note: 'Reviews are kept: accept anyway or reopen on the work item.' },
  'artifact.versioning': { says: 'added a version of an artifact', undo: null, note: 'Versions are kept: add the earlier one back on the work item.' },
  'artifact.alternative': { says: 'added an alternative version', undo: null, note: 'Versions are kept.' },
  'proposal.made': { says: 'proposed an edit', undo: 'reject_proposal' },
  'proposal.accepted': { says: 'accepted a proposed edit', undo: null, note: 'Add the earlier version back on the work item.' },
  'workbench.started': { says: 'opened a Workbench session', undo: 'close_workbench' },
  'workbench.handover': { says: 'handed a Workbench session over', undo: null, note: 'Take it over on the work item.' },
  'wake.subscribed': { says: 'set a wake address', undo: 'end_wake' },
  'wake.renewed': { says: 'renewed a wake address', undo: 'end_wake' },
  'connection.effect_proposed': { says: 'asked to make a change through a connection', undo: 'reject_effect' },
  'connection.effect_done': { says: 'made a change through a connection', undo: null, note: 'It happened outside the Square: it can’t be undone here.' },
  'connection.effect_unknown': { says: 'tried a change through a connection', undo: null, note: 'It may have happened outside the Square: check there.' },
  'vault.entry_requested': { says: 'asked you for a credential', undo: 'cancel_secret_request' },
  'handoff.returned': { says: 'handed a hand-off back', undo: null, note: 'Delivered: it can’t be taken back.' },
  'request.canceled': { says: 'cancelled a request it had made', undo: null, note: 'A cancelled request stays cancelled: ask again.' },
  'card.drafted': { says: 'drafted changes for you', undo: 'decline_card' },
  'assistant.switched_off': { says: 'switched something off', undo: null, note: 'Undo it on the assistant’s page (Changed with).' },
};

const BANK_CHANGES: Record<string, { says: string; undo: UndoKind | null; note?: string }> = {
  'memory.save': { says: 'saved a memory in TensorBank', undo: 'bank_archive' },
  'memory.update': { says: 'changed a memory in TensorBank', undo: 'bank_revert' },
  'memory.import': { says: 'imported memories into TensorBank', undo: null, note: 'Archive the records it imported in TensorBank (Library).' },
  // A hold can be followed by another agent's (QC1-5 of S7): returned only in TensorBank's queue, where its state shows.
  'work.hold': { says: 'set TensorBank work aside', undo: null, note: 'Put it back in TensorBank’s work queue.' },
};

export interface ChangeRow {
  key: string;
  at: string;
  agent: { id: string; name: string };
  says: string;
  target: string | null;
  /** What it was done to, as the owner reads it (a work item's title, a record's title: the agent's words, quoted). */
  target_label: string | null;
  link: string | null;
  undo: 'possible' | 'done' | null;
  /** What Undo does, in words. */
  undoes: string | null;
  /** What Undo does, as the operation it is (round-1 QC1-2 of hill climb 2): a TensorBank save is archived, a change is
   * put back as it was; the screen words each as what it does. Null where it can't be undone here. */
  undo_op: UndoKind | null;
  note: string | null;
  /** The public feeds that serve the record now (TensorBank rows): what Undo leaves there, or takes out, is said. */
  published_in?: { id: string; slug: string }[];
  /** What an assistant switched off (the Square's assistant.switched_off rows): the exact change it was recorded as, by
   * its id (round-1 QC1-4 of hill climb 2), undone on the assistant's list. Null for one recorded before that id was. */
  switch_off?: { id: string; summary: string; undoable: boolean; undone: boolean } | null;
}

/** The change an assistant's switch-off was recorded as, named by the id its event carries (never matched by time). */
function switchOffOf(sq: Square, actor: string, payload: Record<string, unknown>): ChangeRow['switch_off'] {
  if (typeof payload.change !== 'string') return null;
  const r = sq.db.prepare("SELECT id, summary, status, undo FROM assistant_changes WHERE id = ? AND principal_id = ? AND mode = 'direct'").get(payload.change, actor) as { id: string; summary: string; status: string; undo: string | null } | undefined;
  return r ? { id: r.id, summary: r.summary, undoable: r.status === 'applied' && r.undo !== null, undone: r.status === 'undone' } : null;
}

/** The live feeds that serve a record now. */
const servedIn = (sq: Square, recordId: string): { id: string; slug: string }[] =>
  sq.db.prepare("SELECT f.id, f.slug FROM feed_records r JOIN feeds f ON f.id = r.feed_id WHERE r.record_id = ? AND r.served_version IS NOT NULL AND f.state != 'deleted' ORDER BY f.slug").all(recordId) as { id: string; slug: string }[];

const UNDOES: Record<UndoKind, string> = {
  reject_message: 'Rejects the deliveries still held.',
  cancel_work: 'Cancels the work item.',
  reject_proposal: 'Rejects the proposed edit.',
  end_wake: 'Ends the wake address.',
  reject_effect: 'Rejects the held change.',
  cancel_secret_request: 'Cancels the request.',
  decline_card: 'Declines the card.',
  close_workbench: 'Closes the Workbench session.',
  bank_archive: 'Archives the memory in TensorBank (kept, with its history; you can bring it back there).',
  bank_revert: 'Puts back the version before the agent’s.',
};

const undone = (sq: Square, key: string) => !!sq.db.prepare("SELECT 1 FROM agent_change_undos WHERE key = ? AND state = 'done'").get(key);
const pendingUndo = (sq: Square, key: string) => sq.db.prepare("SELECT expect FROM agent_change_undos WHERE key = ? AND state = 'pending'").get(key) as { expect: string | null } | undefined;
const agentNames = (sq: Square) => new Map(listPrincipals(sq.db, { includeRemoved: true }).filter((p) => p.kind === 'agent').map((p) => [p.id, p.name]));

/**
 * The held effect a proposal event names: by the effect id it carries (final QC2-3). An older event without one names it
 * only when exactly one effect, held or not, ever matched its agent, connection, operation and arguments: otherwise a
 * later identical proposal could be the one rejected.
 */
function heldEffect(sq: Square, actor: string, target: string | null, payload: Record<string, unknown>): { id: string; args_hash: string } | null {
  if (typeof payload.effect === 'string') {
    return (sq.db.prepare("SELECT id, args_hash FROM effects WHERE id = ? AND actor_id = ? AND connection_id = ? AND status = 'held'").get(payload.effect, actor, target) as { id: string; args_hash: string } | undefined) ?? null;
  }
  const rows = sq.db.prepare('SELECT id, args_hash, status FROM effects WHERE actor_id = ? AND connection_id = ? AND op = ? AND args_hash = ?').all(actor, target, payload.op, payload.args_sha256) as { id: string; args_hash: string; status: string }[];
  return rows.length === 1 && rows[0]!.status === 'held' ? rows[0]! : null;
}

/** Whether a Square change can still be undone now, and if not, why. */
function squareUndoable(sq: Square, kind: UndoKind, actor: string, target: string | null, payload: Record<string, unknown>): boolean {
  const one = (sql: string, ...a: unknown[]) => !!sq.db.prepare(sql).get(...a);
  switch (kind) {
    case 'reject_message':
      return !!target && one("SELECT 1 FROM deliveries WHERE message_id = ? AND state = 'held'", target);
    case 'cancel_work':
      return !!target && one("SELECT 1 FROM work_items WHERE id = ? AND state NOT IN ('accepted','canceled')", target);
    case 'reject_proposal':
      return typeof payload.proposal === 'string' && one("SELECT 1 FROM proposals WHERE id = ? AND state = 'pending'", payload.proposal);
    case 'end_wake':
      return !!target && one('SELECT 1 FROM wake_subscriptions WHERE id = ? AND ended_at IS NULL', target);
    case 'reject_effect':
      return heldEffect(sq, actor, target, payload) !== null;
    case 'cancel_secret_request':
      return typeof payload.request === 'string' && one("SELECT 1 FROM secret_requests WHERE id = ? AND status = 'pending'", payload.request);
    case 'decline_card':
      return !!target && one("SELECT 1 FROM change_cards WHERE id = ? AND status = 'open'", target);
    case 'close_workbench':
      return !!target && one("SELECT 1 FROM workbench_sessions WHERE id = ? AND state = 'open'", target);
    default:
      return false;
  }
}

function squareTarget(sq: Square, type: string, target: string | null): { label: string | null; link: string | null } {
  if (!target) return { label: null, link: null };
  if (type.startsWith('work.')) {
    const w = sq.db.prepare('SELECT title FROM work_items WHERE id = ?').get(target) as { title: string } | undefined;
    return { label: w ? `“${w.title.slice(0, 120)}”` : null, link: `/work/${target}` };
  }
  if (type === 'message.submitted' || type === 'handoff.returned') {
    const t = sq.db.prepare('SELECT thread_id FROM messages WHERE id = ?').get(target) as { thread_id: string } | undefined;
    return { label: null, link: t ? `/conversations?thread=${t.thread_id}` : null };
  }
  if (type === 'card.drafted') return { label: null, link: `/cards/${target}` };
  return { label: null, link: null };
}

const KEEP_SCAN = 4000;

/** The Square's changes by agents, newest first, a page at a time (`before`: a journal seq). */
export function squareChanges(sq: Square, before?: number): { changes: ChangeRow[]; next: number | null } {
  const agents = agentNames(sq);
  const out: ChangeRow[] = [];
  let cursor = before;
  let scanned = 0;
  let ended = false;
  while (out.length < 50 && scanned < KEEP_SCAN) {
    const page = sq.journal.list({ ...(cursor !== undefined ? { beforeSeq: cursor } : {}), limit: 200 });
    if (!page.length) {
      ended = true;
      break;
    }
    for (const e of page) {
      cursor = e.seq;
      scanned++;
      const def = SQUARE_CHANGES[e.type];
      const name = agents.get(e.actor);
      if (!def || !name) continue;
      const key = `sq:${e.seq}`;
      const payload = (e.payload ?? {}) as Record<string, unknown>;
      const isUndone = undone(sq, key);
      const possible = !isUndone && def.undo !== null && squareUndoable(sq, def.undo, e.actor, e.subject ?? null, payload);
      const t = squareTarget(sq, e.type, e.subject ?? null);
      // A message delivered to some and held for others (QC1-10 of S7): what was delivered stays said, before and after.
      const delivered = e.type === 'message.submitted' && e.subject ? (sq.db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE message_id = ? AND state IN ('queued','delivered','read')").get(e.subject) as { n: number }).n : 0;
      const note = delivered > 0 ? `Delivered to ${delivered} recipient${delivered === 1 ? '' : 's'}: that can’t be taken back.` : possible || isUndone ? null : (def.note ?? 'It can’t be undone any more: it was already dealt with.');
      out.push({
        key,
        at: e.ts,
        agent: { id: e.actor, name },
        says: def.says,
        target: e.subject ?? null,
        target_label: t.label,
        link: t.link,
        undo: isUndone ? 'done' : possible ? 'possible' : null,
        undoes: possible && def.undo ? UNDOES[def.undo] : null,
        undo_op: def.undo,
        note,
        ...(e.type === 'assistant.switched_off' ? { switch_off: switchOffOf(sq, e.actor, payload) } : {}),
      });
      if (out.length >= 50) break;
    }
  }
  // More to look at whenever the scan stopped before the start of history (QC1-8 of S7), even with fewer than 50 rows.
  return { changes: out, next: !ended && cursor !== undefined ? cursor : null };
}

interface AuditRow {
  id: number;
  at: string;
  actor: string;
  action: string;
  target: string | null;
  outcome: string;
  detail: Record<string, unknown> | null;
}

/** The record as TensorBank has it now, or null. */
async function bankRecord(sq: Square, id: string): Promise<{ record: { title: string; lifecycle_state: string; current_revision_id: string; origin_principal_id: string | null }; revisions: { id: string; seq: number }[] } | null> {
  const r = await sq.bank!.admin('GET', `/records/${encodeURIComponent(id)}`);
  if (r.status === 404) return null;
  if (r.status !== 200) throw new BankUnavailable(`TensorBank answered ${r.status}.`);
  return r.body as never;
}

/** Whether a TensorBank change can still be undone now (QC1-12 of S7), and if not, why. */
async function bankUndoable(sq: Square, a: AuditRow): Promise<{ ok: boolean; why: string | null; title: string | null }> {
  if (!a.target) return { ok: false, why: null, title: null };
  const rec = await bankRecord(sq, a.target);
  if (!rec) return { ok: false, why: 'It is gone from TensorBank already.', title: null };
  const title = `“${rec.record.title.slice(0, 120)}”`;
  if (a.action === 'memory.save') {
    // Only the save that made it, by this agent (QC1-4 of S7: a duplicate save made nothing).
    if (a.detail?.duplicate || rec.record.origin_principal_id !== a.actor) return { ok: false, why: 'This save didn’t make the record.', title };
    if (rec.record.lifecycle_state !== 'active') return { ok: false, why: 'It isn’t in use any more (archived or replaced).', title };
    return { ok: true, why: null, title };
  }
  if (a.action === 'memory.update') {
    const seq = typeof a.detail?.revision === 'number' ? a.detail.revision : null;
    const mine = rec.revisions.find((r) => r.seq === seq);
    if (!mine || rec.record.current_revision_id !== mine.id) return { ok: false, why: 'It changed again since: open it in TensorBank.', title };
    if (!rec.revisions.some((r) => r.seq === (seq as number) - 1)) return { ok: false, why: 'There is no earlier version to go back to.', title };
    return { ok: true, why: null, title };
  }
  return { ok: false, why: null, title };
}

/** What agents changed in TensorBank (its own audit log), newest first, a page at a time (`before`: an audit id). */
export async function bankChanges(sq: Square, before?: number): Promise<{ changes: ChangeRow[]; next: number | null }> {
  if (!sq.bank) return { changes: [], next: null };
  const agents = agentNames(sq);
  const out: ChangeRow[] = [];
  let cursor = before;
  let ended = false;
  for (let pages = 0; pages < 5 && out.length < 50; pages++) {
    const r = await sq.bank.admin('GET', `/audit?limit=500${cursor ? `&before=${cursor}` : ''}`);
    if (r.status !== 200) throw new BankUnavailable(`TensorBank answered ${r.status}.`);
    const rows = ((r.body as { events?: unknown } | null)?.events ?? []) as AuditRow[];
    if (!rows.length) {
      ended = true;
      break;
    }
    for (const a of rows) {
      cursor = a.id;
      const def = BANK_CHANGES[a.action];
      const name = agents.get(a.actor);
      if (!def || !name || a.outcome !== 'ok' || a.detail?.duplicate) continue;
      const key = `bank:${a.id}`;
      const isUndone = undone(sq, key);
      // An undo whose TensorBank call went out without its answer arriving: Undo again finishes it (final QC2-7).
      const started = !isUndone && !!pendingUndo(sq, key);
      const live = started ? { ok: true, why: null, title: null } : def.undo && !isUndone ? await bankUndoable(sq, a) : { ok: false, why: null, title: null };
      // Published in a feed at any time (QC1-14 of S7), whether it was saved or changed (final QC1-4): taking it back
      // doesn't take back what someone may already have read.
      const published = (a.action === 'memory.save' || a.action === 'memory.update') && !!a.target && !!sq.db.prepare('SELECT 1 FROM feed_entries WHERE record_id = ? LIMIT 1').get(a.target);
      const publishedNote =
        a.action === 'memory.save'
          ? 'It was published in a public feed: taking it back removes the item, but someone may have read it.'
          : 'It was published in a public feed: its earlier version goes back in TensorBank, but someone may have read what was published.';
      out.push({
        key,
        at: a.at,
        agent: { id: a.actor, name },
        says: def.says,
        target: a.target,
        target_label: live.title,
        link: a.target && a.action.startsWith('memory.') && a.action !== 'memory.import' ? `/bank/library?r=${encodeURIComponent(a.target)}` : null,
        undo: isUndone ? 'done' : live.ok ? 'possible' : null,
        undoes: live.ok && def.undo ? UNDOES[def.undo] : null,
        undo_op: def.undo,
        published_in: a.target && (a.action === 'memory.save' || a.action === 'memory.update') ? servedIn(sq, a.target) : [],
        note: published ? publishedNote : isUndone ? null : started ? 'An undo of it was started and didn’t finish: Undo again to finish it.' : (live.why ?? def.note ?? null),
      });
      if (out.length >= 50) break;
    }
  }
  return { changes: out, next: !ended && cursor !== undefined ? cursor : null };
}

// Canonical keys only (QC1-7 of S7): one change, one key.
const UndoBody = z.object({ key: z.string().regex(/^(sq|bank):(0|[1-9]\d{0,14})$/) }).strict();

/**
 * The owner undoes one change by an agent: their own call, a new history entry. The owner's session is checked again
 * right before anything changes (QC1-3 of S7): a sign-out meanwhile stops it.
 */
export async function undoAgentChange(sq: Square, owner: Principal, raw: unknown, opts: { stillOwner: () => boolean }): Promise<{ undone: true; key: string }> {
  const b = UndoBody.safeParse(raw);
  if (!b.success) throw new SquareError('INVALID_REQUEST', 'Name the change to undo.');
  const key = b.data.key;
  if (undone(sq, key)) throw new SquareError('CONFLICT', 'It was already undone.');
  const [where, num] = key.split(':') as ['sq' | 'bank', string];
  const live = () => {
    if (!opts.stillOwner()) throw new SquareError('UNAUTHENTICATED', 'Sign in again.');
  };
  let type: string;
  if (where === 'sq') {
    const e = sq.journal.list({ beforeSeq: Number(num) + 1, limit: 1 })[0];
    if (!e || e.seq !== Number(num)) throw new SquareError('NOT_FOUND', 'No such change.');
    const def = SQUARE_CHANGES[e.type];
    if (!def || !def.undo || !agentNames(sq).has(e.actor)) throw new SquareError('CONFLICT', 'That change can’t be undone here.');
    const payload = (e.payload ?? {}) as Record<string, unknown>;
    if (!squareUndoable(sq, def.undo, e.actor, e.subject ?? null, payload)) throw new SquareError('CONFLICT', 'It can’t be undone any more: it was already dealt with.');
    type = e.type;
    live();
    await undoSquare(sq, owner, def.undo, e.actor, e.subject ?? '', payload);
  } else {
    if (!sq.bank) throw new SquareError('CONFLICT', 'This Square has no TensorBank.');
    const r = await sq.bank.admin('GET', `/audit?limit=1&before=${Number(num) + 1}`);
    const a = (((r.body as { events?: unknown } | null)?.events ?? []) as AuditRow[])[0];
    const def = a ? BANK_CHANGES[a.action] : undefined;
    if (!a || a.id !== Number(num) || !def || !def.undo || !agentNames(sq).has(a.actor) || a.outcome !== 'ok' || !a.target) throw new SquareError('CONFLICT', 'That change can’t be undone here.');
    type = a.action;
    // An earlier undo of it whose call went out but whose answer never came back (final QC2-7): done already in
    // TensorBank, it is recorded now; not done, it is tried again; changed meanwhile, it is left.
    const pending = pendingUndo(sq, key);
    const was = pending ? await bankUndoFinished(sq, def.undo, a, pending.expect ? (JSON.parse(pending.expect) as Expect) : null) : null;
    if (was === 'changed') {
      sq.db.prepare("DELETE FROM agent_change_undos WHERE key = ? AND state = 'pending'").run(key);
      throw new SquareError('CONFLICT', 'It changed again since: open it in TensorBank.');
    }
    if (was !== 'done') {
      if (pending) sq.db.prepare("DELETE FROM agent_change_undos WHERE key = ? AND state = 'pending'").run(key);
      const ok = await bankUndoable(sq, a);
      if (!ok.ok) throw new SquareError('CONFLICT', ok.why ?? 'That change can’t be undone here.');
      let mine = false;
      try {
        await undoBank(sq, def.undo, a, live, (expect) => {
          try {
            sq.db.prepare("INSERT INTO agent_change_undos (key, undone_at, state, expect) VALUES (?, ?, 'pending', ?)").run(key, new Date(sq.now()).toISOString(), JSON.stringify(expect));
            mine = true;
          } catch {
            throw new SquareError('CONFLICT', 'An undo of it is already under way.');
          }
        });
      } catch (e) {
        // TensorBank said no: nothing was done, so nothing is pending. No answer at all: it stays pending, to be checked.
        if (mine && isSquareError(e) && !(e instanceof UndoUnclear)) sq.db.prepare("DELETE FROM agent_change_undos WHERE key = ? AND state = 'pending'").run(key);
        throw e;
      }
    }
  }
  sq.db
    .prepare("INSERT INTO agent_change_undos (key, undone_at, state) VALUES (?, ?, 'done') ON CONFLICT(key) DO UPDATE SET state = 'done', undone_at = excluded.undone_at, expect = NULL")
    .run(key, new Date(sq.now()).toISOString());
  sq.logAfterRestrictive({ type: 'agent_change.undone', actor: owner.id, chain: [owner.id], subject: key, payload: { change: type } });
  return { undone: true, key };
}

async function undoSquare(sq: Square, owner: Principal, kind: UndoKind, actor: string, target: string, payload: Record<string, unknown>): Promise<void> {
  switch (kind) {
    case 'reject_message':
      await sq.reject(owner, target, { reason: 'Undone by the owner (Changes by agents).' });
      return;
    case 'cancel_work': {
      const w = sq.db.prepare('SELECT rev FROM work_items WHERE id = ?').get(target) as { rev: number };
      setWorkState(sq, owner, target, 'canceled', w.rev);
      return;
    }
    case 'reject_proposal':
      decideProposal(sq, owner, String(payload.proposal), { accept: false, reason: 'Undone by the owner.' });
      return;
    case 'end_wake':
      endWake(sq, target, 'ended by the owner (Changes by agents)');
      sq.logAfterRestrictive({ type: 'wake.ended', actor: owner.id, chain: [owner.id], subject: target, payload: {} });
      return;
    case 'reject_effect': {
      const e = heldEffect(sq, actor, target, payload);
      if (!e) throw new SquareError('CONFLICT', 'That change isn’t held any more (or can’t be told apart): decide it in Connections.');
      await decideEffect(sq, owner, e.id, { approve: false, args_hash: e.args_hash, reason: 'Undone by the owner.' });
      return;
    }
    case 'cancel_secret_request':
      sq.db.prepare("UPDATE secret_requests SET status = 'canceled' WHERE id = ? AND status = 'pending'").run(String(payload.request));
      return;
    case 'decline_card':
      declineCard(sq, owner, target);
      return;
    case 'close_workbench':
      closeSession(sq, owner, target);
      return;
    default:
      throw new SquareError('CONFLICT', 'That change can’t be undone here.');
  }
}

/** TensorBank answered, but not whether it did it (a server error): not a refusal. */
class UndoUnclear extends SquareError {}

/** What a TensorBank undo expects to find once done: archived, or the agent's revision followed by this earlier text. */
type Expect = { archived: true } | { after_revision: string; seq: number; body_md: string };

/** Whether a TensorBank undo whose answer never came back is done there, still to do, or overtaken since. */
async function bankUndoFinished(sq: Square, kind: UndoKind, a: AuditRow, expect: Expect | null): Promise<'done' | 'not_done' | 'changed'> {
  const rec = await bankRecord(sq, a.target!);
  if (!rec || !expect) return 'not_done';
  if (kind === 'bank_archive') return rec.record.lifecycle_state === 'archived' ? 'done' : 'not_done';
  if (!('after_revision' in expect)) return 'not_done';
  if (rec.record.current_revision_id === expect.after_revision) return 'not_done';
  const cur = rec.revisions.find((r) => r.id === rec.record.current_revision_id);
  if (!cur || cur.seq !== expect.seq + 1) return 'changed';
  const r = await sq.bank!.admin('GET', `/records/${encodeURIComponent(a.target!)}/revisions/${encodeURIComponent(cur.id)}`);
  if (r.status !== 200) throw new BankUnavailable(`TensorBank answered ${r.status}.`);
  return (r.body as { body_md?: string }).body_md === expect.body_md ? 'done' : 'changed';
}

async function undoBank(sq: Square, kind: UndoKind, a: AuditRow, live: () => void, starting: (expect: Expect) => void): Promise<void> {
  const bank = sq.bank!;
  const target = a.target!;
  const ok = (r: { status: number; body: unknown }, what: string) => {
    // A server error doesn't say whether it was done (final QC5-3): the undo stays pending, to be checked when tried again.
    if (r.status >= 500) throw new UndoUnclear('CONFLICT', 'TensorBank didn’t say whether it was done: press Undo again to check and finish it.');
    if (r.status !== 200) throw new SquareError('CONFLICT', (r.body as { message?: string } | null)?.message?.slice(0, 200) ?? `TensorBank couldn’t ${what}.`);
  };
  switch (kind) {
    case 'bank_archive':
      // Archived, not purged: its revisions and the audit log stay as they were (QC1-1 of S7).
      live();
      starting({ archived: true });
      ok(await bank.admin('POST', `/records/${encodeURIComponent(target)}/lifecycle`, { state: 'archived' }), 'archive it');
      return;
    case 'bank_revert': {
      const rec = (await bankRecord(sq, target))!;
      const seq = a.detail!.revision as number;
      const mine = rec.revisions.find((r) => r.seq === seq)!;
      const prevId = rec.revisions.find((r) => r.seq === seq - 1)!.id;
      const prev = await bank.admin('GET', `/records/${encodeURIComponent(target)}/revisions/${encodeURIComponent(prevId)}`);
      ok(prev, 'read the earlier version');
      const p = prev.body as { body_md: string; title?: string | null };
      live();
      starting({ after_revision: mine.id, seq, body_md: p.body_md });
      // The title too (QC1-6 of S7), under the same check that nothing changed since.
      ok(await bank.admin('PATCH', `/records/${encodeURIComponent(target)}`, { body_md: p.body_md, ...(typeof p.title === 'string' && p.title ? { title: p.title } : {}), expected_revision_id: mine.id }), 'put the earlier version back');
      return;
    }
    default:
      throw new SquareError('CONFLICT', 'That change can’t be undone here.');
  }
}
