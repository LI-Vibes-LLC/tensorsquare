import { randomBytes } from 'node:crypto';
import * as z from 'zod';
import { SquareError } from '@tensorsquare/contracts';
import { findSecrets } from '@tensorsquare/policy';
import { BankUnavailable } from './bank/link.js';
import { inOpenBench } from './hall/bench/sendcheck.js';
import type { Principal } from './principals.js';
import type { Square, SubmitResult } from './square.js';

// Handoffs between agents (B19; TensorBank 0.7's handoffs, square_attach_context). One agent hands a piece of
// work to another: the goal, the questions still open, the project it belongs to and the TensorBank records it rests on.
// In a Square that is a message like any other (square_handoff), and all of it is in the message's words: the roster
// decides who may be reached, the owner's mediation may hold it, edit it (taking out a record, or the project, by
// editing its line) or refuse it, and history keeps it. Only once the receiver has the message, as delivered, does it
// open the handoff (square_handoff_open): the Square then makes the TensorBank handoff from the delivered words alone
// (bank/.../square/handoffs.ts), and the receiver reads its pack with tensorbank_handoffs, assembled under its own Bank
// access, never the sender's. Each read of it is checked again here against the message (QC68-6, QC69-1: which handoffs
// the Square carried is the Bank's own record): what the receiver may no longer read in the Square, it can't read in the
// Bank either.

export const HANDOFF = { goalMax: 1000, questionMax: 300, questions: 10, records: 30, projectMax: 80 } as const;

const REC = /\brec_[0-9a-z]{26}\b/g;
const QUESTIONS_HEAD = 'Open questions:';
const PROJECT_HEAD = 'Project:';
const RECORDS_HEAD = 'Records handed over:';

export const HandoffArgs = z.object({
  to: z.string().min(1).max(48),
  goal: z.string().trim().min(1).max(HANDOFF.goalMax),
  questions: z.array(z.string().trim().min(1).max(HANDOFF.questionMax)).max(HANDOFF.questions).optional(),
  record_ids: z.array(z.string().regex(/^rec_[0-9a-z]{26}$/)).max(HANDOFF.records).optional(),
  project: z
    .string()
    .trim()
    .min(1)
    .max(HANDOFF.projectMax)
    .refine((p) => !/[\r\n]/.test(p))
    .optional(),
  thread_id: z.string().max(40).optional(),
  idempotency_key: z.string().max(100).optional(),
});

/**
 * The message a handoff is sent as: the goal, its questions, its project and the records it names. The owner sees all of
 * it, and only what is still there once delivered is handed over (QC68-1).
 */
export function handoffMessage(goal: string, questions: string[], recordIds: string[], project?: string | null): string {
  const parts = [goal.trim()];
  if (questions.length) parts.push([QUESTIONS_HEAD, ...questions.map((q) => `- ${q.trim()}`)].join('\n'));
  const tail: string[] = [];
  if (project) tail.push(`${PROJECT_HEAD} ${project.trim()}`);
  if (recordIds.length) tail.push(`${RECORDS_HEAD} ${recordIds.join(', ')}`);
  if (tail.length) parts.push(tail.join('\n'));
  return parts.join('\n\n');
}

/** The last line starting with `head`, taken out of `lines`: its rest, or null. */
function takeLine(lines: string[], head: string): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i]!.trim().startsWith(head)) {
      const rest = lines[i]!.trim().slice(head.length).trim();
      lines.splice(i, 1);
      return rest;
    }
  }
  return null;
}

/**
 * The handoff a delivered message says, as the receiver got it (the owner may have edited it): its goal, questions,
 * project, and the records still named in its records line, of those the sender named (an edit can take records out,
 * never add one). Record ids elsewhere in the words are left as words without them (TensorBank names records only in the
 * list).
 */
export function handoffFromMessage(text: string, named: string[]): { goal: string; questions: string[]; record_ids: string[]; project: string | null } {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const recordsLine = takeLine(lines, RECORDS_HEAD);
  const records = recordsLine?.match(REC) ?? [];
  const projectLine = takeLine(lines, PROJECT_HEAD);
  const questions: string[] = [];
  const qi = lines.findIndex((l) => l.trim() === QUESTIONS_HEAD);
  if (qi >= 0) {
    let end = qi + 1;
    while (end < lines.length && /^\s*-\s+/.test(lines[end]!)) {
      questions.push(lines[end]!.replace(/^\s*-\s+/, '').trim());
      end++;
    }
    lines.splice(qi, end - qi);
  }
  const words = (s: string) => s.replace(REC, '[record]').trim();
  const allowed = new Set(named);
  const project = projectLine ? words(projectLine).slice(0, HANDOFF.projectMax).trim() : '';
  return {
    goal: words(lines.join('\n')),
    questions: questions.map(words).filter(Boolean),
    record_ids: [...new Set(records)].filter((id) => allowed.has(id)),
    project: project && !findSecrets(project).length ? project : null,
  };
}

interface HandoffRow {
  message_id: string;
  sender_id: string;
  record_ids: string;
}

/** Sends a handoff: one message to one agent, through the pipeline every message takes. */
export function sendHandoff(sq: Square, me: Principal, raw: unknown): SubmitResult {
  const a = HandoffArgs.safeParse(raw);
  if (!a.success) throw new SquareError('INVALID_REQUEST', 'A handoff is to one agent, with a goal (up to 1000 characters), up to 10 questions, a project name on one line and up to 30 record ids.');
  const b = a.data;
  const questions = b.questions ?? [];
  const records = [...new Set(b.record_ids ?? [])];
  if ([b.goal, ...questions, b.project ?? ''].some((t) => (t.match(REC) ?? []).length > 0)) {
    throw new SquareError('INVALID_REQUEST', 'Name records in record_ids, not in the goal, questions or project.');
  }
  return sq.submit({
    sender: me,
    binding: 'mcp',
    intent: 'ask',
    to: [b.to],
    threadId: b.thread_id,
    title: `Handoff: ${b.goal.split('\n')[0]!.slice(0, 120)}`,
    text: handoffMessage(b.goal, questions, records, b.project ?? null),
    idempotencyKey: b.idempotency_key,
    // What the message hands over, beside it, in the same transaction (QC68-7): there is never a handoff message without
    // it, nor it without the message.
    onWritten: (messageId) => {
      sq.db
        .prepare('INSERT OR IGNORE INTO message_handoffs (message_id, sender_id, record_ids, project, created_at) VALUES (?, ?, ?, ?, ?)')
        // Only the records named: the project travels in the message's words, screened there (QC69-2), never beside it.
        .run(messageId, me.id, JSON.stringify(records), null, new Date(sq.now()).toISOString());
      // Its conversation and who holds it (S6), in the same transaction (QC1-6 of S6): a hand-off has its own thread
      // unless one was named, and replies stay in it.
      sq.db
        .prepare('UPDATE message_handoffs SET thread_id = (SELECT thread_id FROM messages WHERE id = ?), receiver_id = (SELECT recipient_id FROM deliveries WHERE message_id = ? ORDER BY recipient_id LIMIT 1) WHERE message_id = ?')
        .run(messageId, messageId, messageId);
    },
  });
}

// ---- Hand-offs with their own thread and log (S6; D22)
// One hand-off is the message that made it, the conversation it lives in, and its state: open while the receiver holds
// it, returned once it hands it back with a result. The owner sees one page per hand-off (goal, questions, records, every
// message about it, the holder's status, the result, its history) and "waiting on <agent> for <time>"; nothing is
// reassigned automatically, and every message about it passes the owner's mediation as any other does.

export const HANDOFF_RESULT_MAX = 2000;
const CONTEXT_BYTES = 512 * 1024;

interface HandoffState {
  message_id: string;
  sender_id: string;
  record_ids: string;
  thread_id: string | null;
  receiver_id: string | null;
  state: 'open' | 'returned';
  result: string | null;
  returned_at: string | null;
  owner_seen: number;
  created_at: string;
}

/** The receiver hands it back, with a result: a reply in its thread to the sender (mediated as any), and it is returned. */
export function returnHandoff(sq: Square, me: Principal, raw: unknown): { returned: true; message_id: string; reply: SubmitResult } {
  const b = z.object({ message_id: z.string().max(40), result: z.string().trim().min(1).max(HANDOFF_RESULT_MAX) }).strict().safeParse(raw);
  if (!b.success) throw new SquareError('INVALID_REQUEST', `Name the hand-off (message_id) and say what came of it (up to ${HANDOFF_RESULT_MAX} characters).`);
  sq.assertNotPaused(me);
  const got = delivered(sq, me, b.data.message_id);
  const h = sq.db.prepare('SELECT * FROM message_handoffs WHERE message_id = ?').get(b.data.message_id) as HandoffState | undefined;
  if (!got || !h || h.receiver_id !== me.id) throw new SquareError('NOT_FOUND', 'No hand-off of yours by that message id.');
  if (h.state === 'returned') throw new SquareError('CONFLICT', 'You already handed it back.');
  if (findSecrets(b.data.result).length) throw new SquareError('INVALID_REQUEST', 'The result looks like it holds a password, key or token: leave it out.');
  // M2-21: an agent in a test run (or still contained after it) changes nothing outside the run: a hand-off from another
  // conversation is handed back only once the run has ended. Checked again where it is marked returned.
  const outsideRun = () => {
    const bench = inOpenBench(sq.db, me.id, sq.now());
    if (bench && bench !== h.thread_id) throw new SquareError('FORBIDDEN', 'You’re in a TensorHall test run: a hand-off from outside it is handed back once the run has ended.');
  };
  outsideRun();
  // The answer to the hand-off's own request while it is open (QC1-2 of S6: the request is finished, and a claimed one
  // never comes back); a reply in its thread otherwise. Either way it passes the owner's mediation.
  // Found by the ask it began with (final QC2-2): after a needs-input round, the request's message_id is the follow-up.
  // In any state (final QC3-3): answered while it is with the receiver; refused while a follow-up is on its way either
  // way (it would arrive after the hand-back); a plain reply in the thread only once it has ended.
  const found = sq.db
    .prepare('SELECT id, state FROM requests WHERE (ask_message_id = ? OR (ask_message_id IS NULL AND message_id = ?)) AND recipient_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(h.message_id, h.message_id, me.id) as { id: string; state: string } | undefined;
  if (found && ['needs_input', 'held', 'queued'].includes(found.state)) {
    throw new SquareError('CONFLICT', found.state === 'needs_input' ? 'You asked for more input: wait for the answer, then hand it back.' : 'A follow-up about it is on its way to you: read it (square_inbox), then hand it back.');
  }
  const req = found && ['delivered', 'claimed'].includes(found.state) ? { id: found.id } : undefined;
  // Returned in the same transaction as the reply (QC1-7 of S6): never one without the other; the owner is told again
  // even after looking at it while it was open (QC1-4 of S6).
  const at = new Date(sq.now()).toISOString();
  const reply = sq.submit({
    sender: me,
    binding: 'mcp',
    intent: 'reply',
    ...(req ? { requestId: req.id } : { to: [h.sender_id], threadId: h.thread_id ?? undefined }),
    text: `Handed back: ${b.data.result}`,
    idempotencyKey: `handback:${h.message_id}`,
    onWritten: (replyId) => {
      outsideRun();
      // The hand-back message is kept with it (M2-6): a loop's check counts the return once that message has reached the sender.
      if (sq.db.prepare("UPDATE message_handoffs SET state = 'returned', result = ?, returned_at = ?, owner_seen = 0, return_message_id = ? WHERE message_id = ? AND state = 'open'").run(b.data.result, at, replyId, h.message_id).changes !== 1) throw new SquareError('CONFLICT', 'You already handed it back.');
    },
  });
  sq.logAfterRestrictive({ type: 'handoff.returned', actor: me.id, chain: sq.chainFor(me), subject: h.message_id, payload: { message: h.message_id, to: h.sender_id, reply: reply.message_id } });
  return { returned: true, message_id: h.message_id, reply };
}

/** What the receiver sees of its hand-off now: its thread (as it may read it), its state and result. */
export function handoffStateFor(sq: Square, me: Principal, messageId: string): Record<string, unknown> {
  const h = sq.db.prepare('SELECT * FROM message_handoffs WHERE message_id = ?').get(messageId) as HandoffState | undefined;
  if (!h) return {};
  const t = h.thread_id ? sq.threadFor(me, h.thread_id, 50) : null;
  // At most CONTEXT_BYTES of it, newest kept (QC1-9 of S6): the hand-off's id and state always fit; the rest is read with
  // square_thread_read.
  const kept: unknown[] = [];
  let bytes = 0;
  for (const m of [...(t?.messages ?? [])].reverse()) {
    const n = Buffer.byteLength(JSON.stringify(m));
    if (bytes + n > CONTEXT_BYTES) break;
    kept.unshift(m);
    bytes += n;
  }
  const more = (t?.messages.length ?? 0) > kept.length || !!t?.earlier;
  return { thread_id: h.thread_id, state: h.state, result: h.result, returned_at: h.returned_at, so_far: kept, ...(more ? { earlier: 'Read the rest with square_thread_read.' } : {}) };
}

function goalOf(sq: Square, messageId: string): string {
  const m = sq.db.prepare("SELECT v.body FROM message_versions v WHERE v.message_id = ? AND v.kind = 'original'").get(messageId) as { body: string } | undefined;
  return (m?.body ?? '').split('\n')[0]!.slice(0, 200);
}

const nameOf = (sq: Square, id: string | null) => (id ? (sq.db.prepare('SELECT name FROM principals WHERE id = ?').get(id) as { name: string } | undefined)?.name ?? 'Removed' : null);

function itemOf(sq: Square, h: HandoffState): Record<string, unknown> {
  const name = (id: string | null) => nameOf(sq, id);
  // Where it is on its way to the receiver (final QC4-4): held for the owner, or rejected before it ever reached them.
  const d = h.receiver_id ? (sq.db.prepare('SELECT state FROM deliveries WHERE message_id = ? AND recipient_id = ?').get(h.message_id, h.receiver_id) as { state: string } | undefined) : undefined;
  return {
    delivery: d?.state ?? null,
    message_id: h.message_id,
    goal: goalOf(sq, h.message_id),
    from: { id: h.sender_id, name: name(h.sender_id) },
    to: h.receiver_id ? { id: h.receiver_id, name: name(h.receiver_id) } : null,
    state: h.state,
    sent_at: h.created_at,
    returned_at: h.returned_at,
    owner_seen: !!h.owner_seen,
  };
}

const HANDOFFS_PAGE = 100;

/**
 * The owner's list: hand-offs, newest first, a page at a time. `before` is the `next` of the page before (final QC2-8):
 * its oldest sent_at and message id, so hand-offs sent in the same instant are never skipped.
 */
export function listHandoffs(sq: Square, before?: string): { handoffs: Record<string, unknown>[]; next: string | null } {
  const cut = before ? /^(.{1,40})\|(.{1,40})$/.exec(before) : null;
  if (before && !cut) throw new SquareError('INVALID_REQUEST', 'That page cursor isn’t one this list gave.');
  const rows = (
    cut
      ? sq.db.prepare('SELECT * FROM message_handoffs WHERE created_at < ? OR (created_at = ? AND message_id < ?) ORDER BY created_at DESC, message_id DESC LIMIT ?').all(cut[1], cut[1], cut[2], HANDOFFS_PAGE + 1)
      : sq.db.prepare('SELECT * FROM message_handoffs ORDER BY created_at DESC, message_id DESC LIMIT ?').all(HANDOFFS_PAGE + 1)
  ) as HandoffState[];
  const page = rows.slice(0, HANDOFFS_PAGE);
  const last = page.at(-1);
  return { handoffs: page.map((h) => itemOf(sq, h)), next: rows.length > HANDOFFS_PAGE && last ? `${last.created_at}|${last.message_id}` : null };
}

/**
 * One hand-off's page, from its own row (QC1-5 of S6): what was handed over, every message about it (the owner reads all;
 * `before` pages back, QC1-8 of S6), each sender named as who it is (QC1-1 of S6), the result and its history.
 */
export function handoffView(sq: Square, owner: Principal, messageId: string, before?: string): Record<string, unknown> {
  const h = sq.db.prepare('SELECT * FROM message_handoffs WHERE message_id = ?').get(messageId) as HandoffState | undefined;
  if (!h) throw new SquareError('NOT_FOUND', 'No such hand-off.');
  const original = sq.db.prepare("SELECT body FROM message_versions WHERE message_id = ? AND kind = 'original'").get(messageId) as { body: string } | undefined;
  const said = handoffFromMessage(original?.body ?? '', JSON.parse(h.record_ids) as string[]);
  // The hand-off as written and as its receiver got it, whatever page of the conversation is read (QC5-3): an edit is
  // known from these two, never from whether the message is on the page. `complete`: what is said above (goal,
  // questions, project, records) is the whole of the message as written, so the conversation may say it once (QC5-4).
  const deliveredBody = h.receiver_id
    ? (sq.db.prepare('SELECT v.body FROM deliveries d JOIN message_versions v ON v.id = d.version_id WHERE d.message_id = ? AND d.recipient_id = ?').get(messageId, h.receiver_id) as { body: string } | undefined)?.body ?? null
    : null;
  const written = (original?.body ?? '').replace(/\r\n?/g, '\n').trim();
  const handed = {
    original: original?.body ?? '',
    delivered: deliveredBody,
    edited: deliveredBody !== null && deliveredBody.trim() !== (original?.body ?? '').trim(),
    complete: !!written && handoffMessage(said.goal, said.questions, said.record_ids, said.project) === written,
  };
  const t = h.thread_id ? sq.threadFor(owner, h.thread_id, 100, before) : null;
  const history = sq.journal.list({ subject: messageId, limit: 50 }).map((e) => ({ type: e.type, actor: e.actor, at: e.ts }));
  const senders = [...new Set((t?.messages ?? []).map((m) => m.sender_id))];
  return {
    ...itemOf(sq, h),
    goal: said.goal,
    questions: said.questions,
    record_ids: said.record_ids,
    project: said.project,
    handed,
    thread_id: h.thread_id,
    messages: t?.messages ?? [],
    earlier: t?.earlier ?? null,
    names: Object.fromEntries(senders.map((id) => [id, id === owner.id ? 'You' : nameOf(sq, id)])),
    result: h.result,
    history,
  };
}

/** The owner saw a returned hand-off's result (only a returned one: an open one's later return is still told, QC1-4). */
export function seenHandoff(sq: Square, messageId: string): { seen: true } {
  sq.db.prepare("UPDATE message_handoffs SET owner_seen = 1 WHERE message_id = ? AND state = 'returned'").run(messageId);
  return { seen: true };
}

/** Hand-offs handed back that the owner hasn't opened, however old (QC1-5 of S6): Today says so. */
export function returnedUnseen(sq: Square): Record<string, unknown>[] {
  return (sq.db.prepare("SELECT * FROM message_handoffs WHERE state = 'returned' AND owner_seen = 0 ORDER BY returned_at DESC LIMIT 200").all() as HandoffState[]).map((h) => itemOf(sq, h));
}

/** The version of a handoff message delivered to this receiver, if it may still read it (null otherwise). */
function delivered(sq: Square, me: Principal, messageId: string): { body: string; h: HandoffRow } | null {
  const h = sq.db.prepare('SELECT message_id, sender_id, record_ids FROM message_handoffs WHERE message_id = ?').get(messageId) as HandoffRow | undefined;
  if (!h) return null;
  const d = sq.db
    .prepare("SELECT v.body FROM deliveries d JOIN message_versions v ON v.id = d.version_id WHERE d.message_id = ? AND d.recipient_id = ? AND d.state IN ('delivered', 'read')")
    .get(messageId, me.id) as { body: string } | undefined;
  // Only what was delivered to it, from a sender it may still read (the same rule as reading the conversation).
  if (!d || !sq.mayReadFrom(me, h.sender_id)) return null;
  return { body: d.body, h };
}

/**
 * The receiver opens a handoff delivered to it: the TensorBank handoff is made (once) from the message as delivered, and
 * its id returned, to read with tensorbank_handoffs.
 */
export async function openHandoff(sq: Square, me: Principal, messageId: string): Promise<{ handoff_id: string; records: number; left_out: number; read_with: string }> {
  sq.assertNotPaused(me);
  sq.assertMayRead(me);
  const notFound = () => new SquareError('NOT_FOUND', 'No handoff delivered to you by that message id.');
  const got = delivered(sq, me, messageId);
  if (!got) throw notFound();
  if (!sq.bank) throw new SquareError('FORBIDDEN', 'This Square has no TensorBank.');
  const named = JSON.parse(got.h.record_ids) as string[];
  const said = handoffFromMessage(got.body, named);
  // What the sender named and the owner took out is kept out of the pack altogether (QC68-5).
  const exclude = named.filter((id) => !said.record_ids.includes(id));
  sq.log({ type: 'handoff.opened', actor: me.id, chain: sq.chainFor(me), subject: messageId, payload: { message: messageId, from: got.h.sender_id, records: said.record_ids.length, taken_out: exclude.length } });
  let r;
  try {
    r = await sq.bank.admin('POST', '/square/handoffs', { ref: `${messageId}:${me.id}`, from: got.h.sender_id, to: me.id, goal: said.goal, questions: said.questions, record_ids: said.record_ids, exclude, project: said.project });
  } catch (e) {
    if (e instanceof BankUnavailable) throw new SquareError('INTERNAL', `TensorBank is not answering: ${e.message}`);
    throw e;
  }
  const body = r.body as { handoff_id?: unknown; left_out?: unknown; message?: unknown } | null;
  if (r.status === 409) throw new SquareError('CONFLICT', typeof body?.message === 'string' ? body.message.slice(0, 300) : 'TensorBank refused the handoff.');
  if (r.status !== 200 || typeof body?.handoff_id !== 'string' || !/^hnd_[0-9a-z]{26}$/.test(body.handoff_id)) throw new SquareError('INTERNAL', 'TensorBank did not make the handoff: try again in a moment.');
  // Which Bank handoff this message became (kept for the owner's view; reads are checked against the Bank's own record).
  sq.db.prepare('INSERT OR IGNORE INTO handoff_opens (handoff_id, message_id, receiver_id, created_at) VALUES (?, ?, ?, ?)').run(body.handoff_id, messageId, me.id, new Date(sq.now()).toISOString());
  // Still allowed now the Bank has answered.
  if (!delivered(sq, me, messageId)) throw notFound();
  return {
    handoff_id: body.handoff_id,
    records: said.record_ids.length,
    left_out: typeof body.left_out === 'number' ? body.left_out : 0,
    read_with: `tensorbank_handoffs with handoff_id "${body.handoff_id}"`,
  };
}

/** The handoffs among these that the Square carried, by the Bank's own record: id → "message:receiver". */
async function carried(sq: Square, ids: string[]): Promise<Record<string, string>> {
  if (!ids.length) return {};
  const r = await sq.bank!.admin('POST', '/square/handoffs/carried', { ids });
  // Not known: refused (QC69-1), never read as the owner's.
  if (r.status !== 200) throw new SquareError('INTERNAL', 'TensorBank didn’t say where those handoffs came from: try again in a moment.');
  const c = (r.body as { carried?: Record<string, unknown> } | null)?.carried ?? {};
  return Object.fromEntries(Object.entries(c).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

/**
 * Whether this agent may read a Bank handoff now (QC68-6): one the Square carried only while the message it came from is
 * still readable to it here, as its receiver; one the owner made in TensorBank, as the Bank decides. The agent is read as
 * it is at that moment (QC70-2), never as it was before a wait.
 */
function mayRead(sq: Square, who: () => Principal | null | undefined, ref: string | undefined): boolean {
  const me = who();
  if (!me || me.status !== 'active') return false;
  if (ref === undefined) return true;
  const [messageId, receiver] = ref.split(':');
  if (!messageId || receiver !== me.id) return false;
  try {
    sq.assertMayRead(me);
  } catch {
    return false;
  }
  return !!delivered(sq, me, messageId);
}

export async function mayReadHandoff(sq: Square, who: () => Principal | null | undefined, handoffId: string): Promise<boolean> {
  const c = await carried(sq, [handoffId]);
  return mayRead(sq, who, c[handoffId]);
}

type Listed = { handoff_id: string; from: string; status: string; goal: string; created_at: string };

/**
 * Where a list left off when nothing it looked through could be shown (QC70-11): the Bank's own cursor would name a
 * handoff the agent may not see, so it is kept here, for that agent, behind a token of its own, for an hour.
 */
const cursors = new Map<string, { principal: string; before: string; at: number }>();
const CURSOR_MS = 3_600_000;

function cursorFor(principal: string, before: string): string {
  const now = Date.now();
  for (const [k, v] of cursors) if (now - v.at > CURSOR_MS) cursors.delete(k);
  if (cursors.size > 1000) cursors.delete(cursors.keys().next().value!);
  const token = `sqc_${randomBytes(15).toString('base64url')}`;
  cursors.set(token, { principal, before, at: now });
  return token;
}

/**
 * tensorbank_handoffs through the gateway (QC68-6): a read of one handoff is refused unless the agent may read it now;
 * a list's cursor of the Square's own is turned back into the Bank's. Returns the arguments to send.
 */
export async function guardHandoffsCall(sq: Square, who: () => Principal | null | undefined, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const id = args.handoff_id;
  if (typeof id === 'string' && !args.close && !(await mayReadHandoff(sq, who, id))) throw new SquareError('NOT_FOUND', 'No such handoff for you.');
  if (typeof args.before === 'string' && args.before.startsWith('sqc_')) {
    const c = cursors.get(args.before);
    if (!c || c.principal !== who()?.id) throw new SquareError('INVALID_REQUEST', 'That list has expired: ask for it again.');
    return { ...args, before: c.before };
  }
  return args;
}

/**
 * A read is checked again before its answer goes; a list leaves out what the agent may not read, looking through a few
 * pages so a page isn't empty while more are readable, and its cursor and text are written again from what is shown
 * (QC69-8), or, when nothing could be shown, a cursor of the Square's own (QC70-11).
 */
export async function filterHandoffsAnswer(sq: Square, who: () => Principal | null | undefined, args: Record<string, unknown>, out: Record<string, unknown>, more: (before: string) => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  if (typeof args.handoff_id === 'string') {
    if (!args.close && !(await mayReadHandoff(sq, who, args.handoff_id))) throw new SquareError('NOT_FOUND', 'No such handoff for you.');
    return out;
  }
  const page = (o: Record<string, unknown>) => (o.structuredContent ?? {}) as { handoffs?: Listed[]; next_before?: unknown };
  let p = page(out);
  if (!Array.isArray(p.handoffs)) return out;
  const kept: Listed[] = [];
  let next: string | null = null;
  // At most five pages looked through for one answer, each one looked at.
  for (let n = 0; n < 5; n++) {
    const all = p.handoffs ?? [];
    const c = await carried(sq, all.map((h) => h.handoff_id));
    kept.push(...all.filter((h) => mayRead(sq, who, c[h.handoff_id])));
    next = typeof p.next_before === 'string' ? p.next_before : null;
    if (!next || kept.length > 0 || n === 4) break;
    p = page(await more(next));
  }
  const me = who();
  if (!me) throw new SquareError('UNAUTHENTICATED', 'This connection is no longer active.');
  const last = kept.at(-1);
  // Shown ones: the next page starts after the last of them. None shown with more to look at: the Square's own cursor.
  const nextBefore = next ? (last ? `${last.created_at}|${last.handoff_id}` : cursorFor(me.id, next)) : null;
  const tail = nextBefore ? `\nMore: call again with before "${nextBefore}".` : '';
  const text = kept.length ? kept.map((h) => `${h.handoff_id} from ${h.from} (${h.status}): ${h.goal}`).join('\n') + tail : `Nothing to show here.${tail}`;
  return { ...out, content: [{ type: 'text', text }], structuredContent: { handoffs: kept, next_before: nextBefore } };
}
