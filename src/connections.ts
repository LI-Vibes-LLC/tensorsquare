// Tokens for agents and bots. Only a digest is stored; the token itself is shown once, when it is made.
import type { IncomingMessage } from 'node:http';
import type { Db, Migration } from './core/db.ts';
import type { Caller } from './core/types.ts';
import { keepGone } from './backup.ts';
import { id, oneOf, secret, sha, str, UserError } from './core/util.ts';
import { ONLY_ME, PROJECT_KEY } from './bank/bank.ts';

export const connectionMigrations: Migration[] = [
  [
    'connections-1',
    `CREATE TABLE connections(id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
      projects TEXT NOT NULL, created INTEGER NOT NULL, last_used INTEGER, revoked INTEGER) STRICT;`,
  ],
];

export interface Connection {
  id: string;
  name: string;
  kind: 'agent' | 'bot';
  projects: 'all' | string[];
  created: number;
  lastUsed: number | null;
  revoked: number | null;
}

/** Headers the desktop connector sets. They choose among what the token allows; they never widen it. */
export const HEADERS = { project: 'x-tensorbank-project', thread: 'x-t3-thread-id', machine: 'x-tensorbank-machine', encoding: 'x-tensorbank-encoding' } as const;

/**
 * A header can carry only plain ASCII, and a project key can hold any letters. The connector percent-encodes its
 * values and says so with `x-tensorbank-encoding: uri`. Without that, a value is read as it came; raw UTF-8 bytes, as some
 * clients send them, are read as UTF-8.
 */
export function headerValue(raw: string | undefined, encoded: boolean, label: string): string | undefined {
  if (raw === undefined) return undefined;
  if (encoded) {
    try {
      return decodeURIComponent(raw);
    } catch {
      throw new UserError(`The ${label} header is not encoded right.`, 400);
    }
  }
  if (!/[^\x00-\x7f]/.test(raw)) return raw;
  const utf8 = Buffer.from(raw, 'latin1').toString('utf8');
  return utf8.includes('\ufffd') ? raw : utf8;
}

const toConn = (r: Record<string, any>): Connection => ({
  id: r.id, name: r.name, kind: r.kind, projects: r.projects === 'all' ? 'all' : JSON.parse(r.projects), created: r.created, lastUsed: r.last_used ?? null, revoked: r.revoked ?? null,
});
/** What the connection that one press gives a T3 Code is called. */
export const T3_NAME = 'T3 Code on ';
/** Names this app signs with itself. Nobody else can carry one. */
const OURS = ['on this machine', 'you', 'owner', 'the owner', 'tensorsquare', 'tensorbank', 'the writer', 'someone', 'an agent'];
const plain = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[\s\u00ad\u200b-\u200f\u2060\ufeff]+/g, ' ').trim();
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export class Connections {
  private readonly db: Db;
  private readonly now: () => number;
  private readonly projectOfTask: (threadId: string) => string | null;
  constructor(db: Db, opts: { now?: () => number; projectOfTask?: (threadId: string) => string | null } = {}) {
    this.db = db;
    this.now = opts.now ?? Date.now;
    this.projectOfTask = opts.projectOfTask ?? (() => null);
  }

  /** Told when a new key takes the place of older ones, or was made by an agent: what the owner set for those holds for the new one too. */
  follows: (made: string, was: string[]) => void = () => undefined;
  /** Which connector each connection used last. In memory only: it says so again the next time. */
  readonly has = new Map<string, string>();
  private readonly turned = new Map<string | null, { n: number; at: number }>();
  /** Who was turned away since then. */
  refused(since: number): { name: string | null; n: number; at: number }[] {
    return [...this.turned].filter(([, x]) => x.at > since).map(([name, x]) => ({ name, ...x }));
  }
  /** Agents on the owner's own machines may have every project. A bot always has a ticked list. */
  create(c: { name: string; kind: 'agent' | 'bot'; projects: 'all' | string[]; /** For this app itself, when it takes the other one of that name away right after. */ twice?: boolean }): { id: string; token: string } {
    const name = str(c?.name, 'Name', 80);
    if (OURS.includes(plain(name))) throw new UserError('That name would look like you, or like this app. Pick another.');
    if (!c.twice && this.db.all('SELECT name FROM connections WHERE revoked IS NULL').some((r) => plain(r.name) === plain(name))) throw new UserError(`“${name}” is already connected. Give this one its own name.`, 409);
    const kind = oneOf(c?.kind, 'kind', ['agent', 'bot'] as const);
    let projects: 'all' | string[];
    if (c.projects === 'all') {
      if (kind === 'bot') throw new UserError('A bot gets the projects you tick, never all of them.');
      projects = 'all';
    } else {
      if (!Array.isArray(c.projects) || !c.projects.length) throw new UserError('Tick at least one project.');
      projects = [...new Set(c.projects.map((p) => str(p, 'Project', 120)))];
      if (projects.includes(ONLY_ME)) throw new UserError('What is only for you cannot be given to anybody.');
      if (projects.some((p) => !PROJECT_KEY.test(p))) throw new UserError('A project key must be lowercase, with no spaces.');
    }
    const token = `${kind === 'agent' ? 'tsak' : 'tsbk'}_${secret(32)}`;
    const cid = id('cn');
    this.db.run('INSERT INTO connections(id, name, kind, token_hash, projects, created) VALUES(?,?,?,?,?,?)', cid, name, kind, sha(token), projects === 'all' ? 'all' : JSON.stringify(projects), this.now());
    return { id: cid, token };
  }
  list(): Connection[] {
    return this.db.all('SELECT * FROM connections ORDER BY created DESC').map(toConn);
  }
  /** The agents of that name that can get in, the newest first. There are two only while a new key was not used yet. */
  named(name: string): Connection[] {
    return this.list().filter((c) => !c.revoked && c.kind === 'agent' && plain(c.name) === plain(name));
  }
  /** The same computer again: a new key, for the projects the one before had and no more. That one goes on until the new one is used for the first time (callerFrom), so whoever stops half way has lost nothing. */
  renew(name: string): { id: string; token: string; was: string[] } {
    const old = this.named(name), some = old.flatMap((c) => (c.projects === 'all' ? [] : [c.projects])), both = some.reduce((a, b) => a.filter((p) => b.includes(p)), some[0] ?? []);
    return { ...this.create({ name, kind: 'agent', projects: some.length ? (both.length ? both : some[0]!) : 'all', twice: true }), was: old.map((c) => c.id) };
  }
  /** The one way a key is taken away, whoever takes it. A digest of its digest, useless to anyone, goes on the list that a restore reads. */
  revoke(connectionId: string): string {
    const c = this.db.get('SELECT token_hash FROM connections WHERE id = ? AND revoked IS NULL', str(connectionId, 'connectionId', 60));
    if (!c) throw new UserError('No such connection, or it is already off.', 404);
    this.db.run('UPDATE connections SET revoked = ? WHERE id = ?', this.now(), connectionId);
    const mark = `c:${sha(c.token_hash)}`;
    keepGone(this.db, [mark]);
    return mark;
  }

  /**
   * The caller behind a request, or null when the token is missing, wrong or revoked.
   * Throws a UserError when the token is good but asks for a project it cannot use: the same words whether that project exists or not.
   */
  callerFrom(req: IncomingMessage): Caller | null {
    const auth = one(req.headers.authorization) ?? '';
    const m = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/.exec(auth.trim());
    if (!m) return null;
    const r = this.db.get('SELECT * FROM connections WHERE token_hash = ? AND revoked IS NULL', sha(m[1]!));
    if (!r) {
      // Kept in memory only: how often, and whose key it was if the owner removed it.
      const name = (this.db.get('SELECT name FROM connections WHERE token_hash = ?', sha(m[1]!))?.name as string | undefined) ?? null, was = this.turned.get(name);
      this.turned.set(name, { n: was && this.now() - was.at < 86_400_000 ? was.n + 1 : 1, at: this.now() });
      return null;
    }
    const c = toConn(r);
    // It works, so the older ones of the same computer stop now. What one press gave T3 Code has its own way of doing that (t3memory.ts).
    if (!c.lastUsed && c.kind === 'agent' && !c.name.startsWith(T3_NAME)) for (const old of this.named(c.name)) if (old.id !== c.id && old.created <= c.created) this.revoke(old.id);
    // Writes at most once a minute, so a busy agent does not turn every read into a write.
    if (!c.lastUsed || this.now() - c.lastUsed > 60_000) this.db.run('UPDATE connections SET last_used = ? WHERE id = ?', this.now(), c.id);
    const has = one(req.headers['x-tensorbank-connector']);
    if (has && /^\w{1,20}$/.test(has)) this.has.set(c.id, has);
    const encoded = one(req.headers[HEADERS.encoding]) === 'uri';
    // The task that asks says it best: T3 Code told this app which project it belongs to. The connector only sees a folder, and names one without a repository by another name than T3 Code does.
    const thread = headerValue(one(req.headers[HEADERS.thread]), encoded, 'task'), asked = (thread && this.projectOfTask(thread)) || headerValue(one(req.headers[HEADERS.project]), encoded, 'project');
    let project: string | null = null;
    if (asked !== undefined && asked !== '') {
      const k = str(asked, 'Project', 120).toLowerCase();
      if (!PROJECT_KEY.test(k) || k === ONLY_ME || (c.projects !== 'all' && !c.projects.includes(k))) throw new UserError('This connection cannot use that project.', 403);
      project = k;
    } else if (c.projects !== 'all') {
      project = c.projects.includes('general') ? 'general' : c.projects[0]!;
    }
    const machine = headerValue(one(req.headers[HEADERS.machine]), encoded, 'machine');
    const task = thread && machine ? { threadId: str(thread, 'Thread', 200), machine: str(machine, 'Machine', 120) } : null;
    return { kind: c.kind, connectionId: c.id, name: c.name, projects: c.projects, project, task };
  }
}
