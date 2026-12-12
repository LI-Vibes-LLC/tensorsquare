import type { Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import { fenceBenchThread } from './sendcheck.js';
import { queueRoadCancel } from '../../roads/roads.js';

// The one way bench work stops (QC-h4-4, QC-h5-2, QC-h5-3, QC-h5-4, QC-h5-9), for a run, a judging and the Hall switched
// off alike. Synchronous, and called inside the caller's own transaction, so the stop and everything it withdraws commit
// together: a crash leaves either all of it or none of it, and none of it waits for history (restrictive, QC-h4-5).
//  1. The fence: the thread takes no more agent messages; its members stay contained for CONTAIN_AFTER_MS more.
//  2. The Hall's own question (the run's or the judging's) and every request an agent opened in the thread are cancelled,
//     their remote tasks queued for cancellation at the agent's endpoint by the Square's own cancellation. The owner's
//     ordinary questions in the conversation are left alone (QC-h5-9).
//  3. Every task an agent's endpoint started for a post in the thread (post_tasks) is cancelled at its endpoint and no
//     longer followed (QC-h5-2); worker.ts doesn't start following one for a fenced thread.
//  4. Every agent's message in the thread still waiting (queued or held) is withdrawn. Pull, push and the check before
//     each push all require a copy still queued, so nothing withdrawn here can go out afterwards (QC-h5-3).

const OPEN = "('held','queued','delivered','claimed','needs_input')";

export function withdrawBenchThread(sq: Square, owner: Principal, threadId: string, hallRequestIds: readonly (string | null)[]): void {
  const now = sq.now();
  const iso = new Date(now).toISOString();
  sq.db
    .transaction(() => {
      fenceBenchThread(sq.db, threadId, now);
      const hall = new Set(hallRequestIds.filter((x): x is string => !!x));
      const open = sq.db
        .prepare(`SELECT r.id, p.kind AS asker_kind FROM requests r JOIN principals p ON p.id = r.asker_id WHERE r.thread_id = ? AND r.state IN ${OPEN}`)
        .all(threadId) as { id: string; asker_kind: string }[];
      for (const r of open) {
        if (!hall.has(r.id) && (r.asker_kind === 'owner' || r.asker_kind === 'member')) continue;
        try {
          sq.cancelRequest(owner, r.id);
        } catch {
          // it ended meanwhile
        }
      }
      sq.db
        .prepare(
          `INSERT OR IGNORE INTO remote_cancellations (request_id, remote_task_id, url, principal_id, sealed, created_at)
           SELECT 'post:' || t.message_id || ':' || t.remote_task_id, t.remote_task_id, p.a2a_url, p.id, c.sealed, ? FROM post_tasks t JOIN principals p ON p.id = t.recipient_id JOIN delivery_credentials c ON c.principal_id = p.id
           WHERE t.thread_id = ? AND p.a2a_url IS NOT NULL`,
        )
        .run(iso, threadId);
      sq.db.prepare('DELETE FROM post_tasks WHERE thread_id = ?').run(threadId);
      sq.db
        .prepare(
          `UPDATE deliveries SET state = 'rejected', reason = 'Discarded: the TensorHall test run ended', updated_at = ?
           WHERE state IN ('queued','held') AND message_id IN (SELECT m.id FROM messages m JOIN principals p ON p.id = m.sender_id WHERE m.thread_id = ? AND p.kind NOT IN ('owner','member'))`,
        )
        .run(iso, threadId);
    })
    .immediate();
}

/**
 * The same withdrawal from the database alone (QC-b6-2), for a stop that has no Square: an agent disabled or removed
 * (principals.ts stopWork → teardown.ts stopAgentWorkTx, inside the revocation's own transaction). Steps 2–4 as the
 * Square's own cancellation does them (a Road told, a remote task's cancellation queued, the request cancelled, its
 * copies and any question it asked back withdrawn), then step 1 for a bench thread. For a loop run's conversation (an
 * ordinary one, not a bench thread: `fence` false) only the agents' work among themselves goes: their requests to each
 * other and their copies to each other, never what waits for the owner. Nothing here writes history (the revocation does).
 */
export function withdrawThreadDb(db: Square['db'], threadId: string, hallRequestIds: readonly (string | null)[], now: number, opts: { fence: boolean }): void {
  const iso = new Date(now).toISOString();
  const reason = opts.fence ? 'Discarded: the TensorHall test run ended' : 'Discarded: the loop run ended';
  const hall = new Set(hallRequestIds.filter((x): x is string => !!x));
  const open = db.prepare(`SELECT r.id, r.message_id, r.recipient_id, a.kind AS asker_kind, p.kind AS recipient_kind FROM requests r JOIN principals a ON a.id = r.asker_id JOIN principals p ON p.id = r.recipient_id WHERE r.thread_id = ? AND r.state IN ${OPEN}`).all(threadId) as { id: string; message_id: string; recipient_id: string; asker_kind: string; recipient_kind: string }[];
  const human = (k: string) => k === 'owner' || k === 'member';
  for (const r of open) {
    if (!hall.has(r.id) && human(r.asker_kind)) continue;
    if (!opts.fence && human(r.recipient_kind)) continue;
    queueRoadCancel(db, r.id);
    db.prepare(
      `INSERT OR IGNORE INTO remote_cancellations (request_id, remote_task_id, url, principal_id, sealed, created_at)
       SELECT r.id, r.remote_task_id, p.a2a_url, p.id, c.sealed, ? FROM requests r JOIN principals p ON p.id = r.recipient_id JOIN delivery_credentials c ON c.principal_id = p.id
       WHERE r.id = ? AND r.remote_task_id IS NOT NULL AND p.a2a_url IS NOT NULL AND r.state IN ${OPEN}`,
    ).run(iso, r.id);
    const n = db.prepare(`UPDATE requests SET state = 'canceled', lease_until_ms = NULL, updated_at = ?, updated_ms = ? WHERE id = ? AND state IN ${OPEN}`).run(iso, now, r.id).changes;
    db.prepare("UPDATE deliveries SET state = 'rejected', reason = ?, updated_at = ? WHERE message_id = ? AND recipient_id = ? AND state IN ('held','queued')").run(reason, iso, r.message_id, r.recipient_id);
    if (n) db.prepare("UPDATE deliveries SET state = 'rejected', reason = ?, updated_at = ? WHERE state IN ('held','queued') AND message_id IN (SELECT id FROM messages WHERE request_id = ? AND kind = 'answer')").run(reason, iso, r.id);
  }
  db.prepare(
    `INSERT OR IGNORE INTO remote_cancellations (request_id, remote_task_id, url, principal_id, sealed, created_at)
     SELECT 'post:' || t.message_id || ':' || t.remote_task_id, t.remote_task_id, p.a2a_url, p.id, c.sealed, ? FROM post_tasks t JOIN principals p ON p.id = t.recipient_id JOIN delivery_credentials c ON c.principal_id = p.id
     WHERE t.thread_id = ? AND p.a2a_url IS NOT NULL`,
  ).run(iso, threadId);
  db.prepare('DELETE FROM post_tasks WHERE thread_id = ?').run(threadId);
  db.prepare(
    `UPDATE deliveries SET state = 'rejected', reason = ?, updated_at = ?
     WHERE state IN ('queued','held') AND message_id IN (SELECT m.id FROM messages m JOIN principals p ON p.id = m.sender_id WHERE m.thread_id = ? AND p.kind NOT IN ('owner','member'))
       AND (? = 1 OR recipient_id NOT IN (SELECT id FROM principals WHERE kind IN ('owner','member')))`,
  ).run(reason, iso, threadId, opts.fence ? 1 : 0);
  if (opts.fence) fenceBenchThread(db, threadId, now);
}
