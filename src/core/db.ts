// One SQLite file, one writer (this process). Built into Node 24: nothing to install.
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { sha } from './util.ts';

export type Row = Record<string, any>;
/** How a step is undone, for going back to a version that does not know it (src/ways.ts). It leaves the data as that version keeps it. `goes`: what that version has no place for, in plain lines, counted in this very data before anything is undone. */
// `changes`: what else is not the same afterwards, by table: `rows` that go (a condition), and `columns` that are written anew, in all rows or in `some` (a condition). The trial on a copy takes everything else that differs for a fault, so nothing is lost without somebody having said so here.
export interface Back { run: string | ((db: DatabaseSync) => void); goes?: (db: DatabaseSync) => Goes[]; changes?: Record<string, { rows?: string; columns?: string[]; some?: string }> }
/** One line of what goes. `which`: what kind it is and which things exactly, so that a yes is a yes to these and no others. */
export interface Goes { say: string; which: string }
/** Once released, `id` and `sql` never change. Every step after the first release has a way back (test/ways.test.ts). */
export type Migration = readonly [id: string, sql: string, back?: Back];
/** For `goes`: `sql` names each of the very rows that go. Nothing when there is none, and else how many of what. `byItself`: a list that agents write to all day. One more line in it is no other loss, and nobody could ever say yes if it were. */
export function counted(db: DatabaseSync, sql: string, one: string, many: string, byItself = false): Goes[] {
  const ids = db.prepare(sql).all().map((r) => String(Object.values(r)[0])).sort();
  return ids.length ? [{ say: ids.length === 1 ? one : many.replace('#', ids.length.toLocaleString('en-US')), which: `${many}|${byItself ? '' : sha(ids.join('\n'))}` }] : [];
}

export class Db {
  readonly raw: DatabaseSync;
  readonly file: string;
  private readonly cache = new Map<string, StatementSync>();
  /** How often each table was written to since this process opened the file. */
  private readonly wrote = new Map<string, number>();
  private readonly memo = new Map<string, { at: number; value: unknown }>();
  /** There was nothing in it yet when it was opened: somebody begins today. */
  fresh = false;
  private depth = 0;
  /** Told right before a row may be written (null), and right after with how many were (src/use.ts). */
  onWrite: ((rows: number | null) => void) | null = null;
  /** What was read inside a transaction that was then taken back is not true any more. */
  private undone = 0;

  constructor(file: string, migrations: readonly Migration[]) {
    this.file = file;
    this.raw = new DatabaseSync(file);
    this.raw.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON;');
    // The log beside the file grows to the size of the largest change there ever was. After that it goes back to this.
    this.raw.exec('PRAGMA journal_size_limit=1000000');
    try {
      this.bring(migrations);
    } catch (e) {
      this.raw.close(); // nobody else can: whoever asked for it never got it
      throw e;
    }
  }
  /** Takes the steps this data has not had yet. */
  private bring(migrations: readonly Migration[]): void {
    this.raw.exec('CREATE TABLE IF NOT EXISTS migrations(id TEXT PRIMARY KEY, at INTEGER NOT NULL) STRICT');
    const known = new Set(migrations.map((m) => m[0]));
    const done = new Set(this.all('SELECT id FROM migrations').map((r) => r.id as string));
    // A database written by a newer version is never opened by an older one.
    for (const id of done) if (!known.has(id)) throw new Error(`This data was written by a newer TensorSquare (${id}). Upgrade before opening it.`);
    this.fresh = !done.size;
    let ran = false;
    for (const [id, sql] of migrations) {
      if (done.has(id)) continue;
      ran = done.size > 0;
      this.tx(() => {
        this.raw.exec(sql);
        this.run('INSERT INTO migrations(id, at) VALUES(?, ?)', id, Date.now());
      });
    }
    // A step can leave much of the file empty. It is written again without that, once: SQLite does it in one piece, or not at all.
    if (ran && this.pragma('freelist_count') * 4 > this.pragma('page_count')) try {
      this.raw.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE)');
    } catch { /* No room for a second copy. Then the file keeps its empty pages, which is no reason not to start. */ }
  }
  private pragma(name: string): number {
    return Number(Object.values(this.raw.prepare(`PRAGMA ${name}`).get()!)[0]);
  }

  private stmt(sql: string): StatementSync {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.raw.prepare(sql);
      if (this.cache.size < 500) this.cache.set(sql, s);
    }
    return s;
  }
  all<T extends Row = Row>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.stmt(sql).all(...args) as T[];
  }
  get<T extends Row = Row>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.stmt(sql).get(...args) as T | undefined;
  }
  run(sql: string, ...args: SQLInputValue[]): { changes: number; lastInsertRowid: number } {
    const s = this.stmt(sql);
    this.onWrite?.(null);
    let r;
    try {
      r = s.run(...args);
    } catch (e) {
      this.onWrite?.(0);
      throw e;
    }
    this.onWrite?.(Number(r.changes));
    // One that found nothing to change changed nothing.
    if (r.changes) {
      const table = /^\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+(\w+)/i.exec(sql)?.[1] ?? '';
      this.wrote.set(table, (this.wrote.get(table) ?? 0) + 1);
    }
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }
  /** Nested calls join the outer transaction. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.raw.exec('BEGIN IMMEDIATE');
    this.depth++;
    try {
      const v = fn();
      if (v instanceof Promise) throw new Error('A transaction must not be asynchronous.');
      this.raw.exec('COMMIT');
      return v;
    } catch (e) {
      this.raw.exec('ROLLBACK');
      this.undone++;
      throw e;
    } finally {
      this.depth--;
    }
  }
  /** Goes up whenever one of these tables is written to. What was worked out from them stays true until it does, because this process is the only one that writes, and it writes with `run`.
   * A name that ends in _ stands for every table that begins like that. */
  writes(...tables: string[]): number {
    let n = this.undone;
    for (const [t, k] of this.wrote) if (tables.some((x) => (x.endsWith('_') ? t.startsWith(x) : t === x))) n += k;
    return n;
  }
  /** What `make` worked out from these tables, worked out again only after one of them was written to. Everybody gets the same thing, so nobody may change it: it is frozen. */
  kept<T>(name: string, tables: string[], make: () => T): T {
    const at = this.writes(...tables), had = this.memo.get(name);
    if (had?.at === at) return had.value as T;
    const value = frozen(make());
    this.memo.set(name, { at, value });
    return value;
  }
  dropKept(): void {
    this.memo.clear();
  }
  close(): void {
    this.cache.clear();
    this.raw.close();
  }
}

function frozen<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) frozen(x);
  }
  return v;
}
