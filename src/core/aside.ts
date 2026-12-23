// One long statement on a database file, in a thread of its own with a connection of its own, so that everybody else is answered meanwhile. A backup needs two: the copy, and the check of it.
import { DatabaseSync } from 'node:sqlite';

interface Job { aside: string; sql: string }

/** Only reads that database. What comes back are the rows. */
export function aside(file: string, sql: string): Promise<Record<string, unknown>[]> {
  const { Worker } = process.getBuiltinModule('node:worker_threads');
  return new Promise((ok, no) => {
    const w = new Worker(new URL(import.meta.url), { workerData: { aside: file, sql } satisfies Job, execArgv: ['--disable-warning=ExperimentalWarning'] });
    let rows: Record<string, unknown>[] | null = null;
    w.once('message', (r) => { rows = r; });
    w.once('error', no);
    // Only then has it let go of the file.
    w.once('exit', () => (rows ? ok(rows) : no(new Error('The thread ended before it was done.'))));
  });
}

const { isMainThread, parentPort, workerData } = process.getBuiltinModule('node:worker_threads'), job = workerData as Job | null;
if (!isMainThread && job?.aside) {
  const db = new DatabaseSync(job.aside, { readOnly: true, timeout: 10_000 });
  // It writes nothing but a copy that lives for a second, so nothing has to reach the disk.
  db.exec('PRAGMA synchronous=OFF');
  parentPort!.postMessage(db.prepare(job.sql).all().map((r) => ({ ...r })));
  db.close();
}
