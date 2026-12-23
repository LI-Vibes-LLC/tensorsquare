// Everything about T3 Code: which machines, what is moving, what is waiting for the owner, and starting work.
// T3 stays the one that runs agents. This file only asks, tells and remembers what it last saw.
import type { Db, Row } from './core/db.ts';
import type { Bus } from './core/types.ts';
import { id, sha, str, UserError } from './core/util.ts';
import { projectKey } from './core/project.ts';
import { beginSignIn, finishSignIn, RESTARTED, T3Client, T3Error, type SignIn } from './t3client.ts';
import type { BankApi } from './bankapi.ts';
import { lastQuestion } from './square/asks.ts';
import { tried } from './square/tried.ts';
import type { Secrets } from './secrets.ts';
import type { SettingsStore } from './settings.ts';

export const MOVING = ['preparing', 'queued', 'starting', 'running'];
const OPEN = `status IN ('${[...MOVING, 'waiting'].join("','")}')`, MOVES = `${OPEN} AND status != 'waiting'`;
const DONE = ['completed', 'idle'];
const UNREAD = `helper = 0 AND status IN ('${DONE.join("','")}') AND project NOT LIKE 'unlisted~%' AND updated_at > ? AND read_at < updated_at`;
const UNDO_MS = 4000;
const PURPOSES = ['drafts', 'reply', 'episode', 'stranger', 'leftover', 'revise', 'scout', 'trial', 'report', 'guess'] as const;
export type Purpose = (typeof PURPOSES)[number];
/** Minutes a helper may take. Trying something takes longer than writing something. */
const LONGEST: Partial<Record<Purpose, number>> = { trial: 60 };
/** A project a helper works in, always in a copy of its own. */
export interface Place { machine: string; t3Project: string }

/** canAct: false when the owner chose to let this app only look. Not there: connected before this was kept. */
interface Conn { id: string; base: string; token: string; expiresAt: number; canAct?: boolean }
export interface Ask { id: string; header?: string; question: string; options: { label: string; description?: string }[]; multiSelect: boolean }
export interface Line { who: 'you' | 'agent' | 'app'; text: string; at: number; position: number; /** The owner's own part, when the rest was quoted or written by this app. */ own?: string }
/** A project T3 Code has not named to us yet. Never General: that would put private work where every connection can read it. */
const UNLISTED = 'unlisted~', UNSURE = 'T3 Code did not say whether it began. It looks again every minute.';
const DAY = 86_400_000, SCRATCH = 'message-square-dashed';
/** An answer that holds from now on: question and answer in one line, as TensorBank takes it. Null when the two do not fit whole. */
const LONG = 2, asDecision = (question: string, said: string): string | null => ((s) => (s.length > 1000 ? null : s))(`${question.trim()} ${/[.!?]$/.test(said) ? said : `${said}.`}`), subjectOf = (question: string) => (question.length > 160 ? `${question.slice(0, 159).trimEnd()}…` : question);
/** What a helper's title and first line carry in T3 Code, so that it is known as ours by any copy of this database. */
const CONTEST = /\(TensorSquare model test ([\w-]{6})\)\s*$/, MARK = /\(TensorSquare helper ([\w-]{6})\)\s*$/, HEAD = /^\s*\[TensorSquare helper ([\w-]{6,})\]/;

export class T3Hub {
  private readonly db: Db;
  private readonly bus: Bus;
  private readonly bank: BankApi & { epoch(): number };
  private readonly secrets: Secrets;
  private readonly settings: SettingsStore;
  private readonly clients = new Map<string, T3Client>();
  private readonly signIns = new Map<string, { s: SignIn; at: number }>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly handlers = new Map<Purpose, (ref: string, out: any, error: string | null) => void>();
  private projectsAt = 0;
  /** Projects asked about since the last full list and still unknown, so each is asked about once a minute at most. */
  private readonly unknown = new Set<string>();
  /** Where a long walk back through finished tasks got to, per machine. */
  private readonly walks = new Map<string, { cursor: number; top: number }>();
  /** Machines whose tasks of the last day are all known since this app started, our own helpers among them. No helper starts before. */
  private readonly looked = new Set<string>();
  /** Tasks without a project whose first line was read, to see whether they are ours. */
  private readonly peeked = new Set<string>();
  private busy: Promise<void> | null = null;
  private loop: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  /** When something last changed in T3 Code, or was asked of it here. */
  private stirred = Date.now();
  /** When the next look is due. */
  private due = 0;
  private eyes = 0;
  /** Set by the server: how many screens are open. */
  get watchers(): number {
    return this.eyes;
  }
  set watchers(n: number) {
    this.eyes = n;
    this.sooner();
  }

  constructor(d: { db: Db; bus: Bus; bank: BankApi & { epoch(): number }; secrets: Secrets; settings: SettingsStore }) {
    this.db = d.db;
    this.bus = d.bus;
    this.bank = d.bank;
    this.secrets = d.secrets;
    this.settings = d.settings;
    // An answer that was waiting to go when the app stopped was not sent. Say so, and let the owner press again.
    this.db.run(`UPDATE questions SET state = 'open', send_at = NULL, note = 'Not sent. TensorSquare restarted.' WHERE state = 'sending'`);
    this.unsigned();
  }

  // ---- connecting ----
  /** A restored backup names machines this copy has no sign-in for. They do not work until the owner connects them again, and neither does what is linked through them. */
  private unsigned(): void {
    const have = new Set(this.conns().map((c) => c.id));
    for (const m of this.db.all('SELECT id, via, status FROM machines')) if (!have.has(m.via ?? m.id) && m.status !== 'signin') this.db.run(`UPDATE machines SET status = 'signin', last_error = 'Sign in again.' WHERE id = ?`, m.id);
  }
  private conns(): Conn[] {
    return this.secrets.get<Conn[]>('t3') ?? [];
  }
  private client(c: Conn): T3Client {
    let k = this.clients.get(c.id);
    if (!k) this.clients.set(c.id, (k = new T3Client(c.base, c.token)));
    return k;
  }
  async connect(base: unknown, redirectUri: string): Promise<{ url: string }> {
    const s = await beginSignIn(str(base, 'Address', 300), redirectUri).catch(plain);
    for (const [k, v] of this.signIns) if (Date.now() - v.at > 10 * 60_000) this.signIns.delete(k);
    if (this.signIns.size > 20) throw new UserError('Too many sign-ins at once. Wait a few minutes.');
    this.signIns.set(s.state, { s, at: Date.now() });
    return { url: s.authorizeUrl };
  }
  async finish(state: string, code: string): Promise<{ label: string; canAct: boolean }> {
    const p = this.signIns.get(state);
    this.signIns.delete(state);
    if (!p || Date.now() - p.at > 10 * 60_000) throw new UserError('That sign-in ran out. Connect again.');
    const { token, expiresAt, canAct } = await finishSignIn(p.s, code).catch(plain);
    const env = await new T3Client(p.s.base, token).tool('t3_environment_read').catch(plain);
    const mid = str(env.environmentId, 'Machine id', 200), label = str(env.label ?? 'T3 Code', 'Machine name', 80);
    this.secrets.set('t3', [...this.conns().filter((c) => c.id !== mid), { id: mid, base: p.s.base, token, expiresAt, canAct }]);
    this.clients.delete(mid);
    this.db.run(`INSERT INTO machines(id, label, via, base, status, last_ok) VALUES(?, ?, NULL, ?, 'ok', ?) ON CONFLICT(id) DO UPDATE SET label = excluded.label, via = NULL, base = excluded.base, status = 'ok', last_ok = excluded.last_ok, last_error = NULL`, mid, label, p.s.base, Date.now());
    this.projectsAt = 0;
    void this.sync();
    return { label, canAct };
  }
  disconnect(machine: string): void {
    this.secrets.set('t3', this.conns().filter((c) => c.id !== machine));
    this.clients.delete(machine);
    this.db.tx(() => {
      for (const m of this.db.all('SELECT id FROM machines WHERE id = ? OR via = ?', machine, machine)) this.gone(m.id);
    });
    this.bus.emit('make');
  }
  /** A machine we can no longer see. Its questions come back by themselves if it does, because T3 Code still lists them. */
  private gone(machine: string): void {
    this.db.run('DELETE FROM machines WHERE id = ?', machine);
    this.db.run('DELETE FROM tasks WHERE machine = ?', machine);
    // Its tasks are read again from the same day if it comes back.
    this.mark(`t3seen:${machine}`, null);
    this.walks.delete(machine);
    this.looked.delete(machine);
    for (const q of this.db.all(`SELECT id FROM questions WHERE machine = ? AND state = 'sending'`, machine)) {
      clearTimeout(this.timers.get(q.id));
      this.timers.delete(q.id);
    }
    this.db.run(`UPDATE questions SET state = 'gone', send_at = NULL WHERE machine = ? AND state IN ('open','later','unsure','sending')`, machine);
    this.onFate();
    for (const h of this.db.all(`SELECT * FROM helpers WHERE machine = ? AND status = 'running'`, machine)) this.settleHelper(h, null, 'You disconnected the machine it ran on. It may still be running there. Look in T3 Code.');
  }
  private mark(k: string, v: number | null): void {
    if (v !== null && this.marked(k) === v) return;
    if (v === null) this.db.run('DELETE FROM settings WHERE key = ?', `mark:${k}`);
    else this.db.run('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', `mark:${k}`, JSON.stringify(String(v)));
  }
  private marked(k: string): number | null {
    const r = this.db.get('SELECT value FROM settings WHERE key = ?', `mark:${k}`);
    return r ? Number(JSON.parse(r.value)) : null;
  }
  /** Finished tasks count from here: seven days before this machine was first connected. It never moves, so nothing is missed after a long time away. */
  private from(machine: string): number {
    const had = this.marked(`t3from:${machine}`);
    if (had !== null) return had;
    const at = Date.now() - 7 * DAY;
    this.mark(`t3from:${machine}`, at);
    return at;
  }
  /** The project a task belongs to. One T3 Code has not named gets a key of its own. */
  projectOf(machine: string, threadId: string): string {
    const key = this.db.get('SELECT project FROM tasks WHERE machine = ? AND thread_id = ?', machine, threadId)?.project ?? `${UNLISTED}${sha(`${machine}/${threadId}`).slice(0, 8)}`;
    if (key.startsWith(UNLISTED)) this.bank.ensureProject({ key, name: 'A project T3 Code has not named' });
    return key;
  }
  machines(): Row[] {
    const exp = new Map(this.conns().map((c) => [c.id, c.expiresAt])), can = new Map(this.conns().map((c) => [c.id, c.canAct]));
    return this.db.all('SELECT id, label, via, base, status, last_ok, last_error FROM machines ORDER BY via IS NOT NULL, label').map((m) => ({ ...m, expires_at: exp.get(m.id) ?? null, signedIn: exp.has(m.via ?? m.id) && m.status !== 'signin', canAct: can.get(m.via ?? m.id) ?? null }));
  }

  // ---- looking ----
  start(): void {
    this.running = true;
    void this.sync().finally(() => this.next());
  }
  /** How long until the next look. Often while work is going on or has just been, with a screen open more often. When nothing has moved for a while and nobody looks, up to five minutes: whoever opens a screen sees a fresh look at once. */
  pace(now = Date.now()): number {
    const quiet = now - this.stirred, busy = this.walks.size > 0 || !!this.db.get(`SELECT 1 x WHERE EXISTS (SELECT 1 FROM tasks WHERE ${MOVES}) OR EXISTS (SELECT 1 FROM helpers WHERE status = 'running') OR EXISTS (SELECT 1 FROM questions WHERE state IN ('sending','unsure'))`) || this.unread() > 0;
    if (this.eyes > 0) return busy || quiet < 120_000 ? 4000 : 10_000;
    return busy ? 30_000 : Math.max(30_000, Math.min(300_000, quiet / 2));
  }
  private next(): void {
    if (this.stopped || !this.running) return;
    if (this.loop) clearTimeout(this.loop);
    const wait = this.pace();
    this.due = Date.now() + wait;
    this.loop = setTimeout(() => void this.sync(false).finally(() => this.next()), wait);
    this.loop.unref();
  }
  /** The next look comes earlier, when there is a reason for it. */
  private sooner(): void {
    if (this.running && !this.busy && this.due > Date.now() + this.pace()) this.next();
  }
  /** Something was asked of T3 Code. What comes of it is worth looking for. */
  private stir(): void {
    this.stirred = Date.now();
    this.sooner();
  }
  stop(): void {
    this.stopped = true;
    if (this.loop) clearTimeout(this.loop);
    for (const t of this.timers.values()) clearTimeout(t);
  }
  /** Work that nobody waits for. When the app stops under it, it ends without a word. Any other fault goes to the log, and never takes the app down. */
  aside(work: Promise<unknown>): void {
    void work.catch((e: Error) => { if (!this.stopped) console.error(`In the background: ${e.stack ?? e.message}`); });
  }
  /** One look. `whole`: whoever asks for one gets everything looked at. The clock's own looks may stop at a list that is the same as before. */
  sync(whole = true): Promise<void> {
    if (this.busy && whole && !this.whole) return this.busy.then(() => this.sync());
    if (!this.busy) this.whole = whole;
    this.busy ??= this.syncAll().catch(() => undefined).finally(() => (this.busy = null));
    return this.busy;
  }
  private whole = true;
  private async syncAll(): Promise<void> {
    const wantProjects = Date.now() - this.projectsAt > 60_000;
    for (const c of this.conns()) {
      const k = this.client(c);
      try {
        const look = () => this.look(k, c.id, undefined, wantProjects);
        // After a restart T3 Code does not know us from before. The next question opens a new talk, so it is asked at once and not at the next round.
        await look().catch((e: Error) => { if (e.message !== RESTARTED) throw e; return look(); });
        this.seen(c.id, 'ok', null);
      } catch (e) {
        const err = e as T3Error;
        this.seen(c.id, err.kind === 'signin' ? 'signin' : 'offline', err.message);
        for (const m of this.db.all(`SELECT id FROM machines WHERE via = ?`, c.id)) this.seen(m.id, 'offline', 'The machine it is linked through did not answer.');
        continue;
      }
      if (wantProjects) await this.links(k, c.id);
      for (const m of this.db.all(`SELECT id FROM machines WHERE via = ? AND status != 'off'`, c.id)) {
        try {
          await this.look(k, m.id, m.id, wantProjects);
          this.seen(m.id, 'ok', null);
        } catch (e) {
          this.seen(m.id, 'offline', (e as Error).message);
        }
      }
    }
    if (wantProjects) {
      this.projectsAt = Date.now();
      this.unknown.clear();
    }
    await this.collectHelpers();
    for (const fn of this.afters) await fn();
  }
  /** Asked after every look at T3 Code, when its lists are read. */
  onLook(fn: () => Promise<void>): void {
    this.afters.push(fn);
  }
  private readonly afters: (() => Promise<void>)[] = [];
  /** A task that was asked for and never confirmed, by its title, its project and the time. `mark` stands in its first message, for one that was renamed. `over`: T3 Code was looked through well after it was asked, or has been away for a day, so nothing more will turn up. */
  async lostTask(o: { machine: string; t3Project: string | null; title: string; mark: string; at: number }): Promise<{ thread_id: string | null; over: boolean }> {
    const m = this.db.get('SELECT status, last_ok FROM machines WHERE id = ?', o.machine), over = !m || (m.status === 'ok' && this.looked.has(o.machine) && m.last_ok > o.at + 120_000) || Date.now() - o.at > DAY;
    const all = this.db.all('SELECT thread_id, title FROM tasks WHERE machine = ? AND t3_project IS ? AND helper = 0 AND created_at >= ? AND thread_id NOT IN (SELECT thread_id FROM ideas WHERE thread_id IS NOT NULL) ORDER BY created_at', o.machine, o.t3Project, o.at - 60_000), title = this.bank.redact(o.title).text.slice(0, 200);
    const same = all.find((t) => t.title === title);
    if (same) return { thread_id: same.thread_id, over };
    if (over) for (const t of all.slice(0, 5)) if ((await this.conversation(o.machine, t.thread_id, 40).catch(() => [])).some((l) => l.text.includes(o.mark))) return { thread_id: t.thread_id, over };
    return { thread_id: null, over };
  }
  /** A helper this app started, now or before a restore, and maybe under another copy of its database. Its mark in T3 Code says so: in the title, or in the first line when the title was changed. */
  private ours(machine: string, t: any): boolean {
    const code = MARK.exec(String(t.title ?? ''))?.[1];
    if (code) this.count(machine, t.threadId, code, Date.parse(t.createdAt) || Date.now());
    return !!code;
  }
  /** It counts for its day once, however it was recognised, and its words are ours, not memory. */
  private count(machine: string, threadId: string, code: string, at: number): void {
    // One we started, and never heard back about. Here it is.
    this.db.run(`UPDATE helpers SET thread_id = ?, error = NULL WHERE substr(id, -6) = ? AND machine = ? AND thread_id IS NULL AND status = 'running'`, threadId, code, machine);
    if (at > Date.now() - 2 * DAY && !this.db.get('SELECT 1 x FROM helpers WHERE substr(id, -6) = ? OR thread_id = ?', code, threadId))
      this.db.run(`INSERT OR IGNORE INTO helpers(id, purpose, machine, thread_id, status, started_at, finished_at) VALUES(?, 'seen', ?, ?, 'done', ?, ?)`, `seen_${code}`, machine, threadId, at, Date.now());
    if (this.db.run('UPDATE tasks SET helper = 1 WHERE machine = ? AND thread_id = ? AND helper = 0', machine, threadId).changes) this.unask(machine, threadId);
  }
  /** What a helper asks is put together from the material it was given, so it is answered in T3 Code and never becomes a question or a memory here. */
  private unask(machine: string, threadId: string): void {
    if (this.db.run(`UPDATE questions SET asked = '[]', answer = NULL, state = 'gone', send_at = NULL, note = 'A helper asked this. Answer it in T3 Code.' WHERE machine = ? AND thread_id = ? AND state != 'answered'`, machine, threadId).changes) this.bus.emit('make');
  }
  /** Tasks of the last day without a project, whoever started them, are looked at once: a helper keeps its first line when its title is changed. True when none is left. */
  private async peek(k: T3Client, machine: string, env: object): Promise<boolean> {
    const left = this.db.all(`SELECT thread_id, created_at, updated_at FROM tasks t WHERE machine = ? AND helper = 0 AND (project = 'general' OR project LIKE '${UNLISTED}%') AND COALESCE(created_at, updated_at) > ? AND NOT EXISTS (SELECT 1 FROM typed y WHERE y.machine = t.machine AND y.thread_id = t.thread_id)`, machine, Date.now() - 2 * DAY).filter((t) => !this.peeked.has(`${machine}/${t.thread_id}`));
    for (let i = 0; i < Math.min(left.length, 60); i += 6) await Promise.all(left.slice(i, i + 6).map(async (t) => {
      const r = await k.tool('t3_thread_read', { ...env, threadId: t.thread_id, afterPosition: -1, limit: 3, maxCharsPerItem: 200 }).catch((e: unknown) => {
        if ((e as T3Error).kind !== 'refused') throw e;
        return null;
      });
      const id = HEAD.exec(String((r?.items ?? []).find((m: any) => m.type === 'user_message' && m.createdBy !== 'user')?.text ?? ''))?.[1];
      if (id) this.count(machine, t.thread_id, id.slice(-6), t.created_at ?? t.updated_at);
      this.peeked.add(`${machine}/${t.thread_id}`);
    }));
    return left.length <= 60;
  }
  private seen(machine: string, status: string, error: string | null): void {
    const row = this.db.get('SELECT status, last_error, last_ok FROM machines WHERE id = ?', machine), was = row?.status;
    // That it answered again a few seconds later is not worth a write to the disk. Once a minute is.
    if (was === status && row!.last_error === (error?.slice(0, 300) ?? null) && (status !== 'ok' || Date.now() - row!.last_ok < 60_000)) return;
    if (was !== status) this.stirred = Date.now();
    this.db.run('UPDATE machines SET status = ?, last_error = ?, last_ok = CASE WHEN ? = \'ok\' THEN ? ELSE last_ok END WHERE id = ?', status, error?.slice(0, 300) ?? null, status, Date.now(), machine);
    if (was !== status) this.bus.emit('make');
  }
  private async links(k: T3Client, via: string): Promise<void> {
    const r = await k.tool('t3_environment_links').catch(() => null);
    if (!r) return;
    const own = new Set(this.conns().map((c) => c.id));
    const found = (r.links ?? []).filter((l: any) => typeof l.environmentId === 'string' && !own.has(l.environmentId));
    this.db.tx(() => {
      for (const l of found) this.db.run(`INSERT INTO machines(id, label, via, status) VALUES(?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET label = excluded.label, via = excluded.via, status = CASE WHEN excluded.status = 'offline' THEN 'offline' ELSE machines.status END`,
        l.environmentId, String(l.label ?? 'Linked machine').slice(0, 80), via, l.status === 'reachable' ? 'ok' : 'offline');
      const keep = new Set(found.map((l: any) => l.environmentId));
      for (const m of this.db.all('SELECT id FROM machines WHERE via = ?', via)) if (!keep.has(m.id)) this.gone(m.id);
    });
  }

  private async look(k: T3Client, machine: string, environmentId: string | undefined, wantProjects: boolean): Promise<void> {
    const env = environmentId ? { environmentId } : {};
    if (wantProjects) await this.listProjects(k, machine, env);
    const now = new Map<string, any>(), recent = await this.walk(k, machine, env);
    // The same tasks in the same state as at the last look: there is nothing to ask about. Once a minute everything is asked, whatever the list says.
    if (!this.whole && !wantProjects && recent.reached && this.looked.has(machine) && this.same(machine, recent.threads)) return;
    for (const t of recent.threads) if (t?.threadId) now.set(t.threadId, t);
    const open = this.db.all(`SELECT thread_id FROM tasks WHERE machine = ? AND ${OPEN}`, machine);
    // Whatever begins, ends or waits comes to the top of that list. So the list of all that is open is asked for only when it can say more: once a minute, or when something open is not among the newest.
    if (this.whole || wantProjects || !recent.reached || open.some((t) => !now.has(t.thread_id))) {
      const active = await k.tool('t3_thread_list', { ...env, allProjects: true, limit: 100, statuses: [...MOVING, 'waiting'] });
      for (const t of active.threads ?? []) if (t?.threadId) now.set(t.threadId, t);
    }
    // A task we believed was moving, now in neither list, has finished or gone. Ask about it by name.
    for (const t of open) {
      if (now.has(t.thread_id)) continue;
      const r = await k.tool('t3_thread_read', { ...env, threadId: t.thread_id, limit: 1 }).catch((e: T3Error) => {
        if (e.kind !== 'refused') throw e;
        return null;
      });
      if (r?.thread) now.set(t.thread_id, r.thread);
      else this.db.run('DELETE FROM tasks WHERE machine = ? AND thread_id = ?', machine, t.thread_id);
    }
    // A project made since the last list. Its work is not filed anywhere before we know its name.
    const named = () => new Map(this.db.all(`SELECT key, value FROM settings WHERE key LIKE ?`, `t3p:${machine}:%`).map((r) => [r.key.slice(`t3p:${machine}:`.length), JSON.parse(r.value)])), known = named();
    const fresh = [...now.values()].filter((t) => t.projectId && !known.has(t.projectId) && !this.unknown.has(`${machine}/${t.projectId}`));
    if (fresh.length && !wantProjects) await this.listProjects(k, machine, env);
    for (const t of fresh) this.unknown.add(`${machine}/${t.projectId}`);
    let changed = false, moved = false;
    this.db.tx(() => {
      const map = named();
      for (const t of now.values()) {
        const was = this.db.get('SELECT status, waiting, updated_at, settled, helper, project, title, link FROM tasks WHERE machine = ? AND thread_id = ?', machine, t.threadId), link = this.link(machine, t.threadId, t.link);
        // Known work without a project has one in T3 Code too, called "No project".
        const project = map.get(t.projectId)?.key ?? was?.project ?? `${UNLISTED}${sha(`${machine}/${t.projectId ?? t.threadId}`).slice(0, 8)}`;
        const updated = Date.parse(t.updatedAt) || Date.now(), waiting = t.waitingForInput || t.pendingRequestCount ? 1 : 0, status = String(t.status);
        if (was && was.status === status && was.waiting === waiting && was.updated_at === updated && was.settled === Number(t.settled) && was.project === project && was.link === link) continue;
        changed = true;
        const go = CONTEST.exec(String(t.title ?? ''))?.[1];
        // One of ours whose answer got lost. Here it is.
        if (go) this.db.run('UPDATE model_goes SET thread = ? WHERE substr(id, -6) = ? AND machine = ? AND thread IS NULL', t.threadId, go, machine);
        // An agent that splits up its work has a thread in T3 Code for each helper. They are part of its task and no tasks of the owner, and T3 Code does not list them by themselves either.
        const native = t.relationshipToParent === 'subagent' && t.creationSource === 'provider';
        const helper = this.ours(machine, t) || go || native ? 1 : was?.helper ?? (this.db.get('SELECT 1 x FROM helpers WHERE thread_id = ?', t.threadId) ? 1 : 0);
        // A title that held forgotten words does not come back from T3 Code's own copy, nor under another task.
        const title = this.bank.isErased({ source: 'thread', ref: `title:${machine}/${t.threadId}`, text: String(t.title ?? ''), project }) ? 'A task' : this.bank.redact(String(t.title ?? 'Untitled')).text.slice(0, 200);
        // An agent at work writes all the time. That alone changes nothing but when that was.
        moved ||= !was || was.status !== status || was.waiting !== waiting || was.settled !== Number(!!t.settled) || was.project !== project || was.title !== title || was.helper !== helper;
        this.db.run(`INSERT INTO tasks(machine, thread_id, t3_project, project, title, status, waiting, agent, model, link, settled, helper, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(machine, thread_id) DO UPDATE SET t3_project=excluded.t3_project, project=excluded.project, title=excluded.title, status=excluded.status, waiting=excluded.waiting, agent=excluded.agent, model=excluded.model, link=excluded.link, settled=excluded.settled, helper=max(tasks.helper, excluded.helper), updated_at=excluded.updated_at`,
          machine, t.threadId, t.projectId ?? null, project, title, status, waiting, agentName(t.providerInstanceId), t.model ?? null, link, Number(!!t.settled), helper, Date.parse(t.createdAt) || null, updated);
      }
      if (recent.reached) this.mark(`t3seen:${machine}`, recent.top);
    });
    // Ours are known before anyone's question is taken in, and before anything new may start.
    const all = await this.peek(k, machine, env), helper = (id: string) => !!this.db.get('SELECT 1 x FROM tasks WHERE machine = ? AND thread_id = ? AND helper = 1', machine, id);
    if (all && recent.reached) this.looked.add(machine);
    await this.questions(k, machine, env, [...now.values()].filter((t) => (t.waitingForInput || t.pendingRequestCount) && !helper(t.threadId)));
    // A few finished tasks at a time are read into TensorBank. The rest wait their turn; none is skipped.
    for (const f of this.db.all(`SELECT thread_id, project, title, kept, created_at, updated_at FROM tasks WHERE machine = ? AND ${UNREAD} ORDER BY updated_at DESC LIMIT 5`, machine, this.from(machine))) {
      const read = await this.keep(k, machine, env, f).catch((e: unknown) => (e as T3Error).kind === 'refused');
      if (read) this.db.run('UPDATE tasks SET read_at = ? WHERE machine = ? AND thread_id = ?', f.updated_at, machine, f.thread_id);
      // Read to its end only now, and it ends with a question.
      if (read && this.db.get('SELECT asks FROM tasks WHERE machine = ? AND thread_id = ?', machine, f.thread_id)?.asks) changed = true;
    }
    // Of the newest finished ones: was anything run after the last change? The newest hundred steps are enough to say so.
    for (const f of this.db.all(`SELECT thread_id, updated_at FROM tasks WHERE machine = ? AND helper = 0 AND status IN ('${DONE.join("','")}') AND updated_at > ? AND tried_at < updated_at ORDER BY updated_at DESC LIMIT 3`, machine, Date.now() - 7 * DAY)) {
      const r = await k.tool('t3_thread_read', { ...env, threadId: f.thread_id, view: 'activity', limit: 100, maxCharsPerItem: 1500 }).catch((e: T3Error) => {
        if (e.kind !== 'refused') throw e;
        return null;
      });
      const t = tried([...(r?.items ?? [])].sort((a: any, b: any) => a.position - b.position));
      this.db.run('UPDATE tasks SET tried = ?, tried_at = ? WHERE machine = ? AND thread_id = ?', t && JSON.stringify(t), f.updated_at, machine, f.thread_id);
      changed = moved = true;
    }
    if (changed) {
      this.stirred = Date.now();
      this.bus.emit('make', !moved);
    }
  }
  /** Is all of this known, with nothing under way that the list does not show, nothing left to read, and no answer whose fate is open? */
  private same(machine: string, threads: any[]): boolean {
    const here = new Set(threads.map((t) => t?.threadId)), known = new Map(this.db.all('SELECT thread_id, status, waiting, updated_at, settled FROM tasks WHERE machine = ? AND thread_id IN (SELECT value FROM json_each(?))', machine, JSON.stringify([...here])).map((t) => [t.thread_id as string, t]));
    return threads.every((t) => { const was = known.get(t?.threadId); return !!was && was.status === String(t.status) && was.waiting === (t.waitingForInput || t.pendingRequestCount ? 1 : 0) && was.settled === Number(!!t.settled) && was.updated_at === Date.parse(t.updatedAt); })
      && !this.db.all(`SELECT thread_id FROM tasks WHERE machine = ? AND ${MOVES}`, machine).some((t) => !here.has(t.thread_id))
      && !this.db.get(`SELECT 1 x FROM questions WHERE machine = ? AND state = 'unsure'`, machine)
      && !this.db.get(`SELECT 1 x FROM tasks WHERE machine = ? AND ${UNREAD} LIMIT 1`, machine, this.from(machine));
  }
  private async listProjects(k: T3Client, machine: string, env: object): Promise<void> {
    const seen: any[] = [];
    for (let cursor: number | null = 0, i = 0; cursor !== null && i < 10; i++) {
      const r: any = await k.tool('t3_project_list', { ...env, cursor, limit: 100 });
      seen.push(...(r.projects ?? []));
      cursor = r.nextCursor ?? null;
    }
    this.db.tx(() => {
      for (const p of seen) {
        // Where T3 keeps scratch threads. They belong to nobody, so to General. A real project may carry the same name, but it has a repository, another folder or a picture of its own.
        const scratch = p.title === 'No project' && !p.repositoryIdentity && /[\\/]scratch[\\/]?$/i.test(String(p.workspaceRoot ?? '')) && (p.projectIcon?.name ?? SCRATCH) === SCRATCH;
        const key = scratch ? 'general' : projectKey({ remote: p.repositoryIdentity?.canonicalKey ?? p.repositoryIdentity?.locator?.remoteUrl, folder: p.workspaceRoot ?? p.title, machine });
        if (!scratch) this.bank.ensureProject({ key, name: String(p.title ?? key).slice(0, 80) });
        this.db.run('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', `t3p:${machine}:${p.id}`, JSON.stringify({ key, title: String(p.title ?? '').slice(0, 80), ...(scratch ? { scratch } : {}) }));
      }
    });
  }
  /** The newest tasks, and on back to where the last look ended, however many there were. A very long list goes on at the next look. */
  private async walk(k: T3Client, machine: string, env: object): Promise<{ threads: any[]; top: number; reached: boolean }> {
    const until = Math.max(this.from(machine), (this.marked(`t3seen:${machine}`) ?? 0) - 60_000), threads: any[] = [], was = this.walks.get(machine);
    const page = async (cursor: number, limit: number) => {
      const r = await k.tool('t3_thread_list', { ...env, allProjects: true, limit, ...(cursor ? { cursor } : {}) }), got = (r.threads ?? []) as any[];
      threads.push(...got);
      const next = typeof r.nextCursor === 'number' && r.nextCursor > cursor ? r.nextCursor : null;
      return { next, last: !got.length || next === null || got.some((t) => (Date.parse(t.updatedAt) || 0) <= until) };
    };
    const first = await page(0, 40), top = was?.top ?? Math.max(0, ...threads.map((t) => Date.parse(t.updatedAt) || 0));
    // Tasks that moved since push the rest down, never up, so going on from the same place meets everything.
    let cursor = was?.cursor ?? first.next, reached = !was && first.last;
    for (let i = 0; !reached && i < 10; i++) {
      const p = await page(cursor!, 100);
      reached = p.last;
      cursor = p.next ?? cursor;
    }
    if (reached) this.walks.delete(machine);
    else this.walks.set(machine, { cursor: cursor!, top });
    return { threads, top, reached };
  }

  /** Finished tasks whose words are not in TensorBank yet. Right after connecting, or after a long time away, there can be many. */
  unread(): number {
    return this.db.all('SELECT id FROM machines').reduce((n, m) => n + this.db.get(`SELECT COUNT(*) n FROM tasks WHERE machine = ? AND ${UNREAD}`, m.id, this.from(m.id))!.n, 0);
  }

  /** Finished tasks in a project T3 Code does not list. Whose they are is not known, so their words are left where they are, and the owner is told how many. */
  unnamed(): number {
    return this.db.get(`SELECT COUNT(*) n FROM tasks WHERE helper = 0 AND status IN ('${DONE.join("','")}') AND project LIKE '${UNLISTED}%'`)!.n;
  }

  /** What each waiting task asked at the last look, and what it looked like then. */
  private readonly asks = new Map<string, { as: string; ids: string[] }>();
  private async questions(k: T3Client, machine: string, env: object, waiting: any[]): Promise<void> {
    const live = new Set<string>(), unsure = !!this.db.get(`SELECT 1 x FROM questions WHERE machine = ? AND state = 'unsure'`, machine);
    for (const t of waiting) {
      // A task that stands as it stood a few seconds ago asks the same.
      const at = `${machine}/${t.threadId}`, as = `${t.updatedAt} ${t.status} ${t.pendingRequestCount}`, had = this.asks.get(at);
      const ids = !this.whole && !unsure && had?.as === as ? had.ids : (((await k.tool('t3_pending_request', { ...env, action: 'list', threadId: t.threadId })).requestIds ?? []) as string[]);
      this.asks.set(at, { as, ids });
      for (const rid of ids) {
        live.add(rid);
        if (this.bank.isErased({ source: 'thread', ref: `ask:${machine}/${rid}` })) continue; // you forgot words in it
        const had = this.db.get('SELECT id, state, answered_at FROM questions WHERE machine = ? AND request_id = ?', machine, rid);
        if (had) {
          // T3 Code decides what is still waiting. One we let go of, or answered a while ago, is open again if T3 says so.
          const again = had.state === 'gone' ? null : had.state === 'answered' && Date.now() - had.answered_at > 60_000 ? 'T3 Code still shows this as unanswered. Send it again.' : undefined;
          if (again !== undefined) {
            this.db.run(`UPDATE questions SET state = 'open', note = ? WHERE id = ?`, again, had.id);
            this.bus.emit('make');
          }
          continue;
        }
        const q = await k.tool('t3_pending_request', { ...env, action: 'read', threadId: t.threadId, requestId: rid }), clean = (v: unknown, max: number) => this.bank.redact(String(v ?? '')).text.slice(0, max);
        // A label goes back to T3 Code letter for letter, so it stays as it came.
        const asked: Ask[] = (q.questions ?? []).slice(0, 8).map((x: any) => ({
          id: String(x.id ?? x.question), header: clean(x.header, 60), question: clean(x.question, 2000), multiSelect: !!x.multiSelect,
          options: (x.options ?? []).slice(0, 12).map((o: any) => ({ label: String(o.label ?? '').slice(0, 300), description: clean(o.description, 600) })),
        }));
        if (!asked.length) continue;
        this.db.run(`INSERT OR IGNORE INTO questions(id, machine, thread_id, request_id, asked, first_at, state) VALUES(?,?,?,?,?,?,'open')`, id('q'), machine, t.threadId, rid, JSON.stringify(asked), Date.now());
        this.bus.emit('make');
      }
    }
    for (const at of this.asks.keys()) if (at.startsWith(`${machine}/`) && !waiting.some((t) => at === `${machine}/${t.threadId}`)) this.asks.delete(at);
    // Answered in T3 itself, or the agent moved on. A question we were unsure about is now settled either way.
    for (const q of this.db.all(`SELECT id, thread_id, request_id, state, answer, send_at FROM questions WHERE machine = ? AND state IN ('open','later','unsure')`, machine)) {
      if (live.has(q.request_id)) {
        // It still waits there, so what the owner said did not arrive, for certain. T3 Code restarting is no reason to make them come back: it goes out once more by itself, if it was said in the last half hour.
        if (q.state === 'unsure' && q.answer && q.send_at > Date.now() - 1_800_000 && this.marked(`again:${q.id}`) === null) {
          this.mark(`again:${q.id}`, 1);
          this.db.run(`UPDATE questions SET state = 'sending', note = NULL WHERE id = ?`, q.id);
          this.aside(this.sendAnswer(q.id));
        } else if (q.state === 'unsure') this.db.run(`UPDATE questions SET state = 'open', note = 'It did not arrive. Send it again.' WHERE id = ?`, q.id);
        continue;
      }
      if (q.state === 'unsure') {
        // The question is closed, but closed is not answered. Only the answer standing in the task says it arrived.
        const there = await this.arrived(k, env, q);
        if (there === null) continue;
        this.db.run(`UPDATE questions SET state = ?, note = ?, answered_at = ? WHERE id = ?`, there ? 'answered' : 'gone', there ? null : 'Your answer did not arrive. The question was answered somewhere else, or closed.', there ? Date.now() : null, q.id);
        if (there) this.lookAgain();
        if (there) this.remember(q.id);
      } else this.db.run(`UPDATE questions SET state = 'gone', note = 'Answered in T3 Code, or no longer needed.' WHERE id = ?`, q.id);
      this.bus.emit('make');
    }
    this.onFate();
  }

  /** Are these words in the task, as the answer to this question? Someone may have answered it in T3 Code with others. Null: T3 Code could not say right now. */
  private async arrived(k: T3Client, env: object, q: Row): Promise<boolean | null> {
    const flat = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim();
    try {
      const r = await k.tool('t3_thread_read', { ...env, threadId: q.thread_id, limit: 100, maxCharsPerItem: 20_000 }), said = Object.values(JSON.parse(q.answer ?? '{}')).flat().map(flat).filter(Boolean);
      return said.length > 0 && (r.items ?? []).some((m: any) => String(m.messageId ?? '').startsWith('async-answer:') && String(m.messageId).includes(q.request_id) && said.every((s) => flat(m.text).includes(s)));
    } catch (e) {
      return (e as T3Error).kind === 'refused' ? false : null;
    }
  }
  /** Whose words one message is. T3 labels some automatic text "user", so only what was typed counts as the owner's. Null: not words of a conversation, or an answer given here, which is kept once already. */
  private read(machine: string, threadId: string, m: any): Line | null {
    const text = String(m.text ?? '');
    if ((m.type !== 'user_message' && m.type !== 'assistant_message') || !text.trim()) return null;
    const line = { text, at: Date.parse(m.updatedAt) || 0, position: Number(m.position) };
    if (m.type === 'assistant_message') return { ...line, who: 'agent' };
    if (m.createdBy === 'user' && (m.creationSource === 'web' || m.creationSource === 'mobile')) return { ...line, who: 'you' };
    if (String(m.messageId ?? '').startsWith('async-answer:')) return null;
    const sent = (s: string) => this.db.get('SELECT own FROM typed WHERE machine = ? AND thread_id = ? AND hash = ?', machine, threadId, sha(s.trim()));
    const whole = sent(text);
    if (whole) return { ...line, who: 'you', ...(whole.own === null ? {} : { own: text.trim().slice(0, whole.own).trim() }) };
    // The same answer, repeated by T3 Code under its question.
    const end = text.trim();
    for (let i = end.indexOf('\n'), n = 0; i >= 0 && n < 40; i = end.indexOf('\n', i + 1), n++) if (sent(`answer:${end.slice(i + 1).trim()}`)) return null;
    return sent(`answer:${end.replace(/^Answer:\s*/, '')}`) ? null : { ...line, who: 'app' };
  }
  /** What was said goes to TensorBank: words only, never tool output. Of a message this app put together, only the owner's part. True once all of it is there. */
  private async keep(k: T3Client, machine: string, env: object, t: Row): Promise<boolean> {
    let after = Number(t.kept), last: { who: string; id: string | null; text: string } | null = null;
    for (let i = 0; i < 10; i++) {
      const r = await k.tool('t3_thread_read', { ...env, threadId: t.thread_id, afterPosition: after, limit: 50, maxCharsPerItem: 20_000 });
      // One step for a page of messages, because each step waits for the disk.
      const ours = this.db.tx(() => {
        for (const m of r.items ?? []) {
          // A helper's order holds other projects' words. Known by its first line, also when its title was changed.
          const mark = m.createdBy !== 'user' ? HEAD.exec(String(m.text ?? ''))?.[1] : null;
          if (mark) {
            this.count(machine, t.thread_id, mark.slice(-6), t.created_at ?? t.updated_at);
            return true;
          }
          after = Math.max(after, m.position);
          const l = this.read(machine, t.thread_id, m), text = l?.own ?? l?.text;
          if (!l || !text) continue;
          const ev = this.bank.addEvidence({ project: t.project, source: 'thread', ref: `${machine}/${t.thread_id}#${l.position}`, author: { you: 'You', agent: 'Agent', app: 'Automatic message' }[l.who], role: ({ you: 'owner', agent: 'agent', app: 'tool' } as const)[l.who], at: l.at || Date.now(), title: String(t.title ?? '').slice(0, 200), text });
          if (l.who !== 'app') last = { who: l.who, id: ev?.id ?? null, text };
        }
        if (last) this.db.run('UPDATE tasks SET asks = ? WHERE machine = ? AND thread_id = ?', last.who === 'agent' && lastQuestion(last.text) ? last.id : null, machine, t.thread_id);
        this.db.run('UPDATE tasks SET kept = ? WHERE machine = ? AND thread_id = ?', after, machine, t.thread_id);
        return false;
      });
      if (ours) return true;
      if (!r.hasMore) return true;
    }
    return false;
  }

  /** For so long after an answer a task that still waits is not said to wait for a permission: T3 Code is looked at every half minute only. */
  hush = 90_000;
  /** When that time is over the screens look again, also when nothing else happened. A permission asked for in between would stand nowhere. */
  private lookAgain(): void { setTimeout(() => this.bus.emit('make'), this.hush + 100).unref(); }

  // ---- answering ----
  openQuestions(): Row[] {
    const now = Date.now();
    return this.db.all(`SELECT q.*, t.title, t.project, t.agent, t.link, m.label AS machine_label, m.status AS machine_status FROM questions q
      LEFT JOIN tasks t ON t.machine = q.machine AND t.thread_id = q.thread_id LEFT JOIN machines m ON m.id = q.machine
      WHERE q.state IN ('open','sending','unsure') OR (q.state = 'later' AND q.later_until <= ?) ORDER BY q.first_at`, now).map((q) => ({ ...q, asked: JSON.parse(q.asked), answer: q.answer ? JSON.parse(q.answer) : null }));
  }
  /** An answer as it would go out: one for each thing that was asked, and nothing else. */
  answersTo(qid: string, answers: unknown): { asked: Ask[]; clean: Record<string, string | string[]> } {
    const q = this.db.get(`SELECT * FROM questions WHERE id = ?`, qid);
    if (!q) throw new UserError('That question is no longer here.', 404);
    if (q.state !== 'open' && q.state !== 'later') throw new UserError(q.state === 'sending' ? 'That answer is already on its way.' : 'That question was already answered.', 409);
    const asked = JSON.parse(q.asked) as Ask[];
    if (typeof answers !== 'object' || answers === null || Array.isArray(answers)) throw new UserError('Pick an answer.');
    const clean: Record<string, string | string[]> = {};
    for (const a of asked) {
      const v = (answers as Record<string, unknown>)[a.id];
      if (Array.isArray(v)) {
        if (!a.multiSelect || !v.length || v.length > 12) throw new UserError('Pick one answer.');
        clean[a.id] = v.map((x) => str(x, 'Answer', 4000, { multiline: true }));
      } else clean[a.id] = str(v, asked.length > 1 ? `An answer to “${a.question.slice(0, 60)}”` : 'An answer', 4000, { multiline: true });
    }
    return { asked, clean };
  }
  /** Queues an answer. It goes out after four seconds, so Undo is real. `said`: the five-minute answer these words are kept as. `by`: an agent gave it for the owner, and is named as the one who did. */
  answer(qid: string, answers: unknown, said: string | null = null, holds = false, by: string | null = null): { sendAt: number } {
    const { clean } = this.answersTo(qid, answers), sendAt = Date.now() + UNDO_MS;
    this.mark(`holds:${qid}`, holds ? 1 : null);
    this.byWhom(qid, by);
    this.db.run(`UPDATE questions SET state = 'sending', answer = ?, said = ?, send_at = ?, note = NULL WHERE id = ?`, JSON.stringify(clean), said, sendAt, qid);
    // One that waited before, and was taken back or forgotten, must not send this one early.
    clearTimeout(this.timers.get(qid));
    const t = setTimeout(() => this.aside(this.sendAnswer(qid)), UNDO_MS);
    this.timers.set(qid, t);
    this.stir();
    this.bus.emit('make');
    return { sendAt };
  }
  /** The agent that gave this answer, kept until it arrived: over a restart too. */
  private byWhom(qid: string, by?: string | null): string | null {
    const k = `mark:by:${qid}`, had = this.db.get('SELECT value FROM settings WHERE key = ?', k);
    if (by) this.db.run('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, JSON.stringify(by));
    else if (by === null && had) this.db.run('DELETE FROM settings WHERE key = ?', k);
    return had ? (JSON.parse(had.value) as string) : null;
  }
  /** Told when it may be known what became of an answer that was on its way: T3 Code took it, or not (src/agents.ts). */
  onFate: () => void = () => undefined;
  undoAnswer(qid: string): boolean {
    const t = this.timers.get(qid);
    if (!t) return false;
    clearTimeout(t);
    this.timers.delete(qid);
    this.db.run(`UPDATE questions SET state = 'open', send_at = NULL WHERE id = ? AND state = 'sending'`, qid); // the words stay, so nothing typed is lost
    this.onFate();
    this.bus.emit('make');
    return true;
  }
  later(qid: string, until: number): void {
    this.db.run(`UPDATE questions SET state = 'later', later_until = ? WHERE id = ? AND state IN ('open','later')`, until, qid);
    this.bus.emit('make');
  }
  private async sendAnswer(qid: string): Promise<void> {
    clearTimeout(this.timers.get(qid));
    this.timers.delete(qid);
    // Looked up at the last moment: the machine may be gone by now, or the words forgotten.
    const q = this.db.get(`SELECT * FROM questions WHERE id = ? AND state = 'sending' AND answer IS NOT NULL`, qid);
    if (!q) return;
    const set = (state: string, note: string | null) => this.db.run('UPDATE questions SET state = ?, note = ?, answered_at = ? WHERE id = ?', state, note, state === 'answered' ? Date.now() : null, qid);
    try {
      const { k, env } = this.reach(q.machine), answers = JSON.parse(q.answer) as Record<string, string | string[]>;
      // T3 Code writes the answer into the task as well. That copy is not a second thing the owner said.
      for (const a of [...Object.values(answers), Object.values(answers).flat()]) this.sent(q.machine, q.thread_id, `answer:${[a].flat().join(', ')}`);
      await k.tool('t3_pending_request', { ...env, action: 'respond', threadId: q.thread_id, requestId: q.request_id, answers });
      set('answered', null);
      this.lookAgain();
      this.mark(`again:${qid}`, null);
      this.remember(qid);
    } catch (e) {
      const err = e as T3Error;
      if (err.kind === 'refused' && /not found/i.test(err.message)) set('gone', 'T3 Code says this question was already answered or has closed.');
      else if (err.kind === 'offline') set('unsure', 'T3 Code did not confirm. Checking.');
      else set('open', `Not sent. ${err.message}`);
    }
    this.onFate();
    this.bus.emit('make');
  }
  /** An answer that arrived is the owner's word, unless an agent gave it for them. What was asked is kept beside it, marked as the agent's. */
  private remember(qid: string): void {
    const q = this.db.get('SELECT * FROM questions WHERE id = ?', qid)!;
    // Passed on from the five minutes: kept there already, once. Or forgotten while it was on its way.
    if (q.said || !q.answer) return;
    const t = this.db.get('SELECT title, agent FROM tasks WHERE machine = ? AND thread_id = ?', q.machine, q.thread_id), a = JSON.parse(q.answer) as Record<string, string | string[]>, project = this.projectOf(q.machine, q.thread_id);
    const holds = this.marked(`holds:${qid}`) !== null, by = this.byWhom(qid);
    let long = false;
    this.byWhom(qid, null);
    (JSON.parse(q.asked) as Ask[]).forEach((x, i) => {
      if (a[x.id] === undefined) return;
      const said = [a[x.id]].flat().join(', '), ev = this.bank.addEvidence({ project, source: 'answer', ref: `${q.machine}/${q.thread_id}?${qid}#${i}`, author: by ?? 'You', role: by ? 'agent' : 'owner', title: t?.title, asked: { by: t?.agent ?? 'An agent', text: x.question }, text: said });
      // The owner said this one holds from now on. Question and answer stand together, so nothing is put into other words.
      if (!holds || !ev || by) return;
      const whole = asDecision(x.question, said);
      if (whole === null) long = true;
      else this.bank.settle({ project, kind: 'decision', subject: subjectOf(x.question), statement: whole, value: said.length <= 80 ? said : undefined, evidenceId: ev.id });
    });
    // One that does not fit whole is not cut: half a rule can say the opposite. The answer went out, and the owner is asked for a shorter sentence.
    this.mark(`holds:${qid}`, long ? LONG : null);
  }
  /** Answers that were meant to hold and are too long to settle as they are: what was asked, what was said, and where it belongs. Until the owner settled a shorter sentence, or put it away. */
  tooLong(hidden: (id: string) => boolean): Row[] {
    return this.db.all(`SELECT substr(key, 12) AS id FROM settings WHERE key LIKE 'mark:holds:%' AND value = ?`, JSON.stringify(String(LONG))).flatMap(({ id }) => {
      const q = this.db.get("SELECT * FROM questions WHERE id = ? AND state = 'answered' AND answer IS NOT NULL", id);
      if (!q) return [];
      const a = JSON.parse(q.answer) as Record<string, string | string[]>, t = this.db.get('SELECT title FROM tasks WHERE machine = ? AND thread_id = ?', q.machine, q.thread_id);
      return (JSON.parse(q.asked) as Ask[]).flatMap((x, i) => {
        const said = a[x.id] === undefined ? null : [a[x.id]].flat().join(', '), ev = this.db.get("SELECT id, project FROM bank_evidence WHERE source = 'answer' AND ref = ?", `${q.machine}/${q.thread_id}?${id}#${i}`);
        return said === null || !ev || asDecision(x.question, said) !== null || hidden(`long:${id}#${i}`) ? [] : [{ id: `long:${id}#${i}`, question: x.question, said, project: ev.project, subject: subjectOf(x.question), title: t?.title ?? null, at: q.answered_at, evidence: ev.id }];
      });
    });
  }

  // ---- starting and talking ----
  private reach(machine: string): { k: T3Client; env: { environmentId?: string } } {
    const m = this.db.get('SELECT id, via FROM machines WHERE id = ?', machine);
    const c = this.conns().find((x) => x.id === (m?.via ?? machine));
    if (!m || !c) throw new UserError('That machine is not connected.', 503);
    return { k: this.client(c), env: m.via ? { environmentId: machine } : {} };
  }
  /** One call to one machine, for the parts of this app that set something up in T3 Code. */
  async ask(machine: string, tool: string, args: object): Promise<any> {
    const { k, env } = this.reach(machine);
    return k.tool(tool, { ...env, ...args }).catch(plain);
  }
  /** Agents that can run now, per machine. */
  async agents(machine: string): Promise<{ agent: string; name: string; models: string[] }[]> {
    const { k, env } = this.reach(machine);
    const r = await k.tool('orchestrator_capabilities', env).catch(plain);
    return (r.providers ?? []).filter((p: any) => p.canRunChildTask !== false && p.models?.length).map((p: any) => ({ agent: p.providerInstanceId, name: p.displayName ?? agentName(p.providerInstanceId), models: p.models.map((m: any) => m.id) }));
  }
  t3Projects(): readonly { machine: string; id: string; key: string; title: string }[] {
    return this.db.kept('t3Projects', ['settings', 'machines'], () => this.db.all(`SELECT key, value FROM settings WHERE key LIKE 't3p:%'`).map((r) => {
      const [, machine, ...rest] = r.key.split(':');
      return { machine: machine!, id: rest.join(':'), ...JSON.parse(r.value) } as { machine: string; id: string; key: string; title: string; scratch?: boolean };
    }).filter((p) => !p.scratch && this.db.get('SELECT 1 x FROM machines WHERE id = ?', p.machine)).map(({ scratch, ...p }) => p));
  }
  /** Where the owner opens a task: at the address they gave for T3 Code. T3 Code itself names its public page, which only leads on to its desktop app, and whoever opens it in a browser or on a phone stands before a closed door there. */
  private link(machine: string, threadId: string, theirs: unknown): string | null {
    const m = this.db.get('SELECT base, via FROM machines WHERE id = ?', machine), root = (m?.via ? this.db.get('SELECT base FROM machines WHERE id = ?', m.via)?.base : m?.base) as string | undefined, t = encodeURIComponent(threadId);
    if (!root || !/^https?:\/\//.test(root)) return safeLink(theirs);
    return `${root.replace(/\/+$/, '')}/${m!.via ? `linked/${m!.via}` : 'threads'}/${machine}/${t}`;
  }
  /** An answer can get lost after T3 Code did what it was asked. So it is asked once more under the same name, and T3 Code answers with the same thread.
   * Only a thread is an answer then. A no to the second question says nothing about the first one, so it stays unknown. `still`: what was switched off or forgotten in between is not asked for again. */
  private async launch(k: T3Client, args: Record<string, any>, still?: () => void): Promise<any> {
    try {
      return await this.launchOnce(k, args, still);
    } catch (e) {
      // A project in which nobody chose a model has none in T3 Code, and T3 Code then starts nothing. So it gets the one the owner used last on that machine, else the first that can run.
      if (args.modelSelection || (e as T3Error).unsure || !/modelSelection|no default model/i.test((e as Error).message)) throw e;
      const can = ((await k.tool('orchestrator_capabilities', args.environmentId ? { environmentId: args.environmentId } : {})).providers ?? []).filter((p: any) => p.canRunChildTask !== false && p.models?.length);
      if (!can.length) throw new UserError('No agent can run in T3 Code yet. Look there under Settings, Providers.', 409);
      const last = this.db.all('SELECT agent, model FROM tasks WHERE model IS NOT NULL AND (? IS NULL OR machine = ?) ORDER BY updated_at DESC LIMIT 20', args.environmentId ?? null, args.environmentId ?? null).find((t) => can.some((p: any) => agentName(p.providerInstanceId) === t.agent && (p.omittedModels > 0 || p.models.some((m: any) => m.id === t.model)))); // T3 Code lists the usual models and says how many it left out
      const p = can.find((x: any) => last && agentName(x.providerInstanceId) === last.agent) ?? can[0];
      still?.();
      return this.launchOnce(k, { ...args, modelSelection: { instanceId: p.providerInstanceId, model: last?.model ?? p.models[0].id } }, still);
    }
  }
  private async launchOnce(k: T3Client, args: object, still?: () => void): Promise<any> {
    // An answer that names no thread says as little as none at all.
    const ask = async () => {
      const r = await k.tool('t3_thread_launch', args, 60_000);
      if (typeof r?.threadId !== 'string' || !r.threadId) throw new T3Error('protocol', 'T3 Code answered without saying what it began.', true);
      return r;
    };
    try {
      return await ask();
    } catch (e) {
      if (!(e as T3Error).unsure) throw e;
      try {
        // A connection that just broke needs a moment before the next one gets through.
        await new Promise((r) => setTimeout(r, 250));
        still?.();
        return await ask();
      } catch {
        throw e;
      }
    }
  }
  /** `own` is what the owner typed themselves, and the message starts with it. Everything after it is this app's, or quoted, and never kept as their words. `request`: the same name again is the same task, never a second one. */
  async startTask(o: { machine: string; t3Project: string | null; title: string; message: string; own: string; agent?: string; model?: string; mode?: string; worktree?: boolean; request?: string; still?: () => void }): Promise<Row> {
    const { k, env } = this.reach(o.machine), epoch = this.bank.epoch();
    const l = await this.launch(k, {
      ...env, ...(o.t3Project ? { projectId: o.t3Project } : { scratch: true }), title: o.title, message: o.message, runtimeMode: o.mode ?? 'approval-required', clientRequestId: o.request ?? id('start'),
      ...(o.agent && o.model ? { modelSelection: { instanceId: o.agent, model: o.model } } : {}), ...(o.t3Project ? { workspaceStrategy: { type: o.worktree ? 'worktree' : 'root' } } : {}),
    }, () => {
      if (this.bank.epoch() !== epoch) throw new UserError('Something was forgotten or closed meanwhile.', 409);
      o.still?.();
    }).catch((e) => {
      if ((e as T3Error).unsure) throw Object.assign(new UserError('T3 Code did not say whether it began. Look under Make before you press again.', 503), { unsure: true });
      return plain(e);
    });
    const project = !o.t3Project ? 'general' : this.t3Projects().find((p) => p.machine === o.machine && p.id === o.t3Project)?.key ?? `${UNLISTED}${sha(`${o.machine}/${o.t3Project}`).slice(0, 8)}`;
    this.db.tx(() => {
      this.db.run(`INSERT OR IGNORE INTO tasks(machine, thread_id, t3_project, project, title, status, agent, model, link, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`, o.machine, l.threadId, o.t3Project, project, this.bank.redact(o.title).text.slice(0, 200), l.status ?? 'queued', agentName(l.modelSelection?.instanceId), l.modelSelection?.model ?? null, this.link(o.machine, l.threadId, l.link), Date.now());
      this.sent(o.machine, l.threadId, o.message, o.own.trim() === o.message.trim() ? null : o.message.trim().startsWith(o.own.trim()) ? o.own.trim().length : 0);
      if (o.own.trim() === o.message.trim()) this.typed(o.machine, l.threadId, o.message, -1);
    });
    this.stir();
    this.bus.emit('make');
    return { machine: o.machine, thread_id: l.threadId, link: this.link(o.machine, l.threadId, l.link) };
  }
  /** One model's turn in a model test: the owner's words and nothing else, in a copy of its own. The same `request` is the same turn, however often it is asked for. What is said in it is neither memory nor a question here. */
  async contest(o: { machine: string; t3Project: string | null; project: string; title: string; message: string; agent: string; model: string; request: string; still: () => void }): Promise<{ thread: string; link: string | null }> {
    const { k, env } = this.reach(o.machine), title = `${o.title.slice(0, 90)} (TensorSquare model test ${o.request.slice(-6)})`;
    this.db.run('INSERT OR IGNORE INTO model_goes(id, machine, at) VALUES(?,?,?)', o.request, o.machine, Date.now());
    const l = await this.launch(k, {
      ...env, ...(o.t3Project ? { projectId: o.t3Project, workspaceStrategy: { type: 'worktree' } } : { scratch: true }), title, message: o.message, runtimeMode: 'auto', clientRequestId: o.request, modelSelection: { instanceId: o.agent, model: o.model },
    }, o.still).catch((e) => {
      if ((e as T3Error).unsure) throw Object.assign(new UserError(UNSURE, 503), { unsure: true });
      return plain(e);
    });
    this.db.run(`INSERT INTO tasks(machine, thread_id, t3_project, project, title, status, agent, model, link, helper, updated_at) VALUES(?,?,?,?,?,?,?,?,?,1,?) ON CONFLICT(machine, thread_id) DO UPDATE SET helper = 1`, o.machine, l.threadId, o.t3Project, o.project, this.bank.redact(title).text.slice(0, 200), l.status ?? 'queued', agentName(o.agent), o.model, this.link(o.machine, l.threadId, l.link), Date.now());
    this.db.run('UPDATE model_goes SET thread = ? WHERE id = ?', l.threadId, o.request);
    this.unask(o.machine, l.threadId);
    this.stir();
    this.bus.emit('make');
    return { thread: l.threadId, link: this.link(o.machine, l.threadId, l.link) };
  }
  /** What T3 Code says about the turns of one task, the first one first: when each began and ended, and which model it really was. Null: it does not know that task. */
  async turns(machine: string, threadId: string): Promise<{ status: string; waiting: boolean; turns: { from: number | null; to: number | null; ran: string | null }[] } | null> {
    const { k, env } = this.reach(machine), at = (v: unknown) => Date.parse(String(v ?? '')) || null;
    const r = await k.tool('t3_thread_read', { ...env, threadId, limit: 1, runLimit: 20 }).catch((e: unknown) => {
      if ((e as T3Error).kind === 'refused') return null;
      throw e;
    });
    if (!r?.thread) return null;
    return { status: String(r.thread.status), waiting: !!r.thread.waitingForInput || !!r.thread.pendingRequestCount, turns: ((r.recentRuns ?? []) as any[]).map((x) => ({ from: at(x.startedAt), to: at(x.completedAt), ran: x.executedModel ? String(x.executedModel) : null })).reverse() };
  }
  /** Does anything else work on this machine now? Then the times of a model test are not exact. */
  crowded(machine: string, but: string): boolean {
    return !!this.db.get(`SELECT 1 x FROM tasks WHERE machine = ? AND thread_id != ? AND ${MOVES} LIMIT 1`, machine, but);
  }
  /** Set by the model tests: while two models run against each other here, no helper of ours takes a part of the machine. */
  held: (machine: string) => boolean = () => false;
  /** What the owner typed here since this process began, by its task: the words, and where that task ended before they went. T3 Code sees them come from a program, so only the first message with these words after that place is theirs. The same words from anybody else are not. */
  private readonly typedHere = new Map<string, { text: string; after: number }[]>();
  private typed(machine: string, threadId: string, text: string, after: number): void {
    const k = `${machine}/${threadId}`, all = [...(this.typedHere.get(k) ?? []), { text: text.trim(), after }].slice(-40);
    this.typedHere.delete(k);
    this.typedHere.set(k, all);
    if (this.typedHere.size > 200) this.typedHere.delete(this.typedHere.keys().next().value!);
  }
  private sent(machine: string, threadId: string, text: string, own: number | null = null): void {
    this.db.run('INSERT OR IGNORE INTO typed(machine, thread_id, hash, own) VALUES(?,?,?,?)', machine, threadId, sha(text.trim()), own);
  }
  async say(machine: string, threadId: string, text: string, typed = false): Promise<void> {
    const { k, env } = this.reach(machine);
    if (typed) this.sent(machine, threadId, text);
    // Where nobody can say how far the task is, it goes out all the same, and only counts for no yes.
    const end = !typed ? null : await k.tool('t3_thread_read', { ...env, threadId, limit: 1, maxCharsPerItem: 200 }).then((r) => Math.max(-1, ...((r.items ?? []) as any[]).map((m) => Number(m.position)).filter(Number.isFinite)), () => null);
    await k.tool('t3_thread_send', { ...env, threadId, message: text, mode: 'auto', clientRequestId: id('say') }).catch(plain);
    // Only one that went out. Else the same words from somebody else would be taken for it.
    if (end !== null) this.typed(machine, threadId, text, end);
    void this.sync();
  }
  async stopTask(machine: string, threadId: string): Promise<void> {
    const { k, env } = this.reach(machine);
    await k.tool('t3_thread_interrupt', { ...env, threadId, reason: 'Stopped from TensorSquare' }).catch(plain);
    void this.sync();
  }
  /** What the owner typed in a task after a place in it, asked of T3 Code itself, and where the task ends now. Only words that came from T3 Code's own pages, or that were typed here, count. Whatever a program sent does not, whoever it says it is.
   * `lines`: what they wrote without an answer in between. `told`: the one message of the agent that stood right before it. Nothing it said earlier, and nothing when somebody else spoke in between. */
  async typedSince(machine: string, threadId: string, after: number): Promise<{ end: number; said: { lines: string[]; told: string; at: number }[] }> {
    const { k, env } = this.reach(machine);
    const r = await k.tool('t3_thread_read', { ...env, threadId, limit: 60, maxCharsPerItem: 12_000 }).catch(plain), items = ((r.items ?? []) as any[]).map((m) => ({ m, text: String(m.text ?? '').trim(), position: Number(m.position) })).filter((x) => Number.isFinite(x.position)).sort((a, b) => a.position - b.position);
    const words = items.filter(({ m, text }) => m.type === 'user_message' && !!text && !String(m.messageId ?? '').startsWith('async-answer:')), there = ({ m }: { m: any }) => m.createdBy === 'user' && (m.creationSource === 'web' || m.creationSource === 'mobile');
    const here = new Set((this.typedHere.get(`${machine}/${threadId}`) ?? []).map((t) => words.find((x) => !there(x) && x.position > t.after && x.text === t.text))), theirs = (x: (typeof items)[number]) => words.includes(x) && (there(x) || here.has(x));
    const said: { lines: string[]; told: string; at: number }[] = [];
    let told = '', open = false;
    for (const x of items) if (x.position > after) {
      if (x.m.type === 'user_message' && theirs(x)) {
        const last = said.at(-1);
        if (open && last) last.lines.push(x.text), (last.at = x.position);
        else said.push({ lines: [x.text], told, at: x.position });
        open = true;
      } else if (x.m.type === 'assistant_message' ? x.text : x.m.type === 'user_message') (told = x.m.type === 'assistant_message' ? x.text : ''), (open = false);
    }
    return { end: items.at(-1)?.position ?? -1, said };
  }
  async conversation(machine: string, threadId: string, limit = 40): Promise<Line[]> {
    const { k, env } = this.reach(machine);
    const r = await k.tool('t3_thread_read', { ...env, threadId, limit, maxCharsPerItem: 12_000 }).catch(plain);
    return ((r.items ?? []) as any[]).map((m) => this.read(machine, threadId, m)).filter((l) => l !== null).sort((a, b) => a.position - b.position);
  }

  // ---- helpers: agents that hand back a checked shape ----
  onHelper(p: Purpose, fn: (ref: string, out: any, error: string | null) => void): void {
    this.handlers.set(p, fn);
  }
  /** Started in the day before `at`. For a moment that is still to come: those of now that will count then. */
  helpersToday(at = Date.now()): number {
    return this.db.get('SELECT COUNT(*) n FROM helpers WHERE started_at > ?', at - 86_400_000)!.n;
  }
  /** T3 Code said that the last one for this began. Without that nobody knows yet, and the next looks find out. */
  confirmed(ref: string): boolean {
    return !!this.db.get('SELECT thread_id FROM helpers WHERE ref = ? ORDER BY started_at DESC, rowid DESC LIMIT 1', ref)?.thread_id;
  }
  helpers(limit = 20): Row[] {
    return this.db.all(`SELECT h.id, h.purpose, h.ref, h.status, h.started_at, h.finished_at, h.error, t.link FROM helpers h LEFT JOIN tasks t ON t.machine = h.machine AND t.thread_id = h.thread_id WHERE h.purpose != 'seen' ORDER BY h.started_at DESC LIMIT ?`, limit);
  }
  /** How the last helper for this went. */
  how(ref: string): { status: string; error: string | null } | null {
    return (this.db.get('SELECT status, error FROM helpers WHERE ref = ? ORDER BY started_at DESC, rowid DESC LIMIT 1', ref) as { status: string; error: string | null } | undefined) ?? null;
  }
  /** Where the last helper for this can be opened in T3 Code, when it stopped there. */
  helperLink(ref: string): string | null {
    const h = this.db.get(`SELECT h.status, t.link FROM helpers h LEFT JOIN tasks t ON t.machine = h.machine AND t.thread_id = h.thread_id WHERE h.ref = ? ORDER BY h.started_at DESC LIMIT 1`, ref);
    return h?.status === 'failed' ? h.link ?? null : null;
  }
  /** `still` throws if the reason to start is gone. It is asked last, in the same step that takes one from the day's limit. */
  async helper(o: { purpose: Purpose; ref: string; title: string; prompt: string; schema: object; mode?: 'approval-required' | 'auto'; pick?: (agents: { agent: string; name: string }[]) => string; use?: { agent: string; model: string }; still?: () => void; place?: Place }): Promise<string> {
    const may = () => {
      const cap = this.settings.get('nightlyCap');
      if (this.helpersToday() >= cap) throw new UserError(`Your helper limit (${cap} a day) is used up. Raise it in Settings.`, 429);
      if (this.db.get(`SELECT 1 x FROM helpers WHERE purpose = ? AND ref = ? AND status = 'running'`, o.purpose, o.ref)) throw new UserError('That is already being made.', 409);
      o.still?.();
    };
    may();
    // This database may be older than today, after a restore. T3 Code knows what was started, so it is asked once before anything new is.
    if (this.db.all(`SELECT id FROM machines WHERE status = 'ok'`).some((m) => !this.looked.has(m.id))) await this.sync();
    const s = this.settings.all(), at = o.place?.machine ?? null, machine = this.db.get(`SELECT id FROM machines WHERE status = 'ok' AND (? IS NULL OR id = ?) ORDER BY via IS NOT NULL, label LIMIT 1`, at, at)?.id;
    if (!machine) throw new UserError(at ? 'The machine that project is on cannot be reached now.' : 'Connect T3 Code first.', 409);
    if (!this.looked.has(machine)) throw new UserError('Still reading what T3 Code did today, so your daily limit holds. Try again in a moment.', 503);
    const free = () => {
      if (this.held(machine)) throw new UserError('A model test is running on that machine, and nothing else of ours runs beside it. Try again when it is done.', 409);
    };
    free();
    const { k, env } = this.reach(machine);
    // Leftovers must run on the plan that has something left, not on the usual helper.
    let pick = o.use ? { instanceId: o.use.agent, model: o.use.model } : s.helperAgent && s.helperModel ? { instanceId: s.helperAgent, model: s.helperModel } : null;
    if (o.pick) {
      const all = await this.agents(machine), want = o.pick(all);
      if (pick?.instanceId !== want) pick = { instanceId: want, model: all.find((x) => x.agent === want)!.models[0]! };
    }
    const hid = id('help');
    // Asked again here, because finding an agent took time. Nothing waits between this question and taking the place.
    this.db.tx(() => {
      may();
      free();
      this.reach(machine);
      this.db.run(`INSERT INTO helpers(id, purpose, ref, machine, status, started_at) VALUES(?,?,?,?,'running',?)`, hid, o.purpose, o.ref, machine, Date.now());
    });
    this.stir();
    try {
      const l = await this.launch(k, {
        ...env, ...(o.place ? { projectId: o.place.t3Project, workspaceStrategy: { type: 'worktree' } } : { scratch: true }), title: `${o.title.slice(0, 90)} (TensorSquare helper ${hid.slice(-6)})`, runtimeMode: o.mode ?? 'approval-required', message: `[TensorSquare helper ${hid}]\n\n${o.prompt}`, outputSchema: o.schema, clientRequestId: hid,
        ...(pick ? { modelSelection: pick } : {}),
      }, o.still);
      this.db.run('UPDATE helpers SET thread_id = ? WHERE id = ?', l.threadId, hid);
      this.db.run('UPDATE tasks SET helper = 1 WHERE thread_id = ?', l.threadId);
      this.unask(machine, l.threadId);
    } catch (e) {
      // No answer is not a no. It counts as started, and T3 Code's own list says at the next look whether it was. Starting it again would make two.
      if ((e as T3Error).unsure) return this.db.run(`UPDATE helpers SET error = ? WHERE id = ? AND thread_id IS NULL AND status = 'running'`, UNSURE, hid), hid;
      this.db.run(`UPDATE helpers SET status = 'failed', finished_at = ?, error = ? WHERE id = ? AND status = 'running'`, Date.now(), said((e as Error).message).slice(0, 300), hid);
      try {
        plain(e);
      } catch (x) {
        // It did go out, and T3 Code said no. Whoever starts several stops after a few of these.
        throw Object.assign(x as Error, { sent: true });
      }
    }
    return hid;
  }
  /** Hands the result, or the reason there is none, to the part that asked. */
  private settleHelper(h: Row, out: any, error: string | null): void {
    let bad = error;
    try {
      this.handlers.get(h.purpose)?.(h.ref, out, error);
    } catch (e) {
      bad = `Its result was not usable: ${(e as Error).message}`;
      try {
        this.handlers.get(h.purpose)?.(h.ref, null, bad);
      } catch { /* already recorded below */ }
    }
    this.db.run('UPDATE helpers SET status = ?, finished_at = ?, error = ? WHERE id = ?', bad ? 'failed' : 'done', Date.now(), bad?.slice(0, 400) ?? null, h.id);
    this.bus.emit('settings');
  }
  /** Not over, whatever we would like. It keeps its place for a day, and says why. */
  private runsOn(h: Row, why: string): boolean {
    if (Date.now() - h.started_at >= DAY) return false;
    if (h.error !== why) {
      this.db.run(`UPDATE helpers SET error = ? WHERE id = ? AND status = 'running'`, why.slice(0, 400), h.id);
      this.bus.emit('loop');
    }
    return true;
  }
  /** What is wrong with the one that runs for this, or null. */
  trouble(ref: string): string | null {
    return this.db.get(`SELECT error FROM helpers WHERE ref = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1`, ref)?.error ?? null;
  }
  private async collectHelpers(): Promise<void> {
    for (const h of this.db.all(`SELECT * FROM helpers WHERE status = 'running'`)) {
      let out: any = null, error: string | null = null;
      if (!h.thread_id) {
        // Its name was not in T3 Code's list at a look well after it was asked for. Until such a look, nobody knows.
        const m = this.db.get('SELECT status, last_ok FROM machines WHERE id = ?', h.machine);
        if (m?.status === 'ok' && this.looked.has(h.machine) && m.last_ok > h.started_at + 120_000) error = 'It never started.';
        else if (Date.now() - h.started_at < DAY) continue;
        else error = 'The machine it was meant to run on has not answered for a day. Look in T3 Code.';
      } else {
        try {
          const { k, env } = this.reach(h.machine);
          const w = await k.tool('t3_thread_wait', { ...env, threadId: h.thread_id, untilOutput: true, timeoutMs: 500 }, 15_000);
          if (w.output !== undefined && w.output !== null) out = w.output;
          else if (w.timedOut || MOVING.includes(w.status)) {
            const most = LONGEST[h.purpose as Purpose] ?? 30;
            if (Date.now() - h.started_at < most * 60_000) continue;
            const stopped = await k.tool('t3_thread_interrupt', { ...env, threadId: h.thread_id, reason: 'Took too long' }).then(() => true, () => false);
            // It still runs, so it still counts, and nothing new takes its place. It is asked to stop again at the next look.
            if (!stopped && this.runsOn(h, `It takes longer than ${most} minutes, and T3 Code did not stop it. Stop it there.`)) continue;
            error = stopped ? `It took longer than ${most} minutes, so it was stopped.` : 'T3 Code did not stop it for a day. It may still be running there. Look in T3 Code.';
          } else error = w.pendingQuestionRequestIds?.length || w.status === 'waiting' ? 'It stopped to ask something. Open it in T3 Code.' : 'It finished without a result.';
          if (out) await k.tool('t3_thread_organize', { ...env, threadId: h.thread_id, action: 'settle' }).catch(() => undefined);
        } catch (e) {
          // Away for now: look again later. Away for a day, or not connected at all: say so, and let the owner go on.
          const kind = (e as T3Error).kind;
          // T3 Code would not say, and its own list says that it runs.
          if (kind === 'refused' && MOVING.includes(this.db.get('SELECT status FROM tasks WHERE machine = ? AND thread_id = ?', h.machine, h.thread_id)?.status) && this.runsOn(h, `T3 Code does not say how it goes: ${(e as Error).message}`)) continue;
          if (kind !== 'refused' && !(e instanceof UserError) && Date.now() - h.started_at < DAY) continue;
          error = kind === 'refused' || e instanceof UserError ? (e as Error).message : 'The machine it ran on has not answered for a day. It may still be running there. Look in T3 Code.';
        }
      }
      // It may have been settled while we waited, by a disconnect.
      if (this.db.get(`SELECT 1 x FROM helpers WHERE id = ? AND status = 'running'`, h.id)) this.settleHelper(h, out, error);
    }
  }
}

export function agentName(instance: unknown): string {
  const s = String(instance ?? '');
  return ({ claudeAgent: 'Claude Code', codex: 'Codex', cursor: 'Grok Build', opencode: 'OpenCode', antigravity: 'Antigravity' } as Record<string, string>)[s] ?? (s ? s.slice(0, 40) : 'Agent');
}
/** T3 Code gives a task's address bare, or as a Markdown link in newer versions. */
function safeLink(l: unknown): string | null {
  const u = typeof l === 'string' ? /^\[[^\n]*\]\((\S+)\)$/.exec(l.trim())?.[1] ?? l : '';
  return /^(https:\/\/|t3-thread:\/\/|t3code:\/\/)\S+$/.test(u) ? u.slice(0, 600) : null;
}
/** Turns T3's refusal into something shown as it is. */
/** What T3 Code says to a program, said to a person. Its own words where we do not know better (seen with 0.1.17). */
export function said(message: string): string {
  const model = /^Model (\S+) is not advertised by provider (\S+?)\.? /.exec(message)?.[1], off = /^Provider instance "([^"]+)" is disabled/.exec(message)?.[1];
  if (/current branch for the new worktree/.test(message)) return 'Only a project with a Git repository can give a task its own copy. Take that tick away and start again.';
  if (model) return `T3 Code does not offer the model ${model} any more. Choose another one.`;
  if (off) return `${agentName(off)} is switched off in T3 Code for this project. Switch it on there, under Settings, Providers, or choose another agent.`;
  return message;
}
function plain(e: unknown): never {
  if (e instanceof T3Error) throw new UserError(said(e.message), e.kind === 'offline' ? 503 : e.kind === 'signin' ? 409 : 502);
  throw e;
}
