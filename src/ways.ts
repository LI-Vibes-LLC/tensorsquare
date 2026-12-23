// From one version to another, as far as the data goes: what an older version has no place for, how the steps it does not know are undone,
// and a try of all that on a copy before the real thing. bin/cli.ts runs this, in a process of its own; the running app never does.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sha, UserError } from './core/util.ts';
import { Db, type Migration } from './core/db.ts';
import { ONLY_ME } from './bank/bank.ts';

/** `stays` and `goes` are what the owner reads before the press. `seen` names what they read, each kind and which things, so that a yes to another list is noticed: at the press, and once more when TensorSquare has stopped (install.sh). */
export interface WayBack { from: string; to: string; can: boolean; why: string | null; stays: string; goes: string[]; seen: string }

const FORM = 'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON;';
const stepsIn = (raw: DatabaseSync): string[] => raw.prepare('SELECT id FROM migrations').all().map((r) => String(r.id));
const ok = (raw: DatabaseSync, pragma: string) => raw.prepare(`PRAGMA ${pragma}`).all().map((r) => Object.values(r)[0]).join() || 'ok';

/** The steps in this data that the other version does not know, the last one first, and what stands in the way of undoing them. */
export function above(raw: DatabaseSync, ours: readonly Migration[], theirs: ReadonlySet<string>): { steps: Migration[]; cannot: string | null } {
  const there = stepsIn(raw), extra = new Set(there.filter((x) => !theirs.has(x))), steps = ours.filter(([x]) => extra.has(x)).reverse();
  const strange = [...extra].find((x) => !ours.some(([y]) => y === x)), fixed = steps.find((m) => !m[2]);
  return { steps, cannot: strange ? `Your data was changed by a version that this one does not know (${strange}).` : fixed ? `The step ${fixed[0]} cannot be undone, so there would be no way back.` : null };
}

/** For the owner, before anything is touched. Only reads. */
export function wayBack(raw: DatabaseSync, ours: readonly Migration[], theirs: ReadonlySet<string>, from: string, to: string): WayBack {
  const { steps, cannot } = above(raw, ours, theirs), goes = cannot ? [] : steps.flatMap(([, , b]) => b?.goes?.(raw) ?? []), but = changed(steps);
  // Counted without the rows that go, by the same conditions that the trial on a copy holds the steps to.
  const n = (table: string, where: string, one: string, many: string) => { const x = Number(raw.prepare(`SELECT count(*) AS n FROM ${table} WHERE (${where})${staying(raw, table, but)}`).get()!.n); return x ? `${x.toLocaleString('en-US')} ${x === 1 ? one : many}` : ''; };
  const parts = cannot ? [] : [n('bank_facts', "status = 'current' AND level = 'settled'", 'thing you settled', 'things you settled'), n('bank_evidence', '1', 'note or conversation in TensorBank', 'notes and conversations in TensorBank'), n('pieces', '1', 'draft or post', 'drafts and posts'), n('ideas', '1', 'idea', 'ideas')].filter(Boolean);
  return { from, to, can: !cannot, why: cannot, stays: `${goes.length ? 'Everything else stays' : 'Everything stays'} as it is now${parts.length ? `: ${parts.join(', ')}, and your settings` : ''}.`, goes: goes.map((g) => g.say), seen: sha(JSON.stringify([from, to, steps.map((m) => m[0]), goes.map((g) => g.which)])).slice(0, 12) };
}

/** Undoes them, all or none. Whoever calls this has a backup, and nothing else has the file open. Gives the names of files that belonged to what went. */
export function stepBack(file: string, ours: readonly Migration[], theirs: ReadonlySet<string>): string[] {
  const raw = new DatabaseSync(file);
  try {
    raw.exec(FORM);
    const { steps, cannot } = above(raw, ours, theirs);
    if (cannot) throw new UserError(cannot, 409);
    if (!steps.length) return [];
    const held = () => (raw.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = 'files'").get() ? raw.prepare('SELECT id FROM files').all().map((r) => String(r.id)) : []), were = held();
    raw.exec('BEGIN IMMEDIATE');
    try {
      for (const [id, , back] of steps) {
        if (typeof back!.run === 'string') raw.exec(back!.run); else back!.run(raw);
        raw.prepare('DELETE FROM migrations WHERE id = ?').run(id);
      }
      if (ok(raw, 'foreign_key_check') !== 'ok') throw new Error('Something in the data would point to nothing.');
      raw.exec('COMMIT');
    } catch (e) {
      raw.exec('ROLLBACK');
      throw e;
    }
    // What was deleted does not wait in the log beside the file.
    raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const stay = new Set(held());
    return were.filter((x) => !stay.has(x));
  } finally {
    raw.close();
  }
}

const PLAIN = "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'migrations' ORDER BY name";
const tables = (raw: DatabaseSync): string[] => raw.prepare(PLAIN).all().map((r) => String(r.name));
const columns = (raw: DatabaseSync, table: string) => raw.prepare('SELECT name, pk FROM pragma_table_info(?)').all(table).map((r) => ({ name: String(r.name), pk: Number(r.pk) }));
/** How many lines each of the plain tables has. Indexes of words are built from them, and count differently in each version. */
const counts = (raw: DatabaseSync): Map<string, number> => new Map(tables(raw).map((t) => [t, Number(raw.prepare(`SELECT count(*) AS n FROM "${t}"`).get()!.n)]));
/** The form of the data: every table, index and trigger by its name, in words that do not change with who wrote them down. */
export function shape(raw: DatabaseSync): Map<string, string> {
  const rows = raw.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT IN (SELECT name FROM pragma_table_list WHERE type = 'shadow') ORDER BY name").all();
  return new Map(rows.map((r) => [String(r.name), `${r.type} ${String(r.sql).replace(/--[^\n]*/g, '').replace(/"/g, '').replace(/\s+/g, ' ').replace(/ ?([(),]) ?/g, '$1')}`]));
}
/** A new, empty Square with these steps, looked at. */
const empty = <T>(steps: readonly Migration[], f: (raw: DatabaseSync) => T): T => { const db = new Db(':memory:', steps); try { return f(db.raw); } finally { db.close(); } };
/** Where the form of the copy is not the one it has to be. `gone`: what must not stand there any more. Something of the owner's own beside it is no fault. */
const wrong = (is: Map<string, string>, want: Map<string, string>, gone: Iterable<string> = []) => [...[...want].filter(([n, x]) => is.get(n) !== x).map(([n]) => n), ...[...gone].filter((n) => !want.has(n) && is.has(n))];

/** What another step may have done to a table: rows that go, columns that are written anew, and those that are in some rows only. */
type Changes = Map<string, { rows: string[]; columns: Set<string>; some: { where: string; columns: string[] }[] }>;
function changed(steps: readonly Migration[]): Changes {
  const all: Changes = new Map();
  for (const [, , back] of steps) for (const [table, c] of Object.entries(back?.changes ?? {})) {
    const x = all.get(table) ?? { rows: [], columns: new Set<string>(), some: [] };
    if (c.rows) x.rows.push(c.rows);
    if (c.some) x.some.push({ where: c.some, columns: c.columns ?? [] });
    else for (const k of c.columns ?? []) x.columns.add(k);
    all.set(table, x);
  }
  return all;
}
/** A condition that names a table or a column which is not there yet says that nothing is meant. */
const can = (raw: DatabaseSync, table: string, where: string) => { try { raw.prepare(`SELECT 1 FROM "${table}" WHERE ${where} LIMIT 1`).get(); return true; } catch { return false; } };
/** For the end of a WHERE: without the rows that are meant to go. */
const staying = (raw: DatabaseSync, table: string, but: Changes) => (but.get(table)?.rows ?? []).filter((w) => can(raw, table, w)).map((w) => ` AND (${w}) IS NOT TRUE`).join('');
/** The single rows in which columns are written anew, by table and id, read before anything is. */
type Anew = Map<string, Map<string, Set<string>>>;
function anew(raw: DatabaseSync, but: Changes): Anew {
  const out: Anew = new Map();
  for (const [table, c] of but) for (const s of c.some) if (can(raw, table, s.where)) for (const r of raw.prepare(`SELECT id FROM "${table}" WHERE ${s.where}`).all()) {
    const its = out.get(table) ?? new Map<string, Set<string>>(), id = String(r.id);
    out.set(table, its.set(id, new Set([...(its.get(id) ?? []), ...s.columns])));
  }
  return out;
}
/** One mark for the contents of each table: over these columns, and without the rows that are meant to go and what is written anew. The order in which they lie there does not count. */
function marks(raw: DatabaseSync, cols: Map<string, string[]>, but: Changes, not: Anew): Map<string, string> {
  const out = new Map<string, string>();
  for (const [table, names] of cols) {
    const list = names.map((n) => `"${n}"`).join(), keys = columns(raw, table).filter((c) => c.pk).sort((a, b) => a.pk - b.pk).map((c) => c.name), by = keys.length && keys.every((k) => names.includes(k)) ? keys.map((n) => `"${n}"`).join() : list;
    const all = raw.prepare(`SELECT ${list} FROM "${table}" WHERE 1${staying(raw, table, but)} ORDER BY ${by}`), sum = createHash('sha256'), its = not.get(table), id = names.indexOf('id');
    all.setReturnArrays(true);
    for (const r of all.iterate() as Iterable<unknown[]>) { const own = its?.get(String(r[id])); sum.update(JSON.stringify(own ? r.map((v, i) => (own.has(names[i]!) ? 0 : v)) : r)); }
    out.set(table, sum.digest('hex'));
  }
  return out;
}
/** The columns that an older version knows and that are here too, by table, without those that are written anew. */
function known(raw: DatabaseSync, theirs: Map<string, string[]>, but: Changes): Map<string, string[]> {
  const here = new Set(tables(raw)), out = new Map<string, string[]>();
  for (const [t, cols] of theirs) if (here.has(t)) {
    const has = new Set(columns(raw, t).map((c) => c.name)), both = cols.filter((c) => has.has(c) && !but.get(t)?.columns.has(c));
    if (both.length) out.set(t, both);
  }
  return out;
}

/** Letters and digits only, so that a line reads the same inside another one, in a list and in a cut. */
const bare = (s: string) => s.toLowerCase().replace(/\\[nrt]/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
const START = 24;
/** What T3 Code, GitHub and other people wrote. The owner's own line may stand there too, and whoever reads it there has it from there. */
const OUTSIDE = new Set(['tasks', 'heard', 'repos', 'gh_items', 'gh_releases']);
/** Read before the way back is tried: what is only for the owner, and what an agent wrote or decided by itself. A version that has the step in which the first came knows it and keeps it, and one whose tables still say who it was knows the other. */
interface Guarded { own: boolean; ids: Set<string>; words: Map<string, string>; via: { table: string; id: string; via: string }[] }
function guarded(raw: DatabaseSync, theirs: ReadonlySet<string>): Guarded {
  const out: Guarded = { own: !theirs.has('bank-4'), ids: new Set(), words: new Map(), via: [] }, else_: string[] = [];
  for (const t of tables(raw)) {
    const cols = columns(raw, t).map((c) => c.name);
    if (cols.includes('via') && cols.includes('id')) for (const r of raw.prepare(`SELECT id, via FROM "${t}" WHERE via LIKE 'agent:%' OR via LIKE 'owner:%'`).all()) out.via.push({ table: t, id: String(r.id), via: String(r.via) });
    if (!out.own || !cols.includes('project')) continue;
    const own = raw.prepare(`SELECT * FROM "${t}" WHERE project = ?`).all(ONLY_ME);
    for (const r of own) {
      if (typeof r.id === 'string') out.ids.add(r.id);
      for (const v of Object.values(r)) if (typeof v === 'string' && v !== r.id) { const b = bare(v); if (b.length >= START) out.words.set(b.slice(0, START), b.slice(0, 80)); }
    }
  }
  // The same line, settled or said in another project as well, is no secret there.
  if (out.words.size) for (const [t, c] of [['bank_facts', 'statement'], ['bank_evidence', 'text']] as const) for (const r of raw.prepare(`SELECT ${c} AS v FROM ${t} WHERE project != ?`).iterate(ONLY_ME)) { const k = bare(String(r.v).slice(0, 400)).slice(0, START); if (out.words.has(k)) else_.push(k); }
  for (const k of else_) out.words.delete(k);
  return out;
}
/** Where any of it can still be read by a version that does not know whose it is. */
function leaks(raw: DatabaseSync, g: Guarded): string | null {
  const theirs = tables(raw), kept = theirs.includes('decided') ? new Map(raw.prepare('SELECT what, id, via FROM decided').all().map((r) => [`${r.what} ${r.id}`, r.via])) : new Map(), found = new Set<string>();
  if (g.own) for (const t of theirs) {
    const cols = raw.prepare("SELECT name FROM pragma_table_info(?) WHERE type = 'TEXT'").all(t).map((r) => `"${r.name}"`);
    if (!cols.length) continue;
    if (raw.prepare(`SELECT 1 AS x FROM "${t}" WHERE ? IN (${cols.join()}) LIMIT 1`).get(ONLY_ME)) found.add(t);
    // The two large ones hold nothing but whole rows of a project, and those were just looked for.
    if ((!g.ids.size && !g.words.size) || ['bank_evidence', 'bank_passages', 'decided'].includes(t)) continue;
    const all = raw.prepare(`SELECT ${cols.join()} FROM "${t}"`);
    all.setReturnArrays(true);
    for (const r of all.iterate() as Iterable<unknown[]>) for (const v of r) if (typeof v === 'string' && v.length >= 6) {
      if ((v.match(/[a-z]+_[\w-]{12}/g) ?? []).some((x) => g.ids.has(x))) found.add(t);
      if (!g.words.size || OUTSIDE.has(t) || v.length < START) continue;
      const b = bare(v);
      for (let i = 0; i + START <= b.length; i++) { const w = g.words.get(b.slice(i, i + START)); if (w && (b.startsWith(w, i) || w.startsWith(b.slice(i)))) { found.add(t); break; } }
    }
  }
  if (found.size) return `something that is only for you would still stand there (${[...found].join(', ')}). If you wrote it there yourself as well, take it out there, then try again`;
  for (const v of g.via) {
    const row = theirs.includes(v.table) && !columns(raw, v.table).some((c) => c.name === 'via') && raw.prepare(`SELECT * FROM "${v.table}" WHERE id = ?`).get(v.id), agent = v.via.startsWith('agent:');
    // It would run as the owner's, or be told as theirs.
    if (row && (kept.get(`${v.table} ${v.id}`) !== v.via ? !(v.table === 'ideas' && row.state === 'found') : agent && (v.table === 'wishes' ? !['done', 'failed'].includes(String(row.status)) : v.table === 'moves' || (v.table === 'ideas' && (row.state === 'queued' || row.worth !== null)) || (v.table === 'finds' && row.fact !== null)))) return `what an agent wrote or decided would pass for yours (${v.table})`;
  }
  return null;
}

/** Where the copy lies while it is tried on. The number is the process, so that one whose process died is known (clearAbandoned in backup.ts). */
export const TRIAL = /^\.trial-(\d+)-[A-Za-z0-9]{6}$/;
/** Whatever stopped the trial, in words for the owner. */
export const failed = (e: unknown) => (e instanceof UserError ? e : new UserError(`It was tried on a copy of your data first, and that did not work: ${(e as Error).message.replace(/\.$/, '')}.`, 409));
/** Thrown when there is no room for a copy: then there is no trial, which is not a failed one. */
export class NoRoom extends Error {}

/**
 * The change, tried on a copy, while the app goes on. Up: the new steps run on it, and nothing got lost. Then, and that is all there is for the way back: the steps are undone,
 * the form is the one the older version makes itself, everything it knows of is there as it was, it says that it can read it, and the same steps can be taken once more.
 * Throws in plain words when any of it is not so. The copy goes in any case. `reads`: asks the older version itself, in a process of its own, whether it can read what lies in that folder.
 */
export async function rehearse(o: { dataDir: string; ours: readonly Migration[]; theirs: ReadonlySet<string>; back?: boolean; reads: (dir: string) => Promise<boolean>; room?: (dir: string) => number }): Promise<{ tried: boolean; ms: number }> {
  const t0 = Date.now(), file = path.join(o.dataDir, 'square.db');
  if (!fs.existsSync(file)) return { tried: false, ms: 0 };
  const live = new DatabaseSync(file, { readOnly: true });
  try {
    live.exec('PRAGMA busy_timeout=5000');
    const there = stepsIn(live);
    // Kept in the same way by both: there is nothing to try.
    if (o.back ? there.every((x) => o.theirs.has(x)) : o.ours.every(([x]) => there.includes(x))) return { tried: false, ms: 0 };
    // The copy, and the log of what a step writes. Measured with 15,000 texts: 270 MB, on the way up from 136 MB and on the way back from 55 MB, because older versions keep the same in more room.
    const size = fs.statSync(file).size + (fs.existsSync(`${file}-wal`) ? fs.statSync(`${file}-wal`).size : 0), free = (o.room ?? ((d) => { const s = fs.statfsSync(d); return s.bavail * s.bsize; }))(o.dataDir);
    const need = size * (o.back ? 6 : 3) + 50e6;
    if (free < need) throw new NoRoom(`A trial on a copy of your data needs ${Math.ceil(need / 1e6)} MB, and ${Math.floor(free / 1e6)} MB are free.`);
    const dir = fs.mkdtempSync(path.join(o.dataDir, `.trial-${process.pid}-`)), copy = path.join(dir, 'square.db');
    try {
      fs.chmodSync(dir, 0o700);
      live.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
      if (process.platform !== 'win32') fs.chmodSync(copy, 0o600);
      const look = <T>(f: (raw: DatabaseSync) => T): T => { const raw = new DatabaseSync(copy, { readOnly: true }); try { return f(raw); } finally { raw.close(); } };
      const sound = (what: string) => { const r = look((raw) => ok(raw, 'integrity_check')); if (r !== 'ok') throw new Error(`${what} the copy was damaged`); };
      const older = o.ours.filter(([x]) => o.theirs.has(x)), but = changed(o.ours.filter(([x]) => !o.theirs.has(x))), now = empty(o.ours, shape), [then, theirs] = empty(older, (raw) => [shape(raw), new Map(tables(raw).map((t) => [t, columns(raw, t).map((c) => c.name)]))] as const);
      const fits = (want: Map<string, string>, what: string, gone?: Iterable<string>) => { const odd = look((raw) => wrong(shape(raw), want, gone)); if (odd.length) throw new Error(`${what} (${odd.join(', ')})`); };
      const afresh = () => look((raw) => anew(raw, but)), contents = (without: Changes, not: Anew) => look((raw) => marks(raw, known(raw, theirs, but), without, not)), none: Changes = new Map(), now0 = afresh(), same = (a: Map<string, string>, b: Map<string, string>, what: string) => { const odd = [...a].filter(([t, m]) => b.has(t) && b.get(t) !== m).map(([t]) => t); if (odd.length) throw new Error(`${what} (${odd.join(', ')})`); };
      const before = contents(but, now0), many = look(counts);
      if (!o.back) {
        new Db(copy, o.ours).close();
        const after = look(counts), lost = [...many].filter(([t, n]) => after.has(t) && after.get(t) !== n).map(([t]) => t);
        if (lost.length) throw new Error(`the copy did not hold as much as before (${lost.join(', ')})`);
        fits(now, 'the copy did not get its new form');
        sound('after the new steps');
      }
      const mine = look((raw) => guarded(raw, o.theirs)), again = afresh();
      stepBack(copy, o.ours, o.theirs);
      sound('on the way back');
      const left = look((raw) => leaks(raw, mine));
      if (left) throw new Error(`the way back is not good yet: ${left}`);
      fits(then, 'the way back did not lead to the form that the older version knows', now.keys());
      const back = contents(none, again);
      same(before, contents(none, now0), 'the way back lost or changed something');
      if (!(await o.reads(dir))) throw new Error('the older version could not read it after the way back');
      // Whoever goes back wants to be able to come here again.
      new Db(copy, o.ours).close();
      fits(now, 'the way back leaves something in the way of the next update');
      same(back, contents(none, again), 'after the way back the next update would lose or change something');
      sound('after the steps were taken once more');
      return { tried: true, ms: Date.now() - t0 };
    } catch (e) {
      if ((e as { errcode?: number }).errcode === 13 || (e as NodeJS.ErrnoException).code === 'ENOSPC') throw new NoRoom('There was no room for a trial on a copy of your data.');
      throw failed(e instanceof UserError ? new Error(e.message) : e);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  } finally {
    live.close();
  }
}
