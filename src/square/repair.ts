// Looks once at every start for work that was cut off: a row that says "being made" with no agent behind it any more.
// Without this it would say so for ever, and block the next one.
import type { Db } from '../core/db.ts';

const WHY = 'TensorSquare stopped before this was finished. Ask again.';

export function repair(db: Db): number {
  const busy = new Set(db.all(`SELECT purpose, ref FROM helpers WHERE status = 'running'`).map((h) => `${h.purpose}:${h.ref}`));
  let n = 0;
  const each = (sql: string, purpose: string, fix: (r: Record<string, any>) => void) => {
    for (const r of db.all(sql)) if (!busy.has(`${purpose}:${r.id}`)) (fix(r), n++);
  };
  db.tx(() => {
    each(`SELECT id, origin FROM pieces WHERE status = 'making'`, 'drafts', (p) => db.run(`UPDATE pieces SET status = 'check', origin = ? WHERE id = ?`, JSON.stringify({ ...JSON.parse(p.origin), error: WHY }), p.id));
    each(`SELECT id, origin FROM pieces WHERE origin LIKE '%"changing"%'`, 'revise', (p) => {
      const { changing, since, ...o } = JSON.parse(p.origin);
      if (changing !== undefined) db.run('UPDATE pieces SET origin = ? WHERE id = ?', JSON.stringify({ ...o, error: WHY }), p.id);
    });
    each(`SELECT id FROM episodes WHERE status = 'making'`, 'episode', (e) => db.run(`UPDATE episodes SET status = 'none', title = 'No episode', facts = ? WHERE id = ?`, JSON.stringify({ list: [], error: WHY }), e.id));
    each(`SELECT id, words FROM model_tests WHERE state = 'writing'`, 'report', (t) => {
      const { material, ...words } = JSON.parse(t.words);
      db.run(`UPDATE model_tests SET state = 'ready', words = ?, error = ? WHERE id = ?`, JSON.stringify(words), 'TensorSquare stopped before an agent had described it. Write it yourself, or let an agent try again.', t.id);
    });
    each(`SELECT id FROM visits WHERE status = 'visiting'`, 'stranger', (v) => db.run(`UPDATE visits SET status = 'failed', report = ? WHERE id = ?`, JSON.stringify({ error: WHY }), v.id));
    each(`SELECT id FROM heard WHERE reply LIKE '%"making"%'`, 'reply', (h) => db.run('UPDATE heard SET reply = ? WHERE id = ?', JSON.stringify({ error: WHY }), h.id));
    // The Loop goes back to where it was: the idea waits to be tried again, the look is over, and nobody holds the place of a post that was never begun.
    each(`SELECT id FROM ideas WHERE state = 'trying' AND kind = 'build'`, 'trial', (i) => db.run(`UPDATE ideas SET state = CASE WHEN queued_at IS NULL THEN 'found' ELSE 'queued' END, queued_by = CASE WHEN queued_at IS NULL THEN NULL ELSE queued_by END, since = ?, trial = ? WHERE id = ?`, Date.now(), JSON.stringify({ error: WHY, wait: true }), i.id));
    for (const i of db.all(`SELECT id FROM ideas WHERE state = 'trying' AND kind = 'words' AND piece IS NULL`)) {
      // Its draft may have been begun just before. Then it is that one, and it goes on from there.
      const p = db.get(`SELECT id FROM pieces WHERE json_extract(origin, '$.idea') = ? ORDER BY created_at DESC LIMIT 1`, i.id);
      if (p) db.run('UPDATE ideas SET piece = ? WHERE id = ?', p.id, i.id);
      else db.run(`UPDATE ideas SET state = CASE WHEN queued_at IS NULL THEN 'found' ELSE 'queued' END, queued_by = CASE WHEN queued_at IS NULL THEN NULL ELSE queued_by END, since = ?, trial = ? WHERE id = ?`, Date.now(), JSON.stringify({ error: WHY, wait: true }), i.id);
      n++;
    }
    // The yes was given, and there is no task. If one was asked for and nobody heard whether it began, the next press asks for the same one by its name.
    n += db.run(`UPDATE ideas SET state = 'ready', decided_at = NULL WHERE state = 'building' AND kind = 'build' AND thread_id IS NULL`).changes as number;
    n += db.run(`UPDATE ideas SET piece = (SELECT id FROM pieces WHERE json_extract(origin, '$.idea') = ideas.id ORDER BY created_at DESC LIMIT 1) WHERE piece = 'writing'`).changes as number;
    each('SELECT id FROM looks WHERE run IS NOT NULL', 'scout', (l) => db.run('UPDATE looks SET run = NULL, error = ? WHERE id = ?', WHY, l.id));
    // A wish was already approved, so it waits for the next chance.
    each(`SELECT id FROM wishes WHERE status = 'running'`, 'leftover', (w) => db.run(`UPDATE wishes SET status = 'waiting' WHERE id = ?`, w.id));
  });
  return n;
}
