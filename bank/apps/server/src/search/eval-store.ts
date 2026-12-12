import type { DB } from '../db/db.js';
import { newId } from '../util.js';
import type { EvalReport } from './eval.js';

// Search evaluation reports (search/eval.ts), kept for the admin GUI's search panel: the latest
// few, newest first. Reports hold only the fictional corpus's results and numbers.

export function saveEvalReport(db: DB, report: EvalReport): void {
  db.prepare('INSERT INTO search_evals (id, model, ran_at, report) VALUES (?, ?, ?, ?)').run(newId('sev'), report.model, report.ran_at, JSON.stringify(report));
  db.prepare('DELETE FROM search_evals WHERE id NOT IN (SELECT id FROM search_evals ORDER BY ran_at DESC LIMIT 10)').run();
}

export function latestEvalReport(db: DB): EvalReport | null {
  const row = db.prepare('SELECT report FROM search_evals ORDER BY ran_at DESC LIMIT 1').get() as { report: string } | undefined;
  return row ? (JSON.parse(row.report) as EvalReport) : null;
}
