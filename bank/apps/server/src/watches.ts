import { readFilter } from './agents.js';
import type { DB } from './db/db.js';
import { ownerAppReadSql } from './memory.js';
import type { Principal } from './principals.js';
import { findSecrets, safeErrorText } from './secrets.js';
import { searchRecords } from './search/search.js';
import { newId, nowIso, sha256hex } from './util.js';
import type { VectorIndex } from './vectors/index.js';
import { createWorkItem } from './work.js';

// Watched questions: the owner saves a question ("anything new about the Acme renewal?"); every hour
// TensorBank looks for source records added or changed since the last look that match it (by words
// and by meaning, as Ask does), keeps them as the watch's hits, and when there are new ones queues an
// Ask answer for ChatGPT ("what is new about …") written from just those records. Today shows each
// watch with its unseen hits and latest answer; apps and bots read them with tensorbank_watches
// (only hits they may read; bots, whose readers may be anyone, never see the questions).

export const WATCH_LIMITS = { max: 50, questionMax: 300, page: 200, answerInputs: 20, /** Records a watch keeps waiting for the meaning index. */ pendingMax: 5000 };

export interface WatchRow {
  id: string;
  question: string;
  project: string | null;
  active: 0 | 1;
  created_at: string;
  checked_at: string | null;
  seen_at: string | null;
  /** The highest hit seq the owner had when they last marked the watch seen (null before seq was kept). */
  seen_seq?: number | null;
}

export class WatchError extends Error {}

export function createWatch(db: DB, input: { question: string; project?: string | null | undefined }): WatchRow {
  const question = input.question.trim().replace(/\s+/g, ' ');
  if (question.length < 3 || question.length > WATCH_LIMITS.questionMax) throw new WatchError(`The question must be 3-${WATCH_LIMITS.questionMax} characters.`);
  if (findSecrets(`${question}\n${input.project ?? ''}`).length) throw new WatchError('The question appears to contain a credential; leave it out.');
  const n = (db.prepare('SELECT COUNT(*) AS n FROM watches WHERE active = 1').get() as { n: number }).n;
  if (n >= WATCH_LIMITS.max) throw new WatchError(`At most ${WATCH_LIMITS.max} watched questions; remove one first.`);
  const id = newId('wch');
  const now = nowIso();
  // Looked at from now on: what already exists is what Ask is for.
  db.prepare('INSERT INTO watches (id, question, project, active, created_at, checked_at, seen_at, seen_seq) VALUES (?, ?, ?, 1, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) FROM watch_hits))').run(
    id,
    question,
    input.project?.trim() || null,
    now,
    now,
    now,
  );
  return db.prepare('SELECT * FROM watches WHERE id = ?').get(id) as WatchRow;
}

/** Stops a watch: its answers still queued go with it (one transaction), so no worker writes, or is paid to write, them. */
export function removeWatch(db: DB, id: string): boolean {
  return db.transaction(() => {
    const removed = db.prepare('DELETE FROM watches WHERE id = ?').run(id).changes > 0;
    if (removed) db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'watch_stopped', updated_at = ? WHERE task = 'answer' AND status = 'pending' AND json_extract(params, '$.watch_id') = ?").run(nowIso(), id);
    return removed;
  })();
}

/**
 * Marks a watch's hits seen: exactly the hits the owner was shown (their seq numbers; others, older or newer, stay new),
 * or, without a list, every hit so far. A hit found again changed is new again.
 */
export function markWatchSeen(db: DB, id: string, seqs?: number[]): void {
  db.transaction(() => {
    if (seqs) {
      // Only those hits: the watch's own watermark (seen_seq, or seen_at for a watch last marked before seq) isn't moved,
      // or it would cover hits that weren't shown.
      db.prepare('UPDATE watch_hits SET acked = 1 WHERE watch_id = ? AND seq IN (SELECT value FROM json_each(?))').run(id, JSON.stringify(seqs.filter((n) => Number.isInteger(n)).slice(0, 500)));
    } else {
      db.prepare('UPDATE watches SET seen_at = ?, seen_seq = (SELECT COALESCE(MAX(seq), 0) FROM watch_hits WHERE watch_id = ?) WHERE id = ?').run(nowIso(), id, id);
    }
  })();
}

/**
 * Looks for new matches for every active watch, page by page through everything added or changed
 * since its last look (so the checkpoint never moves past a match not yet seen); a record matched
 * before counts again when its text changed. Queues an answer for those with new hits.
 */
export async function checkWatches(db: DB, vectors?: VectorIndex, now = new Date()): Promise<number> {
  const watches = db.prepare('SELECT * FROM watches WHERE active = 1 ORDER BY created_at').all() as WatchRow[];
  let queued = 0;
  for (const listed of watches) {
    // The meaning lookup first (it may take a while); the watch is then read again inside the write transaction, so one
    // stopped, removed or reworded meanwhile is left alone, and its checkpoint is the one it has now. One watch failing
    // never keeps the others from being looked at.
    try {
      // The question's embedding first (slow); the meaning lookup itself runs inside the write transaction below, with the
      // waiting list and the checkpoint, so a record indexed meanwhile is either among its results or still waiting.
      const two = vectors && typeof vectors.queryVector === 'function' && typeof vectors.nearestTo === 'function';
      const qv = two ? await vectors!.queryVector(listed.question) : null;
      const early = two ? undefined : await vectors?.nearest(listed.question);
      const at = now.toISOString();
      // Whether matches by meaning are looked for: off (turned off, or no index: keyword only), ready, or not yet (loading,
      // failed): then every record looked at may still match by meaning later.
      const state = vectors ? (typeof vectors.status === 'function' ? vectors.status().state : 'ready') : 'off';
      const meaning = state === 'off' ? 'off' : state === 'ready' ? 'ready' : 'waiting';
      // The whole scan, the hits and the checkpoint in one write transaction: no other process can change a record
      // between pages (shifting one past the offsets unseen) before the checkpoint moves past it.
      db.transaction(() => {
        const w = db.prepare('SELECT * FROM watches WHERE id = ? AND active = 1').get(listed.id) as WatchRow | undefined;
        if (!w || w.question !== listed.question) return;
        const since = w.checked_at ?? w.created_at;
        const semantic = two ? vectors!.nearestTo(qv) : early;
        // Records from earlier checks still waiting for the meaning index are looked at again with the window.
        const waiting = (db.prepare('SELECT record_id FROM watch_pending WHERE watch_id = ?').all(w.id) as { record_id: string }[]).map((p) => p.record_id);
        const base = ownerAppReadSql(); // the hits go to ChatGPT: the same rules as app reads
        const run = (anyTerm: boolean, offset: number) =>
          searchRecords(db, {
            q: w.question,
            project: w.project ?? undefined,
            lifecycle: 'active',
            excludeReview: ['rejected'],
            extraWhere: {
              sql: `${base.sql} AND r.kind = 'source' AND r.is_fixture = 0 AND (r.updated_at >= ? OR r.id IN (SELECT value FROM json_each(?)))`,
              args: [...base.args, since, JSON.stringify(waiting)],
            },
            semantic,
            anyTerm,
            limit: WATCH_LIMITS.page,
            offset,
          });
        const ids: string[] = [];
        let anyTerm = false;
        let first = run(false, 0);
        if (first.items.length === 0) {
          anyTerm = true;
          first = run(true, 0);
        }
        // Every match in the window, however many: the checkpoint below moves past all of them.
        for (let page = first, offset = 0; page.items.length; ) {
          ids.push(...page.items.map((h) => h.id));
          if (page.items.length < WATCH_LIMITS.page) break;
          offset += WATCH_LIMITS.page;
          page = run(anyTerm, offset);
        }
        // A hit is new, or its record's text (title or body) changed since it was found. The version is a hash, so
        // a deleted record's title never lingers in it.
        const text = db.prepare('SELECT title, body_sha256 FROM records WHERE id = ?');
        // From a counter that only grows: an AUTOINCREMENT row taken and dropped at once (SQLite keeps the highest number
        // in sqlite_sequence, so none is reused even when hits or watches are deleted, and the table stays empty).
        const takeSeq = db.prepare('INSERT INTO watch_seq DEFAULT VALUES');
        const dropSeq = db.prepare('DELETE FROM watch_seq WHERE n = ?');
        const nextSeq = () => {
          const n = Number(takeSeq.run().lastInsertRowid);
          dropSeq.run(n);
          return n;
        };
        const known = db.prepare('SELECT version FROM watch_hits WHERE watch_id = ? AND record_id = ?');
        const add = db.prepare(
          // seq orders hits as they are found (new or changed), so one found after the owner's last look always sorts after
          // it, even in the same millisecond (markWatchSeen keeps the highest seq seen).
          `INSERT INTO watch_hits (watch_id, record_id, found_at, version, seq) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (watch_id, record_id) DO UPDATE SET found_at = excluded.found_at, version = excluded.version, seq = excluded.seq, acked = 0`,
        );
        const fresh = [...new Set(ids)].filter((id) => {
          const r = text.get(id) as { title: string; body_sha256: string } | undefined;
          if (!r) return false;
          const version = sha256hex(`${r.body_sha256}\n${r.title}`);
          // An unchanged hit takes nothing (no number, no new date).
          if ((known.get(w.id, id) as { version: string | null } | undefined)?.version === version) return false;
          // Found when this commits (not when the scan began): a hit the owner hasn't seen is never dated before their last look.
          add.run(w.id, id, nowIso(), version, nextSeq());
          return true;
        });
        // Records looked at that may still match by meaning once their current text is in the meaning index (it isn't yet,
        // or the index isn't ready) are kept with the watch (watch_pending) and looked at again on every check until they
        // are, however long that takes. With meaning search turned off, nothing waits. The checkpoint moves to now, unless
        // more such records are waiting than the list holds: it then stops at the first one left out (oldest change first),
        // so that one and those after it are in the next check's window.
        db.prepare('DELETE FROM watch_pending WHERE watch_id = ?').run(w.id);
        let checkpoint = at;
        if (meaning !== 'off') {
          const wait = db
            .prepare(
              `SELECT r.id, r.updated_at FROM records r WHERE r.kind = 'source' AND r.lifecycle_state = 'active' AND r.is_fixture = 0 AND ${base.sql}
                 AND r.review_state <> 'rejected' AND (? IS NULL OR tb_fold(r.project) = tb_fold(?))
                 AND (r.updated_at >= ? OR r.id IN (SELECT value FROM json_each(?)))
                 AND (? <> 'ready' OR NOT EXISTS (SELECT 1 FROM search_docs d JOIN vector_state v ON v.record_id = d.record_id
                                                   WHERE d.record_id = r.id AND d.indexed_sha256 = r.body_sha256 AND v.indexed_at >= d.indexed_at))
               ORDER BY r.updated_at, r.id LIMIT ?`,
            )
            .all(...base.args, w.project ?? null, w.project ?? null, since, JSON.stringify(waiting), meaning, WATCH_LIMITS.pendingMax + 1) as { id: string; updated_at: string }[];
          const keep = db.prepare('INSERT OR IGNORE INTO watch_pending (watch_id, record_id) VALUES (?, ?)');
          for (const p of wait.slice(0, WATCH_LIMITS.pendingMax)) keep.run(w.id, p.id);
          const left = wait[WATCH_LIMITS.pendingMax];
          if (left) checkpoint = left.updated_at > since ? left.updated_at : since;
        }
        db.prepare('UPDATE watches SET checked_at = ? WHERE id = ?').run(checkpoint, w.id);
        if (fresh.length) {
          createWorkItem(db, 'answer', fresh.slice(0, WATCH_LIMITS.answerInputs), false, { question: `What is new about this? ${w.question}`, project: w.project, watch_id: w.id });
          queued++;
        }
      }).immediate();
    } catch (err) {
      // Bounded and credential-redacted, as the scheduler's own log line is (CQ354-1).
      console.error(JSON.stringify({ level: 'error', msg: 'watch check failed', watch: listed.id, error: safeErrorText(err) }));
    }
  }
  return queued;
}
export interface WatchView extends WatchRow {
  unseen: number;
  hits: { record_id: string; title: string; type: string; project: string | null; found_at: string; seq: number; seen: boolean }[];
  answer: { id: string; title: string; created_at: string } | null;
  pending_answer: boolean;
}

/** Watches with their recent hits and latest answer; with a principal, only hits it may read. */
export function listWatches(db: DB, principal?: Principal, opts: { since?: string | undefined; limit?: number | undefined } = {}): WatchView[] {
  // The owner's questions are for the owner's own apps: a bot (a ChatGPT dot included) never sees them.
  if (principal?.kind === 'agent') return [];
  // A connection disabled or removed (or a dot named through one) learns nothing, questions included.
  const inactive = (p: Principal): boolean => p.status !== 'active' || !!p.removed_at || (!!p.ceiling && inactive(p.ceiling));
  if (principal && inactive(principal)) return [];
  // Nor does one the owner limited (or a dot named through one): a question's text can't be checked against its limits
  // (it needs no hit to name what it is about), so none is shown, whatever its hits (work.ts carriesOwnerContext).
  const limited = (p: Principal): boolean => !!p.read_limits || (!!p.ceiling && limited(p.ceiling));
  if (principal && limited(principal)) return [];
  const watches = db.prepare('SELECT * FROM watches WHERE active = 1 ORDER BY created_at DESC').all() as WatchRow[];
  const f = principal ? readFilter(principal) : { sql: "r.lifecycle_state NOT IN ('deleted', 'deletion_pending')", args: [] };
  const hits = db.prepare(
    `SELECT h.record_id, r.title, r.type, r.project, h.found_at, h.seq, h.acked FROM watch_hits h JOIN records r ON r.id = h.record_id
     WHERE h.watch_id = ? AND h.found_at >= ? AND r.review_state <> 'rejected' AND ${f.sql}
     -- New hits first (newest first among them), then the rest: marking the listed ones seen reaches older new ones next.
     ORDER BY (h.acked = 0 AND (CASE WHEN ? IS NOT NULL THEN h.seq > ? ELSE h.found_at > ? END)) DESC, h.found_at DESC, r.updated_at DESC LIMIT ?`,
  );
  // New hits are counted over all of them (as the caller may read them), not only those listed.
  const unseenCount = db.prepare(
    `SELECT COUNT(*) AS n FROM watch_hits h JOIN records r ON r.id = h.record_id
     WHERE h.watch_id = ? AND h.found_at >= ? AND r.review_state <> 'rejected' AND ${f.sql}
       AND h.acked = 0 AND (CASE WHEN ? IS NOT NULL THEN h.seq > ? ELSE h.found_at > ? END)`,
  );
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 500));
  const answerOf = db.prepare(
    `SELECT r.id, r.title, r.created_at FROM work_items w JOIN records r ON r.id = w.result_record_id
     WHERE w.task = 'answer' AND w.status = 'done' AND json_extract(w.params, '$.watch_id') = ? AND r.review_state <> 'rejected' AND ${f.sql} ORDER BY w.completed_at DESC LIMIT 1`,
  );
  const pending = db.prepare("SELECT 1 FROM work_items WHERE task = 'answer' AND status = 'pending' AND json_extract(params, '$.watch_id') = ? LIMIT 1");
  return watches.map((w) => {
    const rows = hits.all(w.id, opts.since ?? '', ...f.args, w.seen_seq ?? null, w.seen_seq ?? null, w.seen_at ?? '', limit) as (Omit<WatchView['hits'][number], 'seen'> & { seq: number; acked: number })[];
    // Seen: found no later than the owner's last look, by order of finding (seq); a watch last looked at before seq was kept
    // goes by time.
    const seenAt = w.seen_at ?? '';
    const seen = (h: { found_at: string; seq: number; acked: number }) => h.acked === 1 || (w.seen_seq !== null && w.seen_seq !== undefined ? h.seq <= w.seen_seq : h.found_at <= seenAt);
    return {
      ...w,
      unseen: (unseenCount.get(w.id, opts.since ?? '', ...f.args, w.seen_seq ?? null, w.seen_seq ?? null, seenAt) as { n: number }).n,
      // seq is shown so the screen can mark seen exactly what it listed (markWatchSeen upToSeq).
      hits: rows.map(({ acked: _a, ...h }) => ({ ...h, seen: seen({ ...h, acked: _a }) })),
      answer: (answerOf.get(w.id, ...f.args) as WatchView['answer'] | undefined) ?? null,
      pending_answer: !!pending.get(w.id),
    };
  });
}
