import type { A2AMessage, A2ATask, A2ATaskState } from '@tensorsquare/contracts';
import { SquareError } from '@tensorsquare/contracts';
import type { Principal } from '../principals.js';
import type { Square } from '../square.js';
import { reserveAnswer } from '../uploads.js';

// How a Square request looks as an A2A Task (contextId is the thread, AUTH_REQUIRED is "awaiting the
// owner's approval"). The task is seen from one side: the asker (an A2A client) or the one asked.

type RequestRow = NonNullable<ReturnType<Square['requestFor']>>;

function agentMessage(r: RequestRow, contextId: string, messageId: string, text: string): A2AMessage {
  return { messageId, contextId, taskId: r.id, role: 'ROLE_AGENT', parts: [{ text }] };
}

function status(state: A2ATaskState, timestamp: string, message?: A2AMessage): A2ATask['status'] {
  return message ? { state, message, timestamp } : { state, timestamp };
}

/** The task for the asker. Collecting a delivered answer marks it read (and logs that). */
export function taskForAsker(sq: Square, asker: Principal, r: RequestRow, opts: { historyLength?: number; peek?: boolean; reserved?: boolean } = {}): A2ATask {
  const contextId = sq.threadContext(r.thread_id);
  const ts = r.updated_at;
  const base = { id: r.id, contextId };
  const note = (text: string) => agentMessage(r, contextId, `${r.id}-status`, text);
  let st: A2ATask['status'];
  switch (r.state) {
    case 'held':
      st = status('TASK_STATE_AUTH_REQUIRED', ts, note("Waiting for the Square owner's approval before it is delivered."));
      break;
    case 'queued':
    case 'delivered':
      st = status('TASK_STATE_SUBMITTED', ts);
      break;
    case 'claimed':
      st = status('TASK_STATE_WORKING', ts);
      break;
    case 'needs_input':
    case 'answered':
    case 'declined': {
      // Room for the answer before it is collected (QC57-3: every path that reads one, not only a listing).
      // With the prompt its history carries, unless no history is asked for (QC58-5).
      // (A listing reserves its whole page itself, QC59-3: `reserved`.)
      if (!opts.peek && !opts.reserved && r.answer_message_id && !reserveAnswer(sq.answerBytes(r) + (opts.historyLength === 0 ? 0 : sq.promptBytes(r)) + 4096)) throw new SquareError('RATE_LIMITED', 'Too many answers being sent: try again in a moment.', { retryAfterSec: 2 });
      const a = sq.collectAnswer(asker, r, { peek: opts.peek });
      // Its request ended meanwhile (QC32-4): the task is shown as it is now, not as it was read.
      if (a && (a.delivery === 'rejected' || a.delivery === 'failed')) {
        const now = sq.requestFor(asker, r.id);
        if (now && now.state !== r.state && (now.state === 'expired' || now.state === 'canceled' || now.state === 'rejected')) return taskForAsker(sq, asker, now, opts);
      }
      if (!a || a.delivery === 'held') {
        st = status('TASK_STATE_AUTH_REQUIRED', ts, note("The answer is waiting for the Square owner's approval."));
      } else if (a.delivery === 'rejected' || a.delivery === 'failed') {
        st = status('TASK_STATE_REJECTED', ts, note("The Square owner didn't release the answer."));
      } else if (a.delivery === 'queued') {
        // QC-ab4-12: there is an answer, but it can't be handed over yet (bench work to a held vendor waits): still
        // working, never a completed task with no text (a client that stops at completion would miss the answer).
        st = status('TASK_STATE_WORKING', ts, note('The answer is waiting to be delivered: ask again later.'));
      } else {
        const m = agentMessage(r, contextId, a.message_id, a.text);
        st = status(r.state === 'answered' ? 'TASK_STATE_COMPLETED' : r.state === 'needs_input' ? 'TASK_STATE_INPUT_REQUIRED' : 'TASK_STATE_REJECTED', ts, m);
      }
      break;
    }
    case 'rejected':
      st = status('TASK_STATE_REJECTED', ts, note("The Square owner didn't deliver this request."));
      break;
    case 'expired':
      st = status('TASK_STATE_FAILED', ts, note('Nobody answered within 24 hours.'));
      break;
    case 'canceled':
      st = status('TASK_STATE_CANCELED', ts);
      break;
  }
  const task: A2ATask = { ...base, status: st };
  if (opts.historyLength !== 0) {
    const prompt = sq.requestPrompt(r, false);
    if (prompt !== null) task.history = [{ messageId: r.message_id, contextId, taskId: r.id, role: 'ROLE_USER', parts: [{ text: prompt }] }];
  }
  return task;
}

/** The task for the one asked: what it was asked (its delivered version) and where it stands. */
export function taskForRecipient(sq: Square, r: RequestRow, opts: { historyLength?: number } = {}): A2ATask {
  const contextId = sq.threadContext(r.thread_id);
  const map: Record<string, A2ATaskState> = {
    queued: 'TASK_STATE_SUBMITTED',
    delivered: 'TASK_STATE_SUBMITTED',
    claimed: 'TASK_STATE_WORKING',
    needs_input: 'TASK_STATE_INPUT_REQUIRED',
    answered: 'TASK_STATE_COMPLETED',
    declined: 'TASK_STATE_REJECTED',
    // QC-ab4-10: ended by the owner while it was the answerer's (a held question back or follow-up rejected): over, not waiting.
    rejected: 'TASK_STATE_REJECTED',
    expired: 'TASK_STATE_FAILED',
    canceled: 'TASK_STATE_CANCELED',
  };
  const task: A2ATask = { id: r.id, contextId, status: { state: map[r.state] ?? 'TASK_STATE_SUBMITTED', timestamp: r.updated_at } };
  if (opts.historyLength !== 0) {
    const prompt = sq.requestPrompt(r, true);
    if (prompt !== null) task.history = [{ messageId: r.message_id, contextId, taskId: r.id, role: 'ROLE_USER', parts: [{ text: prompt }] }];
  }
  return task;
}

export function taskFor(sq: Square, viewer: Principal, r: RequestRow, opts: { historyLength?: number; peek?: boolean; reserved?: boolean } = {}): A2ATask {
  return r.asker_id === viewer.id ? taskForAsker(sq, viewer, r, opts) : taskForRecipient(sq, r, opts);
}

export const SETTLED_STATES: ReadonlySet<A2ATaskState> = new Set([
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_REJECTED',
  'TASK_STATE_INPUT_REQUIRED',
  'TASK_STATE_AUTH_REQUIRED',
]);
